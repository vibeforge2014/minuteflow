#!/usr/bin/env node
/**
 * 边说边出字的模拟：用应用录音时的断句，把冒烟集的音频当成正在说的话，
 * 每隔一秒重新识别当前这一块，看字多久能出来、出来以后有多少又变了。
 *
 *   npm run eval:asr:smoke
 *   npm run eval:asr:model -- paraformer-zh-2023-09-14-int8
 *   npm run eval:preview -- --variant noisy --step 1000
 *
 * 等待时间不含识别本身的耗时；开销按处理器时间算，不受机器当时忙不忙影响。
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveAsrModelPaths } from "../../electron/services/asr-runtime.mjs";
import { detectSpeech } from "../../electron/services/speech-activity.mjs";
import { PREVIEW_MODEL_ID } from "../../electron/services/live-preview.mjs";
import { buildSherpaRecognizerConfig } from "../../electron/services/sherpa-recognizer-config.mjs";
import { PauseEndpointer } from "../../src/lib/pause-endpointer.ts";
import { log, percent } from "../eval-shared.mjs";
import { readPcm, SAMPLE_RATE } from "./audio.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { values: args } = parseArgs({ options: { variant: { type: "string", default: "clean" }, step: { type: "string", default: "1000" } } });
const LEVEL_STEP = SAMPLE_RATE / 20;
const LEVEL_WINDOW = 683;

const { cases } = JSON.parse(await readFile(path.join(root, "eval/asr/smoke/cases.json"), "utf8"));
const parts = [];
for (const item of cases) parts.push(await readPcm(path.join(root, "eval/asr/.cache/smoke", args.variant, `${item.id}.wav`)));
const samples = Float32Array.from(parts.flatMap((part) => Array.from(part, (value) => value / 32_768)));

const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const paths = await resolveAsrModelPaths("paraformer", path.join(root, "eval/asr/.cache/models", PREVIEW_MODEL_ID));
const recognizer = new sherpa.OfflineRecognizer(buildSherpaRecognizerConfig({ engine: "paraformer", paths, numThreads: 1 }));

function recognize(from, to) {
  const before = process.cpuUsage();
  const audio = samples.subarray(from, to);
  if (audio.length >= SAMPLE_RATE / 2 && !detectSpeech(audio)) {
    const used = process.cpuUsage(before);
    return { tokens: [], timestamps: [], cpu: (used.user + used.system) / 1e6 };
  }
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: audio });
  recognizer.decode(stream);
  const { tokens = [], timestamps = [] } = recognizer.getResult(stream);
  const used = process.cpuUsage(before);
  return { tokens, timestamps, cpu: (used.user + used.system) / 1e6 };
}

/** 每 50 毫秒看一次电平，与录音时相同。 */
function* blocks() {
  const endpointer = new PauseEndpointer();
  let start = 0;
  endpointer.startChunk();
  for (let at = LEVEL_STEP; at <= samples.length; at += LEVEL_STEP) {
    const window = samples.subarray(Math.max(0, at - LEVEL_WINDOW), at);
    const level = Math.sqrt(window.reduce((sum, value) => sum + value * value, 0) / window.length);
    if (!endpointer.push(level, ((at - start) / SAMPLE_RATE) * 1_000)) continue;
    yield [start, at];
    start = at;
    endpointer.startChunk();
  }
  if (samples.length - start > SAMPLE_RATE / 10) yield [start, samples.length];
}

/** 最长公共子序列：定稿里的哪些字已经出现在预览里（按位置）。 */
function matched(final, shown) {
  const table = Array.from({ length: final.length + 1 }, () => new Uint16Array(shown.length + 1));
  for (let i = final.length - 1; i >= 0; i -= 1) {
    for (let j = shown.length - 1; j >= 0; j -= 1) {
      table[i][j] = final[i] === shown[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const hits = [];
  for (let i = 0, j = 0; i < final.length && j < shown.length;) {
    if (final[i] === shown[j]) { hits.push(i); i += 1; j += 1; } else if (table[i + 1][j] >= table[i][j + 1]) i += 1; else j += 1;
  }
  return hits;
}

const waits = { final: [], preview: [], stable: [] };
const counts = { preview: [0, 0], stable: [0, 0] };
const cpu = { final: 0, preview: 0 };
for (const [start, end] of blocks()) {
  const final = recognize(start, end);
  cpu.final += final.cpu;
  const seen = { preview: new Map(), stable: new Map() };
  const show = (kind, tokens, seconds) => {
    const hits = matched(final.tokens, tokens);
    counts[kind][0] += tokens.length - hits.length;
    counts[kind][1] += tokens.length;
    for (const index of hits) if (!seen[kind].has(index)) seen[kind].set(index, seconds);
  };
  let previous = [];
  const step = (Number(args.step) * SAMPLE_RATE) / 1_000;
  for (let at = start + step; at < end; at += step) {
    const { tokens, cpu: used } = recognize(start, at);
    cpu.preview += used;
    const changed = tokens.findIndex((token, index) => token !== previous[index]);
    show("preview", tokens, (at - start) / SAMPLE_RATE);
    show("stable", changed < 0 ? tokens : tokens.slice(0, changed), (at - start) / SAMPLE_RATE);
    previous = tokens;
  }
  const length = (end - start) / SAMPLE_RATE;
  final.tokens.forEach((_, index) => {
    const spoken = final.timestamps[index] ?? 0;
    waits.final.push(length - spoken);
    for (const kind of ["preview", "stable"]) waits[kind].push((seen[kind].get(index) ?? length) - spoken);
  });
}

const at = (values, share) => `${[...values].sort((left, right) => left - right)[Math.floor((values.length - 1) * share)].toFixed(1)} 秒`;
const seconds = samples.length / SAMPLE_RATE;
log(`${args.variant} · ${Math.round(seconds)} 秒音频，每 ${args.step} 毫秒识别一次`);
log(`                 等待中位   最慢一成   出来后又变的字`);
log(`等定稿           ${at(waits.final, 0.5)}     ${at(waits.final, 0.9)}`);
log(`预览             ${at(waits.preview, 0.5)}     ${at(waits.preview, 0.9)}     ${percent(counts.preview[0] / counts.preview[1])}`);
log(`连续两次一致     ${at(waits.stable, 0.5)}     ${at(waits.stable, 0.9)}     ${percent(counts.stable[0] / counts.stable[1])}`);
log(`处理器：定稿 ${percent(cpu.final / seconds)}，预览另加 ${percent(cpu.preview / seconds)}（以一个核心计）`);
