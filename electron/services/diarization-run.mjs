/**
 * 一次完整的离线说话人分离：判断谁在什么时候说 → 合并同一个人 → 按声纹簿命名。
 *
 * 由 diarization-worker.mjs 在独立进程里调用，说话人评测（scripts/speakers-eval）也调用这一份，
 * 评测测到的就是应用里的真实效果。不依赖 Electron。
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { masksToTurns, NEMOTRON_FRAME_MS, NEMOTRON_PROFILES, NemotronStream, soloTurns } from "./nemotron-diarization.mjs";
import { openNemotron } from "./nemotron-runtime.mjs";
import {
  assignWindowsToClusters,
  buildSpeechWindows,
  cosineSimilarity,
  computeClusterCentroids,
  computeVoiceprintEmbedding,
  createVoiceprintExtractor,
  embedVoiceprintSamples,
  diarizeAudioWindows,
  matchVoiceprint,
  mergeDiarizationClusters,
  windowsToTurns
} from "./diarization-core.mjs";

const require = createRequire(import.meta.url);

/** 拉起子进程并等待退出（windowsHide 防止 Windows 上闪控制台窗口），失败抛出 stderr。 */
function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (data) => { stderr += data.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr || `音频转换失败，代码 ${code}`));
    });
  });
}

/**
 * 确保输入是 16k 单声道 WAV（分离模型的采样率要求）：已是合规 WAV 直接复用；
 * 其他输入（或采样率不符的 WAV）用调用方传入的打包 FFmpeg 转出临时文件。
 */
async function ensureWave(filePath, sherpaOnnx, ffmpegPath) {
  const needsFfmpeg = async () => {
    if (path.extname(filePath).toLowerCase() !== ".wav") return true;
    try {
      // readWave 默认返回零拷贝外部缓冲数组；Electron 的 V8 禁用外部缓冲区，
      // 必须传 false 让其拷贝进堆（包括本次仅探测采样率的读取）。
      return sherpaOnnx.readWave(filePath, false).sampleRate !== 16_000;
    } catch {
      // 损坏或非标准 WAV 继续交给 FFmpeg，保留其更完整的格式兼容与错误提示。
      return true;
    }
  };
  if (!await needsFfmpeg()) return { filePath, temporary: false };
  if (!ffmpegPath) throw new Error("应用内置音频组件无法加载，请重新安装 MinuteFlow。");
  const target = path.join(tmpdir(), `${randomUUID()}-diarization.wav`);
  await runProcess(ffmpegPath, ["-y", "-i", filePath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", target]);
  return { filePath: target, temporary: true };
}

/** 太短的几句：声音接成 1.5 秒再取声纹。 */
const SHORT_SPAN_SAMPLES_MS = 1_500;
/** 再短就听不出是谁了。 */
const SHORT_SPAN_MIN_MS = 300;
/** 和最像的人至少这么像，并且比第二像的人明显更像，才归过去。 */
const SHORT_SPAN_SIMILARITY = 0.4;
const SHORT_SPAN_MARGIN = 0.15;
/** 最像的人正好紧挨着在说话（同一句里停顿了一下）：门槛低一些。 */
const NEIGHBOR_MS = 1_000;
const NEIGHBOR_SIMILARITY = 0.3;
const NEIGHBOR_MARGIN = 0.05;

/**
 * 「我来」「好」这类不到 1.5 秒的话凑不成声纹窗口，以前归给时间上最近的人，常常就是问话的那个。
 * 人已经分出来之后，拿它和每个人比一次：比得出才归，比不出就留空，由调用方标「不确定」。
 * 评测里 0.5 秒的真人片段按这个门槛归出 48/57，没有归错。
 */
function placeShortSpans(spans, turns, extractor, wave) {
  if (!turns.length) return turns;
  const uncovered = spans.filter((span) => {
    const covered = turns.reduce((sum, turn) => sum + Math.max(0, Math.min(turn.endMs, span.endMs) - Math.max(turn.startMs, span.startMs)), 0);
    return span.endMs - span.startMs >= SHORT_SPAN_MIN_MS && covered < (span.endMs - span.startMs) / 2;
  });
  if (!uncovered.length) return turns;
  const people = [...computeClusterCentroids(extractor, wave, turns)].filter(([, centroid]) => centroid);
  // 整场只听出一个人：没有第二个人可比，短句也算他的。
  if (people.length < 2 && new Set(turns.map((turn) => turn.speakerId)).size < 2) {
    return [...turns, ...uncovered.map((span) => ({ ...span, speakerId: turns[0].speakerId }))].sort((left, right) => left.startMs - right.startMs);
  }
  const target = Math.round((SHORT_SPAN_SAMPLES_MS / 1_000) * wave.sampleRate);
  const placed = uncovered.flatMap((span) => {
    const clip = wave.samples.subarray(Math.floor((span.startMs / 1_000) * wave.sampleRate), Math.ceil((span.endMs / 1_000) * wave.sampleRate));
    if (!clip.length) return [];
    const samples = clip.length >= target ? clip : new Float32Array(target);
    if (samples !== clip) for (let at = 0; at < target; at += clip.length) samples.set(clip.subarray(0, Math.min(clip.length, target - at)), at);
    const embedding = embedVoiceprintSamples(extractor, wave.sampleRate, samples);
    if (!embedding) return [];
    const [best, second] = people
      .map(([speakerId, centroid]) => ({ speakerId, score: cosineSimilarity(embedding, centroid) }))
      .sort((left, right) => right.score - left.score);
    if (!best) return [];
    const beside = turns.some((turn) => turn.speakerId === best.speakerId
      && turn.startMs < span.endMs + NEIGHBOR_MS && turn.endMs > span.startMs - NEIGHBOR_MS);
    const [similarity, margin] = beside ? [NEIGHBOR_SIMILARITY, NEIGHBOR_MARGIN] : [SHORT_SPAN_SIMILARITY, SHORT_SPAN_MARGIN];
    if (best.score < similarity || best.score - (second?.score ?? 0) < margin) return [];
    return [{ startMs: span.startMs, endMs: span.endMs, speakerId: best.speakerId }];
  });
  return [...turns, ...placed].sort((left, right) => left.startMs - right.startMs);
}

/** 断开不到 200 毫秒算同一次说话；不到 100 毫秒的响动不算说话。 */
export const NEMOTRON_TURN_OPTIONS = { minOnMs: 100, minOffMs: 200 };

/** 用 Nemotron 判断整场谁在说话。每判完约半分钟报一次进度和这一段的结果。 */
async function nemotronTurns(modelPath, wave, reportProgress) {
  const audioDurationMs = Math.round((wave.samples.length / wave.sampleRate) * 1_000);
  const profile = NEMOTRON_PROFILES.file;
  const stream = new NemotronStream(openNemotron(modelPath, { threads: Math.max(1, Math.min(2, availableParallelism() - 1)) }), profile);
  reportProgress({ phase: "analyzing", audioDurationMs });
  const masks = [];
  const ids = new Map();
  const feed = wave.sampleRate * 30;
  for (let at = 0; at < wave.samples.length; at += feed) {
    stream.accept(wave.samples.subarray(at, at + feed));
    if (at + feed >= wave.samples.length) stream.finish();
    while (stream.ready) {
      const decided = await stream.decode();
      const offsetMs = masks.length * NEMOTRON_FRAME_MS;
      for (const mask of decided) masks.push(mask);
      reportProgress({
        phase: "analyzing", audioDurationMs,
        window: {
          // 整场连着判，中断后要从头来，不存断点。
          resumable: false,
          processedMs: Math.min(audioDurationMs, masks.length * NEMOTRON_FRAME_MS),
          turns: masksToTurns(decided, { ...NEMOTRON_TURN_OPTIONS, offsetMs, ids })
        }
      });
    }
  }
  return masksToTurns(masks, NEMOTRON_TURN_OPTIONS);
}

/** GPU 分支算完声纹后的收尾：合并同一个人，再给太短的几句认人。 */
export async function calibrate({ turns, centroids, shortSpans, audioFilePath, embeddingModel }) {
  const merged = mergeDiarizationClusters(turns, new Map(Object.entries(centroids)));
  if (!shortSpans?.length) return merged;
  try {
    const sherpaOnnx = require("sherpa-onnx-node");
    return placeShortSpans(shortSpans, merged, createVoiceprintExtractor(sherpaOnnx, embeddingModel), sherpaOnnx.readWave(audioFilePath, false));
  } catch {
    // 认不出短句只是多几个「不确定」，已经分好的人照常用。
    return merged;
  }
}

/** 一次完整的离线分离：分段聚类 → 簇心合并 → （有声纹簿时）自动命名。 */
export async function diarize(request, reportProgress = () => {}, reportUnnamedTurns = () => {}) {
  const { audioFilePath, ffmpegPath, segmentationModel, embeddingModel } = request;
  let sherpaOnnx;
  try {
    sherpaOnnx = require("sherpa-onnx-node");
  } catch {
    throw new Error("未安装 sherpa-onnx-node 运行时，请重新安装应用或改用手动发言人标签。");
  }
  // 阶段进度：sherpa 的 process() 是同步原生调用、内部不回调，但进入长推理前
  // 先发一帧「analyzing」，父进程即可显示真实的“分析中”状态与已用时间。
  reportProgress({ phase: "preparing" });
  const waveAsset = await ensureWave(audioFilePath, sherpaOnnx, ffmpegPath);
  try {
    const wave = sherpaOnnx.readWave(waveAsset.filePath, false);
    const samples = (request.voiceprintSamples ?? []).map((sample) => ({
      name: sample.name,
      embedding: Float32Array.from(sample.embedding ?? [])
    }));
    // 直播录音走「转写区间当 VAD」的窗口化路径：pyannote 在 WebRTC NS/AGC
    // 处理过的远场多人音频上只检出零头（实测 452s 里 24s），窗口化后真实说话人
    // 才能分开。导入音频（近场、检出充分）继续走 pyannote 全量路径。
    let turns;
    let extractor;
    if (request.turnModel) {
      reportProgress({ phase: "loading" });
      try {
        turns = await nemotronTurns(request.turnModel, wave, reportProgress);
        if (turns.length && samples.length) extractor = createVoiceprintExtractor(sherpaOnnx, embeddingModel);
      } catch (error) {
        // 模型文件损坏或载入失败：照原来的办法分，不让这场会没有发言人。
        console.warn(`[diarization] Nemotron 不可用，改用原来的分法：${error instanceof Error ? error.message : error}`);
        turns = undefined;
      }
    }
    if (turns) { /* 已经分好 */ }
    else if (request.transcriptSpans?.length) {
      reportProgress({ phase: "loading" });
      const windows = buildSpeechWindows(request.transcriptSpans);
      if (!windows.length) return [];
      extractor = createVoiceprintExtractor(sherpaOnnx, embeddingModel);
      reportProgress({
        phase: "analyzing",
        audioDurationMs: Math.round((wave.samples.length / Math.max(1, wave.sampleRate)) * 1000)
      });
      const embeddings = [];
      for (const window of windows) {
        const start = Math.max(0, Math.floor(window.startMs * wave.sampleRate / 1000));
        const end = Math.min(wave.samples.length, Math.ceil(window.endMs * wave.sampleRate / 1000));
        // 转写区间可能超出归档音频末尾：不足 1 秒的切片不喂模型（eres2net 会报
        // num_frames:0），按无效窗口参与聚类。
        if (end - start < wave.sampleRate) {
          embeddings.push(null);
          continue;
        }
        embeddings.push(embedVoiceprintSamples(extractor, wave.sampleRate, wave.samples.subarray(start, end)));
      }
      reportProgress({ phase: "refining" });
      // 初筛宁粗勿碎（0.5），再复用导入链路的簇心合并 + 碎片归并收口——
      // 真实直播录音上 4s 窗初筛 + merge 恰好还原真实的说话人数。
      const clustered = windowsToTurns(windows, assignWindowsToClusters(embeddings));
      const centroids = computeClusterCentroids(extractor, wave, clustered);
      turns = placeShortSpans(request.transcriptSpans, mergeDiarizationClusters(clustered, centroids), extractor, wave);
    } else {
      reportProgress({ phase: "loading" });
      const numThreads = Math.max(1, Math.min(3, availableParallelism() - 1));
      const diarizer = new sherpaOnnx.OfflineSpeakerDiarization({
        segmentation: { pyannote: { model: segmentationModel }, numThreads },
        embedding: { model: embeddingModel, numThreads },
        clustering: {
          numClusters: request.clustering?.numClusters ?? -1,
          threshold: request.clustering?.threshold ?? 0.5
        },
        minDurationOn: 0.2,
        minDurationOff: 0.5
      });
      // 模型只接受其固有采样率（16k），不匹配直接报错而不是静默产出错误结果。
      if (diarizer.sampleRate !== wave.sampleRate) {
        throw new Error(`说话人模型需要 ${diarizer.sampleRate}Hz 音频，实际为 ${wave.sampleRate}Hz。`);
      }
      const audioDurationMs = Math.round(wave.samples.length / wave.sampleRate * 1000);
      reportProgress({ phase: "analyzing", audioDurationMs });
      // 长录音会把整小时的特征和聚类数据塞进同一次原生调用。限制单次窗口，
      // 再用整场归档音频上的声纹簇心合并各窗口身份。
      const rawTurns = diarizeAudioWindows(wave, (samples) => diarizer.process(samples), {
        windowMs: 60_000,
        checkpoint: request.diarizationCheckpoint,
        onWindow: (window) => reportProgress({ phase: "analyzing", audioDurationMs, window })
      });
      // 阈值聚类在真实嘈杂音频上常把同一人劈成多个簇：算出簇心后做后处理合并。
      reportProgress({ phase: "refining" });
      if (!rawTurns.length) return [];
      extractor = createVoiceprintExtractor(sherpaOnnx, embeddingModel);
      const centroidEmbeddings = computeClusterCentroids(extractor, wave, rawTurns);
      turns = mergeDiarizationClusters(rawTurns, centroidEmbeddings);
    }
    const compatibleSamples = samples.filter((sample) => sample.embedding.length === extractor?.dim);
    if (!turns.length || !compatibleSamples.length) return turns;

    reportUnnamedTurns(turns);
    reportProgress({ phase: "naming" });
    const identified = new Map();
    const claimedNames = new Set();
    const candidates = [];
    const voices = request.turnModel ? soloTurns(turns) : turns;
    for (const speakerId of new Set(voices.map((turn) => turn.speakerId))) {
      try {
        const embedding = computeVoiceprintEmbedding(
          extractor,
          wave,
          voices.filter((turn) => turn.speakerId === speakerId)
        );
        const match = matchVoiceprint(embedding, compatibleSamples, {
          threshold: request.voiceprintThreshold,
          margin: request.voiceprintMargin
        });
        if (match) candidates.push({ speakerId, ...match });
      } catch {
        // 片段太短或模型拒绝输入时仅跳过自动命名，分离结果本身仍然有效。
      }
    }
    // 同一场会议中一个历史姓名只自动分配给置信度最高的聚类，避免两个人被同时误标为同一人。
    candidates.sort((left, right) => right.score - left.score).forEach((candidate) => {
      if (claimedNames.has(candidate.name)) return;
      claimedNames.add(candidate.name);
      identified.set(candidate.speakerId, candidate.name);
    });
    return turns.map((turn) => ({ ...turn, speakerName: identified.get(turn.speakerId) }));
  } finally {
    if (waveAsset.temporary) await unlink(waveAsset.filePath).catch(() => {});
  }
}
