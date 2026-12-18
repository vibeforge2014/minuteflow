/**
 * 说话人分离服务（Electron 主进程侧门面）：
 * - diarizeWithSherpa：整段离线分离。重推理在独立 utilityProcess
 *   （diarization-worker.mjs）中执行，主进程事件循环不再被长推理阻塞；
 * - extractVoiceprintEmbedding：「给发言人改名后记住」的单人声纹登记，
 *   只喂 ≤30 秒音频，开销小，留在主进程内完成；
 * - applyDiarization / 声纹比对等纯逻辑在 diarization-core.mjs，
 *   与 worker 共用，保证两条路径行为一致。
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { detectDiarizationGpuRuntime, managedFfmpegPath } from "./local-models.mjs";
import { parsePcmWav } from "./audio-quality.mjs";
import {
  assignWindowsToClusters,
  buildSpeechWindows,
  computeVoiceprintEmbedding,
  createVoiceprintExtractor,
  matchVoiceprint,
  mergeDiarizationClusters,
  windowsToTurns
} from "./diarization-core.mjs";
import { splitTimedTranscriptClauses } from "./transcript-grouping.mjs";

export {
  cosineSimilarity,
  mergeDiarizationClusters,
  matchVoiceprint,
  DEFAULT_VOICEPRINT_THRESHOLD,
  DEFAULT_VOICEPRINT_MARGIN
} from "./diarization-core.mjs";

const nodeRequire = createRequire(import.meta.url);

/** 同一个 embedding 模型生成的向量才能互相比对；移动模型文件不影响已保存声纹。 */
export function voiceprintModelKey(profile) {
  const modelPath = profile?.options?.embeddingModelPath;
  return modelPath ? path.basename(modelPath).toLowerCase() : "";
}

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
 * 根据档案 computeMode 与本机 PyTorch GPU 探测结果决定说话人分离/声纹推理后端（纯函数，可直测）。
 * - cpu：强制走内置 sherpa-onnx CPU；
 * - gpu：要求本机具备 PyTorch MPS / CUDA，缺失时给出明确可操作提示；
 * - auto（默认）：本机具备 PyTorch MPS / CUDA 时优先 GPU 加速，异常自动回退内置 CPU。
 */
export function resolveDiarizationComputePlan(computeMode, gpuRuntime) {
  const mode = computeMode === "gpu" || computeMode === "cpu" ? computeMode : "auto";
  if (mode === "cpu") return { backend: "cpu", fallbackToCpu: false };
  if (gpuRuntime?.gpuReady && gpuRuntime.pythonPath) {
    return {
      backend: "gpu",
      device: gpuRuntime.device,
      pythonPath: gpuRuntime.pythonPath,
      fallbackToCpu: mode === "auto"
    };
  }
  if (mode === "gpu") {
    throw new Error("GPU 加速需要支持 Apple Silicon (MPS) 或 NVIDIA (CUDA) 的 Python PyTorch 与 NumPy 环境（可执行 pip install torch numpy），或将计算设备切回「自动 / 仅 CPU」。");
  }
  return { backend: "cpu", fallbackToCpu: false };
}

/** 解析随包解包的 Python GPU 声纹分离脚本路径（打包态位于 app.asar.unpacked）。 */
export function resolveDiarizationGpuScriptPath() {
  const raw = fileURLToPath(new URL("./diarization-gpu.py", import.meta.url));
  const asarSegment = `${path.sep}app.asar${path.sep}`;
  return raw.includes(asarSegment)
    ? raw.replace(asarSegment, `${path.sep}app.asar.unpacked${path.sep}`)
    : raw;
}

/**
 * 探测文件是否已是 16kHz 单声道 16-bit PCM WAV（仅读文件头 4KB，不依赖 sherpa-onnx）。
 * 不符合时用应用内置 FFmpeg 转码为临时 WAV。
 */
async function ensureWave(filePath) {
  if (path.extname(filePath).toLowerCase() === ".wav") {
    try {
      const fh = await open(filePath, "r");
      try {
        const header = Buffer.alloc(4096);
        const { bytesRead } = await fh.read(header, 0, header.length, 0);
        const wav = parsePcmWav(header.subarray(0, bytesRead));
        if (wav && wav.sampleRate === 16_000 && wav.channels === 1) {
          return { filePath, temporary: false };
        }
      } finally {
        await fh.close();
      }
    } catch {
      // 损坏或非标准 WAV 继续交给 FFmpeg，保留其更完整的格式兼容与错误提示。
    }
  }
  const ffmpegPath = await managedFfmpegPath();
  if (!ffmpegPath) throw new Error("应用内置音频组件无法加载，请重新安装 MinuteFlow。");
  const target = path.join(tmpdir(), `${randomUUID()}-diarization.wav`);
  await runProcess(ffmpegPath, [
    "-y", "-i", filePath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", target
  ]);
  return { filePath: target, temporary: true };
}

/** 运行 Python GPU 声纹/分离脚本并按 NDJSON 流式转发进度帧。 */
function runDiarizationGpuProcess(payload, { pythonPath, signal, onProgress, timeoutMs = DIARIZATION_WORKER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const scriptPath = resolveDiarizationGpuScriptPath();
    let child;
    try {
      child = spawn(pythonPath, [scriptPath], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (error) {
      reject(new Error(`无法启动 GPU 声纹推理进程：${error instanceof Error ? error.message : error}`));
      return;
    }
    let settled = false;
    let stdoutBuffer = "";
    let stderrText = "";
    let finalMessage = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      signal?.removeEventListener("abort", onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      settle(value);
    };
    const onAbort = () => finish(reject, new Error("任务已取消。"));
    const guard = setTimeout(() => finish(reject, new Error("GPU 说话人分离超时，请稍后重试。")), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (message?.progress) {
        onProgress?.(message.progress);
        return;
      }
      if (typeof message?.ok === "boolean") {
        finalMessage = message;
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 4000) stderrText += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      finish(reject, new Error(`GPU 声纹推理进程启动失败：${error.message}`));
    });
    child.once("close", (code) => {
      if (stdoutBuffer.trim()) consumeLine(stdoutBuffer);
      if (settled) return;
      if (finalMessage?.ok) {
        finish(resolve, finalMessage);
      } else {
        const detail = finalMessage?.error || stderrText.trim() || `GPU 声纹进程退出（代码 ${code ?? "?"}）`;
        finish(reject, new Error(detail));
      }
    });
    child.stdin.on("error", () => { /* 子进程提前退出时忽略 EPIPE，由 close 统一报错 */ });
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * 从已知转录时间区间提取声纹，供“给发言人改名后记住”调用。
 * 音频与向量始终留在 Electron 主进程和本地数据库。
 */
export async function extractVoiceprintEmbedding(profile, audioFilePath, intervals) {
  const embeddingModel = profile?.options?.embeddingModelPath;
  if (!embeddingModel) throw new Error("请先在说话人分离设置中配置 3D-Speaker 模型。");
  const gpuRuntime = profile?.options?.computeMode === "cpu"
    ? { pythonPath: "", device: undefined, gpuReady: false }
    : await detectDiarizationGpuRuntime(profile?.options?.pythonExecutablePath);
  const plan = resolveDiarizationComputePlan(profile?.options?.computeMode, gpuRuntime);

  const waveAsset = await ensureWave(audioFilePath);
  try {
    if (plan.backend === "gpu") {
      try {
        const gpuResult = await runDiarizationGpuProcess({
          command: "embed_spans",
          device: plan.device,
          audioFilePath: waveAsset.filePath,
          embeddingModel,
          exact: true,
          minMs: 2000,
          maxMs: 30000,
          groups: [{ id: "target", intervals }]
        }, { pythonPath: plan.pythonPath, timeoutMs: 60_000 });
        const vec = gpuResult.embeddings?.target;
        if (!Array.isArray(vec) || !vec.length) {
          throw new Error("可用的单人语音不足 2 秒，请在该发言人有更多内容后再记住。");
        }
        return Float32Array.from(vec);
      } catch (error) {
        if (!plan.fallbackToCpu || /不足 2 秒/.test(error instanceof Error ? error.message : "")) throw error;
        console.warn(`[diarization] GPU 声纹提取失败，回退内置 CPU：${error instanceof Error ? error.message : error}`);
      }
    }
    let sherpaOnnx;
    try {
      sherpaOnnx = nodeRequire("sherpa-onnx-node");
    } catch {
      throw new Error("未安装 sherpa-onnx-node 运行时，暂时无法记住声纹。");
    }
    const wave = sherpaOnnx.readWave(waveAsset.filePath, false);
    return computeVoiceprintEmbedding(createVoiceprintExtractor(sherpaOnnx, embeddingModel), wave, intervals);
  } finally {
    if (waveAsset.temporary) await unlink(waveAsset.filePath).catch(() => {});
  }
}

/** 兜底上限：1 小时录音的分离实测约 8-10 分钟，给到 30 分钟防 worker 变僵尸进程。 */
const DIARIZATION_WORKER_TIMEOUT_MS = 30 * 60_000;

/**
 * fork diarization-worker 并等待一条结果消息；调用方取消（signal abort）或
 * worker 异常退出/超时都会立即落定 Promise 并回收子进程。
 */
function runDiarizationWorker(request, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = nodeRequire("electron").utilityProcess.fork(
        fileURLToPath(new URL("./diarization-worker.mjs", import.meta.url)),
        [],
        { serviceName: "minuteflow-diarization", stdio: "ignore" }
      );
    } catch (error) {
      reject(new Error(`无法启动说话人分离进程：${error instanceof Error ? error.message : error}`));
      return;
    }
    let settled = false;
    let unnamedTurns;
    let phase = "startup";
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      signal?.removeEventListener("abort", onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      settle(value);
    };
    const onAbort = () => finish(reject, new Error("任务已取消。"));
    const guard = setTimeout(() => finish(reject, new Error("说话人分离超时，请稍后重试。")), DIARIZATION_WORKER_TIMEOUT_MS);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("message", (message) => {
      if (settled) return;
      // 进度帧没有 ok 字段：先转给调用方，Promise 仍挂起等待最终结果。
      if (message?.progress) {
        phase = message.progress.phase;
        onProgress?.(message.progress);
        return;
      }
      if (Array.isArray(message?.unnamedTurns)) {
        unnamedTurns = message.unnamedTurns;
        return;
      }
      if (message?.ok) finish(resolve, message.turns);
      else finish(reject, new Error(message?.error || "说话人分离失败。"));
    });
    child.once("exit", (code) => {
      if (settled) return;
      if (unnamedTurns) {
        console.warn(`[diarization] 声纹匹配进程退出（代码 ${code ?? "?"}），已保留分离结果。`);
        finish(resolve, unnamedTurns);
        return;
      }
      console.warn(`[diarization] 进程在 ${phase} 阶段退出（代码 ${code ?? "?"}）。`);
      finish(reject, new Error(`说话人分离进程异常退出（代码 ${code ?? "?"}）。`));
    });
    child.postMessage({ id: 1, ...request });
  });
}

function calibrateGpuTurns(turns, centroids, signal) {
  // Node 调试脚本没有 Electron utilityProcess；桌面主进程始终在子进程中校准。
  if (!process.versions.electron) return mergeDiarizationClusters(turns, new Map(Object.entries(centroids)));
  return runDiarizationWorker({ calibration: { turns, centroids } }, { signal });
}

/** 对最终合并后的说话人轮次按声纹簿自动命名（与 diarization-worker.mjs 口径完全一致）。 */
async function matchMergedTurnsWithGpu(turns, embeddingDim, request, wavPath, plan, { signal, onProgress }) {
  const compatibleSamples = (request.voiceprintSamples ?? [])
    .map((sample) => ({ name: sample.name, embedding: Float32Array.from(sample.embedding ?? []) }))
    .filter((sample) => sample.embedding.length === embeddingDim);
  if (!turns.length || !compatibleSamples.length) return turns;

  onProgress?.({ phase: "naming" });
  const speakerIds = [...new Set(turns.map((turn) => turn.speakerId))];
  try {
    const gpuResult = await runDiarizationGpuProcess({
      command: "embed_spans",
      device: plan.device,
      audioFilePath: wavPath,
      embeddingModel: request.embeddingModel,
      exact: true,
      minMs: 2000,
      maxMs: 30000,
      groups: speakerIds.map((speakerId) => ({
        id: speakerId,
        intervals: turns.filter((turn) => turn.speakerId === speakerId)
      }))
    }, { pythonPath: plan.pythonPath, signal });
    const candidates = [];
    for (const speakerId of speakerIds) {
      const vec = gpuResult.embeddings?.[speakerId];
      if (!Array.isArray(vec) || vec.length !== embeddingDim) continue;
      const match = matchVoiceprint(Float32Array.from(vec), compatibleSamples, {
        threshold: request.voiceprintThreshold,
        margin: request.voiceprintMargin
      });
      if (match) candidates.push({ speakerId, ...match });
    }
    const identified = new Map();
    const claimedNames = new Set();
    candidates.sort((left, right) => right.score - left.score).forEach((candidate) => {
      if (claimedNames.has(candidate.name)) return;
      claimedNames.add(candidate.name);
      identified.set(candidate.speakerId, candidate.name);
    });
    return turns.map((turn) => ({ ...turn, speakerName: identified.get(turn.speakerId) }));
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn(`[diarization] GPU 声纹匹配失败，已保留校准后的说话人编号：${error instanceof Error ? error.message : error}`);
    return turns;
  }
}

/** GPU 离线分离与直播后校准：复用 diarization-core.mjs 的聚类合并与声纹匹配规则。 */
async function diarizeWithGpu(request, plan, { signal, onProgress } = {}) {
  onProgress?.({ phase: "preparing" });
  const waveAsset = await ensureWave(request.audioFilePath);
  try {
    let turns = [];
    let embeddingDim = 0;
    if (request.transcriptSpans?.length) {
      onProgress?.({ phase: "loading" });
      const windows = buildSpeechWindows(request.transcriptSpans);
      if (!windows.length) return [];
      onProgress?.({ phase: "analyzing" });
      const winResult = await runDiarizationGpuProcess({
        command: "embed_spans",
        device: plan.device,
        audioFilePath: waveAsset.filePath,
        embeddingModel: request.embeddingModel,
        exact: false,
        minMs: 1000,
        maxMs: 12000,
        groups: windows.map((win, index) => ({ id: String(index), intervals: [win] }))
      }, { pythonPath: plan.pythonPath, signal });
      embeddingDim = winResult.dim || 0;
      const embeddings = windows.map((_, index) => {
        const vec = winResult.embeddings?.[String(index)];
        return Array.isArray(vec) && vec.length ? Float32Array.from(vec) : null;
      });
      onProgress?.({ phase: "refining" });
      const clustered = windowsToTurns(windows, assignWindowsToClusters(embeddings));
      if (!clustered.length) return [];
      const clusterIds = [...new Set(clustered.map((turn) => turn.speakerId))];
      const centroidResult = await runDiarizationGpuProcess({
        command: "embed_spans",
        device: plan.device,
        audioFilePath: waveAsset.filePath,
        embeddingModel: request.embeddingModel,
        exact: true,
        minMs: 2000,
        maxMs: 30000,
        groups: clusterIds.map((speakerId) => ({
          id: speakerId,
          intervals: clustered.filter((turn) => turn.speakerId === speakerId)
        }))
      }, { pythonPath: plan.pythonPath, signal });
      embeddingDim = centroidResult.dim || embeddingDim;
      turns = await calibrateGpuTurns(clustered, centroidResult.embeddings ?? {}, signal);
    } else {
      const gpuResult = await runDiarizationGpuProcess({
        command: "diarize",
        device: plan.device,
        audioFilePath: waveAsset.filePath,
        segmentationModel: request.segmentationModel,
        embeddingModel: request.embeddingModel,
        clustering: request.clustering,
        ...(request.diarizationCheckpoint ? { diarizationCheckpoint: request.diarizationCheckpoint } : {})
      }, { pythonPath: plan.pythonPath, signal, onProgress });
      embeddingDim = gpuResult.dim || 0;
      const rawTurns = Array.isArray(gpuResult.rawTurns) ? gpuResult.rawTurns : [];
      if (!rawTurns.length) return [];
      turns = await calibrateGpuTurns(rawTurns, gpuResult.centroids ?? {}, signal);
    }
    return await matchMergedTurnsWithGpu(turns, embeddingDim, request, waveAsset.filePath, plan, { signal, onProgress });
  } finally {
    if (waveAsset.temporary) await unlink(waveAsset.filePath).catch(() => {});
  }
}

/**
 * 离线说话人分离：根据档案 computeMode 自动优先使用 PyTorch GPU（Apple Silicon MPS /
 * NVIDIA CUDA）批处理加速，缺失或不可用时无感回退内置 sherpa-onnx utilityProcess CPU。
 * @param {object} profile diarization 模型档案（segmentation/embedding 模型路径、computeMode 等）
 * @param {object} options expectedSpeakers 已知人数（-1 自动聚类），threshold 聚类阈值，
 * voiceprints 本地声纹样本（兼容者自动命名），transcriptSpans 转写已知语音区间
 * （直播录音：改用窗口化声纹聚类），signal 取消信号
 * @returns {Promise<Array<{startMs, endMs, speakerId, speakerName?}>>} 说话人轮次列表
 */
export async function diarizeWithSherpa(profile, audioFilePath, options = {}) {
  const segmentationModel = profile.options?.segmentationModelPath;
  const embeddingModel = profile.options?.embeddingModelPath;
  if (!segmentationModel || !embeddingModel) {
    throw new Error("请配置 Pyannote segmentation 与 3D-Speaker embedding 模型路径。");
  }
  const modelKey = voiceprintModelKey(profile);
  // 样本向量序列化成普通数组跨进程传递（仍在同一台设备上，不出本机）。
  const voiceprintSamples = (options.voiceprints ?? [])
    .filter((sample) => sample.modelKey === modelKey)
    .map((sample) => ({ name: sample.name, embedding: Array.from(sample.embedding ?? []) }));
  const request = {
    audioFilePath,
    ffmpegPath: await managedFfmpegPath(),
    segmentationModel,
    embeddingModel,
    clustering: {
      numClusters: options.expectedSpeakers ?? -1,
      threshold: options.threshold ?? profile.options?.clusteringThreshold ?? 0.5
    },
    // 直播录音传入转写区间：改用「转写当 VAD」的窗口化路径
    // （pyannote 在 WebRTC 处理过的远场音频上会漏检大部分语音，实测塌缩成 1 人）。
    ...(options.transcriptSpans?.length ? { transcriptSpans: options.transcriptSpans } : {}),
    ...(options.diarizationCheckpoint ? { diarizationCheckpoint: options.diarizationCheckpoint } : {}),
    voiceprintSamples,
    voiceprintThreshold: profile.options?.voiceprintThreshold,
    voiceprintMargin: profile.options?.voiceprintMargin
  };

  const gpuRuntime = profile.options?.computeMode === "cpu"
    ? { pythonPath: "", device: undefined, gpuReady: false }
    : await detectDiarizationGpuRuntime(profile.options?.pythonExecutablePath);
  const plan = resolveDiarizationComputePlan(profile.options?.computeMode, gpuRuntime);

  if (plan.backend === "gpu") {
    try {
      return await diarizeWithGpu(request, plan, { signal: options.signal, onProgress: options.onProgress });
    } catch (error) {
      if (options.signal?.aborted || !plan.fallbackToCpu) throw error;
      console.warn(`[diarization] GPU 分离失败（${plan.device}），自动回退内置 CPU：${error instanceof Error ? error.message : error}`);
    }
  }

  return runDiarizationWorker(request, { signal: options.signal, onProgress: options.onProgress });
}

function pickTurnForRange(startMs, endMs, turns) {
  const midpoint = (startMs + endMs) / 2;
  let turn;
  let bestOverlap = 0;
  let nearestGap = Number.POSITIVE_INFINITY;
  for (const item of turns) {
    const overlap = Math.max(0, Math.min(endMs, item.endMs) - Math.max(startMs, item.startMs));
    const gap = Math.max(item.startMs - midpoint, 0, midpoint - item.endMs);
    if (overlap > bestOverlap || (overlap === bestOverlap && gap < nearestGap)) {
      bestOverlap = overlap;
      nearestGap = gap;
      turn = item;
    }
  }
  return { turn, bestOverlap };
}

/** 只扫描转录区间附近的轮次。静音间隙保留左右最近轮次，用于最终归属。 */
function indexTurnRanges(turns) {
  const ordered = turns.some((turn, index) => index > 0 && turn.startMs < turns[index - 1].startMs)
    ? [...turns].sort((left, right) => left.startMs - right.startMs)
    : turns;
  const latestEnd = [];
  for (const turn of ordered) {
    const previous = latestEnd.at(-1);
    latestEnd.push(!previous || turn.endMs > previous.endMs ? turn : previous);
  }
  return (startMs, endMs) => {
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (latestEnd[mid].endMs <= startMs) low = mid + 1;
      else high = mid;
    }
    const near = [];
    if (low > 0) near.push(latestEnd[low - 1]);
    for (let index = low; index < ordered.length; index += 1) {
      const turn = ordered[index];
      near.push(turn);
      if (turn.startMs >= endMs) break;
    }
    return near;
  };
}

function labelFromTurn(turn) {
  const speakerNumber = turn.speakerId.replace(/\D/g, "") || "1";
  return {
    speakerId: turn.speakerId,
    // 未匹配声纹库的聚类用「发言人N」占位，用户在转写里改名即注册声纹。
    speakerName: turn.speakerName || `发言人${speakerNumber}`
  };
}

/** 判断一个转录段是否实质性跨越了 ≥2 位说话人（排除轮次边缘的轻微溢出）。 */
function hasMultipleSignificantSpeakers(startMs, endMs, turns) {
  const overlapBySpeaker = new Map();
  for (const item of turns) {
    const overlap = Math.max(0, Math.min(endMs, item.endMs) - Math.max(startMs, item.startMs));
    if (overlap <= 0) continue;
    overlapBySpeaker.set(item.speakerId, (overlapBySpeaker.get(item.speakerId) ?? 0) + overlap);
  }
  if (overlapBySpeaker.size < 2) return false;
  const sorted = [...overlapBySpeaker.values()].sort((left, right) => right - left);
  const duration = Math.max(1, endMs - startMs);
  const minSecondaryOverlap = Math.min(800, Math.max(400, Math.round(duration * 0.2)));
  return sorted[1] >= minSecondaryOverlap;
}

const PLACEHOLDER_SPEAKER_NAME = /^(?:我|远端发言人\d*|未分离|发言人\d*(?:\s*·\s*待校准)?)$/;

/** 判断一条段落的发言人名是否是用户手工改名（非系统默认/占位标签）。 */
export function isManualSpeakerName(name) {
  const trimmed = String(name || "").trim();
  return Boolean(trimmed) && !PLACEHOLDER_SPEAKER_NAME.test(trimmed);
}

/**
 * 把分离轮次套回转录段：
 * - 单说话人段：按真实时间重叠量选择说话人；轮次间隙归给时间上最近的轮次。
 * - 跨说话人段（例如直播合并后的插话、或 STT 返回的长段跨两人）：按句子/子句拆开
 *   逐片匹配说话人，相邻同人片段自动合回，确保突然插话能被独立拆出。
 * - preserveManualLabels=true（录音后后台分离回填）：跳过用户已手工改名的段落，
 *   避免后台跑完后把用户刚才改好的「张三」回滚成「发言人2」。
 * @param {Array} transcript 转录段落
 * @param {Array<{startMs,endMs,speakerId}>} turns diarizeWithSherpa 的轮次
 * @returns {Array} 更新说话人标签后的转录段
 */
/**
 * 录音后整轨分离结果 → 该轨最终标签。
 * 麦克风轨（线下会议）：只聚出一人时保留「我」，不给独白换占位名。
 * 系统音频轨（线上会议远端）：ID 加 remote- 前缀、占位名「远端发言人N」，与本机「我」
 * 和麦克风簇互不冲突；只聚出一人且未匹配声纹时保留「远端发言人」。
 */
export function labelTrackTurns(turns, track) {
  const speakerCount = new Set(turns.map((turn) => turn.speakerId)).size;
  if (track !== "system") {
    return speakerCount === 1
      ? turns.map((turn) => ({ ...turn, speakerId: "me", speakerName: "我" }))
      : turns;
  }
  return turns.map((turn) => {
    if (speakerCount === 1 && !turn.speakerName) {
      return { ...turn, speakerId: "remote", speakerName: "远端发言人" };
    }
    const speakerNumber = turn.speakerId.replace(/\D/g, "") || "1";
    return {
      ...turn,
      speakerId: `remote-${turn.speakerId}`,
      speakerName: turn.speakerName || `远端发言人${speakerNumber}`
    };
  });
}

/**
 * 把单条录音音轨的分离结果贴回会议转写。
 * 轮次来自该音轨文件自身的时间轴，按 offsetMs（音轨相对会议起点）平移到会议时间轴；
 * 指定 track 时只重贴该轨段落，其他轨（如线上会议里的「我」）原样保留。
 */
export function applyTrackDiarization(transcript, turns, { track, offsetMs = 0, preserveManualLabels = false } = {}) {
  if (!turns.length) return transcript;
  const shifted = offsetMs
    ? turns.map((turn) => ({ ...turn, startMs: turn.startMs + offsetMs, endMs: turn.endMs + offsetMs }))
    : turns;
  if (!track) return applyDiarization(transcript, shifted, { preserveManualLabels });
  const own = transcript.filter((segment) => segment.track === track);
  if (!own.length) return transcript;
  const others = transcript.filter((segment) => segment.track !== track);
  return [...others, ...applyDiarization(own, shifted, { preserveManualLabels })]
    .sort((left, right) => left.startMs - right.startMs);
}

export function applyDiarization(transcript, turns, { requireOverlap = false, preserveManualLabels = false } = {}) {
  if (!turns.length) return transcript;
  const turnsNear = indexTurnRanges(turns);
  return transcript.flatMap((segment) => {
    if (preserveManualLabels && isManualSpeakerName(segment.speakerName)) {
      return [segment];
    }
    const nearby = turnsNear(segment.startMs, segment.endMs);
    // 临时窗口只回填标签。等整场校准完成后才拆跨人段落，避免把误分保留到终稿。
    if (!requireOverlap && segment.status === "final" && hasMultipleSignificantSpeakers(segment.startMs, segment.endMs, nearby)) {
      const clauses = splitTimedTranscriptClauses(segment.text, segment.startMs, segment.endMs);
      if (clauses.length > 1) {
        const assigned = clauses.map((clause) => {
          const picked = pickTurnForRange(clause.startMs, clause.endMs, turnsNear(clause.startMs, clause.endMs));
          return { ...clause, ...labelFromTurn(picked.turn) };
        });
        const merged = [];
        for (const item of assigned) {
          const previous = merged.at(-1);
          if (previous && previous.speakerId === item.speakerId) {
            const spacer = /[a-z\d]$/i.test(previous.text) && /^[a-z\d]/i.test(item.text) ? " " : "";
            previous.endMs = Math.max(previous.endMs, item.endMs);
            previous.text = `${previous.text}${spacer}${item.text}`;
          } else {
            merged.push({ ...item });
          }
        }
        if (merged.length > 1) {
          return merged.map((piece, index) => ({
            ...segment,
            id: index === 0 ? segment.id : `${segment.id}:turn:${index}`,
            startMs: piece.startMs,
            endMs: piece.endMs,
            text: piece.text,
            speakerId: piece.speakerId,
            speakerName: piece.speakerName
          }));
        }
      }
    }
    const { turn, bestOverlap } = pickTurnForRange(segment.startMs, segment.endMs, nearby);
    if (requireOverlap && !bestOverlap) return [segment];
    const label = labelFromTurn(turn);
    if (label.speakerId === segment.speakerId && label.speakerName === segment.speakerName) return [segment];
    return [{
      ...segment,
      ...label
    }];
  });
}
