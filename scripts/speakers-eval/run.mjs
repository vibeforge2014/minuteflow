#!/usr/bin/env node
/**
 * 说话人评测：同一批合成对话，比较各种分法。
 *
 *   npm run eval:speakers:make
 *   npm run eval:speakers
 *   npm run eval:speakers -- --systems recording,nemotron-file --variants far --details
 *   npm run eval:speakers -- --reuse          # 沿用上次的分人结果，只重新切段、贴标签
 *   npm run eval:speakers -- --save-baseline
 *   npm run eval:speakers -- --private        # 只跑 eval/speakers/private/ 里的真人录音
 *
 * recording       录音结束后的整理（按转写的位置取声音，再聚类）
 * import          导入录音（pyannote 找出说话的位置，再聚类）
 * live            录音时逐块标注
 * nemotron-file   Nemotron 整场
 * nemotron-live   Nemotron 边录边分
 * 转写都用 Paraformer 按录音时的断句识别，每场只识别一次，各种分法用同一份。
 */
import { fork } from "node:child_process";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inParallel, log, percent } from "../eval-shared.mjs";
import { isUnsureSpeaker } from "../../shared/speakers.mjs";
import { encodeWav, ffmpegPath, readPcm, SAMPLE_RATE, toPcmWav } from "../asr-eval/audio.mjs";
import { parseTurns, scoreTranscript, scoreTurns } from "./score.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cache = path.join(root, "eval/speakers/.cache");
const models = {
  segmentation: path.join(cache, "models/sherpa-onnx-pyannote-segmentation-3-0-int8.onnx"),
  embedding: path.join(cache, "models/3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx"),
  nemotron: path.join(cache, "nemotron/sherpa-onnx-nemotron-3-diarization-int8-2026-12-21/nemotron-3-diarization.int8.onnx"),
  paraformer: path.join(root, "eval/asr/.cache/models/paraformer-zh-2023-09-14-int8")
};
const SYSTEMS = ["recording", "import", "live", "nemotron-file", "nemotron-live"];
const exists = (file) => access(file).then(() => true, () => false);

/** 真人录音：每场一个目录，放 audio.*（任意格式）和 turns.txt。每次都重新转换，改了标注直接重跑。 */
async function preparePrivate() {
  const source = path.join(root, "eval/speakers/private");
  const entries = await readdir(source, { withFileTypes: true }).catch(() => []);
  const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  await mkdir(path.join(cache, "audio/private"), { recursive: true });
  for (const id of ids) {
    const audio = (await readdir(path.join(source, id))).find((name) => name.startsWith("audio."));
    if (!audio) throw new Error(`${id} 里没有 audio.* 文件`);
    const utterances = parseTurns(await readFile(path.join(source, id, "turns.txt"), "utf8"));
    await toPcmWav(path.join(source, id, audio), path.join(cache, "audio/private", `${id}.wav`));
    await writeFile(path.join(cache, "audio/private", `${id}.json`), JSON.stringify({ id, utterances }));
  }
  if (!ids.length) throw new Error("eval/speakers/private/ 里还没有录音，放法见 eval/speakers/README.md");
  return ids;
}

/** 用录音时的断句规则切块。 */
async function liveChunks(samples) {
  const { PauseEndpointer } = await import("../../src/lib/pause-endpointer.ts");
  const step = SAMPLE_RATE / 20;
  const endpointer = new PauseEndpointer();
  const chunks = [];
  let start = 0;
  endpointer.startChunk();
  for (let at = step; at <= samples.length; at += step) {
    let sum = 0;
    const from = Math.max(0, at - 683);
    for (let index = from; index < at; index += 1) sum += (samples[index] / 32_768) ** 2;
    if (!endpointer.push(Math.sqrt(sum / (at - from)), ((at - start) / SAMPLE_RATE) * 1_000)) continue;
    chunks.push([start, at]);
    start = at;
    endpointer.startChunk();
  }
  if (samples.length - start > SAMPLE_RATE / 5) chunks.push([start, samples.length]);
  return chunks;
}

async function transcribe(variant, id) {
  const file = path.join(cache, "transcripts", variant, `${id}.json`);
  if (await exists(file)) return JSON.parse(await readFile(file, "utf8"));
  const { resolveAsrModelPaths } = await import("../../electron/services/asr-runtime.mjs");
  const { buildSherpaRecognizerConfig } = await import("../../electron/services/sherpa-recognizer-config.mjs");
  const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
  const recognizer = new sherpa.OfflineRecognizer(buildSherpaRecognizerConfig({
    engine: "paraformer", paths: await resolveAsrModelPaths("paraformer", models.paraformer), numThreads: 2
  }));
  const samples = await readPcm(path.join(cache, "audio", variant, `${id}.wav`));
  const segments = [];
  for (const [from, to] of await liveChunks(samples)) {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: Float32Array.from(samples.subarray(from, to), (value) => value / 32_768) });
    recognizer.decode(stream);
    const { text = "", tokens = [], timestamps = [] } = recognizer.getResult(stream);
    if (!text.trim()) continue;
    segments.push({ from, to, text, tokens, timestamps });
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(segments));
  return segments;
}

const toMs = (samples) => Math.round((samples / SAMPLE_RATE) * 1_000);

async function nemotronLiveTurns(samples) {
  const { openNemotron } = await import("../../electron/services/nemotron-runtime.mjs");
  const { masksToTurns, NEMOTRON_PROFILES, NemotronStream } = await import("../../electron/services/nemotron-diarization.mjs");
  const { NEMOTRON_TURN_OPTIONS } = await import("../../electron/services/diarization-run.mjs");
  const stream = new NemotronStream(openNemotron(models.nemotron, { threads: 1 }), NEMOTRON_PROFILES.live);
  stream.accept(Float32Array.from(samples, (value) => value / 32_768));
  stream.finish();
  const masks = [];
  while (stream.ready) masks.push(...await stream.decode());
  return masksToTurns(masks, NEMOTRON_TURN_OPTIONS);
}

async function runOne({ system, variant, id, reuse }) {
  const wavPath = path.join(cache, "audio", variant, `${id}.wav`);
  const samples = await readPcm(wavPath);
  const truth = JSON.parse(await readFile(path.join(cache, "audio", variant === "private" ? "private" : "", `${id}.json`), "utf8"));
  const heard = await transcribe(variant, id);
  const { applyDiarization } = await import("../../electron/services/diarization.mjs");
  const { timingFromTokens, transcriptSpans } = await import("../../electron/services/speech-timing.mjs");
  const { groupTranscriptSegments } = await import("../../electron/services/transcript-grouping.mjs");
  const transcript = heard.map((item, index) => ({
    id: `s${index}`, startMs: toMs(item.from), endMs: toMs(item.to), text: item.text,
    speakerId: "me", speakerName: "我", status: "final", track: "microphone"
  }));
  const timings = heard.map((item) => timingFromTokens(item.tokens, item.timestamps, toMs(item.from))).filter(Boolean);
  const turnsFile = path.join(cache, "turns", system, variant, `${id}.json`);
  const saved = reuse && await exists(turnsFile) ? JSON.parse(await readFile(turnsFile, "utf8")) : null;
  const before = process.cpuUsage();
  const started = performance.now();
  let turns = saved?.turns;
  let labeled;
  if (system === "live") {
    const { labelLiveSegments } = await import("../../electron/services/live-diarization.mjs");
    labeled = heard.flatMap((item, index) => {
      const offset = transcript[index].startMs;
      const relative = [{ ...transcript[index], startMs: 0, endMs: transcript[index].endMs - offset }];
      const timing = timingFromTokens(item.tokens, item.timestamps);
      const result = labelLiveSegments("eval", encodeWav(samples.subarray(item.from, item.to)), relative, { embeddingModelPath: models.embedding, timing }) ?? relative;
      return result.map((segment) => ({ ...segment, startMs: segment.startMs + offset, endMs: segment.endMs + offset }));
    });
    turns = labeled.filter((segment) => !isUnsureSpeaker(segment));
  } else {
    if (turns) { /* 沿用上次的分人结果，只重新贴标签 */ }
    else if (system === "nemotron-live") turns = await nemotronLiveTurns(samples);
    else {
      const { diarize } = await import("../../electron/services/diarization-run.mjs");
      turns = await diarize({
        audioFilePath: wavPath, ffmpegPath: ffmpegPath(), segmentationModel: models.segmentation, embeddingModel: models.embedding,
        clustering: { numClusters: -1, threshold: 0.5 },
        ...(system === "nemotron-file" ? { turnModel: models.nemotron } : {}),
        ...(system === "recording" ? { transcriptSpans: transcriptSpans(transcript, timings) } : {})
      });
    }
    labeled = groupTranscriptSegments(applyDiarization(transcript, turns, { timings }));
  }
  const used = process.cpuUsage(before);
  const durationMs = toMs(samples.length);
  const cost = saved?.cost ?? { seconds: (performance.now() - started) / 1_000, cpuSeconds: (used.user + used.system) / 1e6 };
  if (!saved) {
    await mkdir(path.dirname(turnsFile), { recursive: true });
    await writeFile(turnsFile, JSON.stringify({ turns, cost }));
  }
  return {
    system, variant, id, durationMs, ...cost,
    turns: scoreTurns(truth.utterances, turns, durationMs),
    transcript: scoreTranscript(truth.utterances, labeled)
  };
}

if (process.send) {
  process.on("message", (task) => runOne(task).then(
    (result) => process.send({ result }, () => process.exit(0)),
    (error) => process.send({ error: error.stack || error.message }, () => process.exit(1))
  ));
} else {
  const { values: args } = parseArgs({
    options: {
      systems: { type: "string", default: SYSTEMS.join(",") },
      variants: { type: "string" },
      cases: { type: "string" },
      jobs: { type: "string", default: "4" },
      details: { type: "boolean", default: false },
      reuse: { type: "boolean", default: false },
      private: { type: "boolean", default: false },
      "save-baseline": { type: "boolean", default: false }
    }
  });
  const corpus = JSON.parse(await readFile(path.join(root, "eval/speakers/cases.json"), "utf8"));
  const pick = (value, all) => (value ? value.split(",").filter((item) => all.includes(item)) : all);
  const systems = pick(args.systems, SYSTEMS);
  const variants = args.private ? ["private"] : pick(args.variants, corpus.variants);
  const ids = pick(args.cases, args.private ? await preparePrivate() : corpus.cases.map((item) => item.id));
  // 先把转写备好，免得几个进程同时识别同一场。
  await inParallel(variants.flatMap((variant) => ids.map((id) => [variant, id])), 1, ([variant, id]) => transcribe(variant, id));

  const results = [];
  const tasks = systems.flatMap((system) => variants.flatMap((variant) => ids.map((id) => ({ system, variant, id, reuse: args.reuse }))))
    .sort((left, right) => Number(right.system === "nemotron-live") - Number(left.system === "nemotron-live"));
  await inParallel(tasks, Number(args.jobs), (task) => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), [], { execArgv: process.execArgv });
    child.on("message", ({ result, error }) => {
      if (error) reject(new Error(`${task.system} ${task.variant} ${task.id}：${error}`));
      else resolve(results.push(result));
    });
    child.on("error", reject);
    child.send(task);
  }));

  const sum = (rows, read) => rows.reduce((total, row) => total + read(row), 0);
  const summary = systems.flatMap((system) => variants.map((variant) => {
    const rows = results.filter((row) => row.system === system && row.variant === variant);
    const turns = (key) => sum(rows, (row) => row.turns[key]);
    const text = (key) => sum(rows, (row) => row.transcript[key]);
    const share = (size) => {
      const right = text(`${size}Right`);
      const total = right + text(`${size}Wrong`) + text(`${size}Unsure`);
      return total ? right / total : null;
    };
    return {
      system, variant,
      errorRate: (turns("missed") + turns("extra") + turns("confused")) / turns("speech"),
      shortRight: share("short"), longRight: share("long"),
      shortCount: text("shortRight") + text("shortWrong") + text("shortUnsure"),
      wrong: text("shortWrong") + text("longWrong"), unsure: text("shortUnsure") + text("longUnsure"),
      peopleRight: rows.filter((row) => row.turns.people === row.turns.found).length, meetings: rows.length,
      overlapFound: turns("overlap") ? turns("overlapFound") / turns("overlap") : null,
      minutesPerHour: (sum(rows, (row) => row.seconds) / sum(rows, (row) => row.durationMs / 1_000)) * 60,
      cpuShare: sum(rows, (row) => row.cpuSeconds) / sum(rows, (row) => row.durationMs / 1_000)
    };
  }));

  log("分法            条件   时间错误率  短句归对  长句归对  归错  不确定  人数对  抢话找出  每小时录音  CPU 占一核");
  for (const row of summary) {
    log(`${row.system.padEnd(15)} ${row.variant.padEnd(6)} ${percent(row.errorRate)}    ${percent(row.shortRight)}   ${percent(row.longRight)}   ${String(row.wrong).padStart(3)}   ${String(row.unsure).padStart(3)}    ${row.peopleRight}/${row.meetings}    ${percent(row.overlapFound)}    ${row.minutesPerHour.toFixed(1).padStart(5)} 分    ${percent(row.cpuShare)}`);
  }
  if (args.details) {
    for (const row of results) {
      log(`\n${row.system} ${row.variant} ${row.id}：${row.turns.people} 人，认出 ${row.turns.found}`);
      // ✗ 归错，? 不确定，~ 归对了但有几个字不确定
      for (const line of row.transcript.rows.filter((item) => item.wrong > item.right || item.unsure)) {
        log(`  ${line.unsure > line.right + line.wrong ? "?" : line.wrong > line.right ? "✗" : "~"} ${line.speaker} ${(line.durationMs / 1_000).toFixed(1)}s ${line.text}`);
      }
    }
  }
  const report = { createdAt: new Date().toISOString(), summary, results };
  await mkdir(path.join(root, "eval/speakers/reports"), { recursive: true });
  await writeFile(path.join(root, "eval/speakers/reports", `${report.createdAt.replace(/[:.]/g, "-")}.json`), JSON.stringify(report));
  if (args["save-baseline"] && !args.private) await writeFile(path.join(root, "eval/speakers/baseline.json"), `${JSON.stringify({ createdAt: report.createdAt, summary }, null, 2)}\n`);
}
