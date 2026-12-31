#!/usr/bin/env node
/**
 * 生成说话人评测的合成对话：每个人一个系统中文语音，逐句拼到时间轴上，并记下谁在什么时候说。
 *
 *   npm run eval:speakers:make [-- --force]
 *
 * 时间轴按固定规则安排，尽量像真的会：
 *   - 短应答接得快（150 毫秒），其他换人隔 350 毫秒；
 *   - 每第 6 次换人是抢话：上一句还剩 0.7 秒就开口；
 *   - 每第 5 句长话中间，另一个人插一声「嗯」「对」。
 * 两种声学条件：clean 原声；far 有人坐得远（每人音量不同）、有混响和底噪，整体约 -32 dBFS。
 */
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inParallel, log } from "../eval-shared.mjs";
import { mixAtSnr, pinkNoise, readPcm, rms, SAMPLE_RATE, toPcmWav, writePcm } from "../asr-eval/audio.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const output = path.join(root, "eval/speakers/.cache/audio");
const force = process.argv.includes("--force");
const BACKCHANNELS = ["嗯。", "对。", "好。", "是的。"];
/** 远近不同：第几个人小多少分贝。 */
const FAR_GAIN_DB = [0, -7, -4, -10, -6];

const exists = (file) => access(file).then(() => true, () => false);
const ms = (samples) => Math.round((samples / SAMPLE_RATE) * 1_000);
const at = (time) => Math.round((time / 1_000) * SAMPLE_RATE);

function say(voice, text, file) {
  return new Promise((resolve, reject) => {
    const child = spawn("say", ["-v", voice, "-o", file, "--file-format=WAVE", "--data-format=LEI16@16000", text]);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`say 失败（${voice}）：${stderr}`))));
  });
}

/** 哪些地方真的有声音：按 20 毫秒看电平，0.3 秒以内的停顿算在话里。 */
function activeSpans(samples) {
  const step = SAMPLE_RATE / 50;
  const spans = [];
  for (let from = 0; from < samples.length; from += step) {
    if (rms(samples.subarray(from, from + step)) < 200) continue;
    const last = spans.at(-1);
    if (last && from - last[1] <= SAMPLE_RATE * 0.3) last[1] = from + step;
    else spans.push([from, from + step]);
  }
  return spans;
}

function schedule(lines, clips) {
  const placed = [];
  let turns = 0;
  let longs = 0;
  let end = 400;
  const people = [...new Set(lines.map(([speaker]) => speaker))];
  lines.forEach(([speaker, text], index) => {
    const duration = ms(clips[index].length);
    const previous = placed.filter((item) => item.kind !== "backchannel").at(-1);
    let gap = 450;
    let kind = "turn";
    if (previous && previous.speaker !== speaker) {
      turns += 1;
      const interrupts = turns % 6 === 0 && previous.endMs - previous.startMs > 2_500;
      gap = interrupts ? -700 : duration < 1_500 ? 150 : 350;
      if (interrupts) kind = "interrupt";
    }
    const startMs = Math.max(0, end + gap);
    placed.push({ speaker, text, startMs, endMs: startMs + duration, kind, clip: clips[index] });
    end = startMs + duration;
    if (duration > 4_000 && ++longs % 5 === 0) {
      const other = people[(people.indexOf(speaker) + 1) % people.length];
      placed.push({ speaker: other, kind: "backchannel", at: startMs + Math.round(duration * 0.55), text: BACKCHANNELS[longs % BACKCHANNELS.length] });
    }
  });
  return placed;
}

/** 系统自带的中文声音大多出自同一个合成器，声纹彼此太像；变调后才像不同的人（相似度不超过 0.45，真人示例也是这个水平）。 */
async function clipOf({ voice, pitch }, text, workDir, name) {
  const raw = path.join(workDir, `${name}.wav`);
  const pcm = path.join(workDir, `${name}-pcm.wav`);
  await say(voice, text, raw);
  await toPcmWav(raw, pcm, pitch === 1 ? [] : [`asetrate=${Math.round(SAMPLE_RATE * pitch)}`, `aresample=${SAMPLE_RATE}`, `atempo=${(1 / pitch).toFixed(3)}`]);
  const samples = await readPcm(pcm);
  const spans = activeSpans(samples);
  return samples.slice(spans[0]?.[0] ?? 0, spans.at(-1)?.[1] ?? samples.length);
}

function mix(placed, people, gains) {
  const total = Math.max(...placed.map((item) => item.endMs)) + 600;
  const sum = new Float64Array(at(total));
  for (const item of placed) {
    const gain = 10 ** (gains[people.indexOf(item.speaker)] / 20);
    item.clip.forEach((value, index) => { sum[at(item.startMs) + index] += value * gain; });
  }
  return Int16Array.from(sum, (value) => Math.max(-32_768, Math.min(32_767, Math.round(value))));
}

const scaleTo = (samples, dbfs) => {
  const gain = (32_768 * 10 ** (dbfs / 20)) / Math.max(1, rms(samples));
  return Int16Array.from(samples, (value) => Math.max(-32_768, Math.min(32_767, Math.round(value * gain))));
};

const corpus = JSON.parse(await readFile(path.join(root, "eval/speakers/cases.json"), "utf8"));
const workDir = await mkdtemp(path.join(tmpdir(), "mf-speakers-"));
try {
  for (const variant of corpus.variants) await mkdir(path.join(output, variant), { recursive: true });
  for (const [caseIndex, item] of corpus.cases.entries()) {
    const truthPath = path.join(output, `${item.id}.json`);
    if (!force && await exists(truthPath)) {
      log(`· ${item.id} 已存在，跳过（--force 重新生成）`);
      continue;
    }
    const lines = item.lines
      ?? JSON.parse(await readFile(path.join(root, item.from), "utf8")).cases.find((entry) => entry.id === item.id).lines;
    const people = [...new Set(lines.map(([speaker]) => speaker))];
    // 每场换一批语音顺序，免得某个声音总是同一个角色。
    const voiceOf = (speaker) => corpus.voices[(people.indexOf(speaker) + caseIndex) % corpus.voices.length];
    const clips = [];
    await inParallel(lines.map((line, index) => [index, ...line]), 6, async ([index, speaker, text]) => {
      clips[index] = await clipOf(voiceOf(speaker), text, workDir, `${item.id}-${index}`);
    });
    const placed = schedule(lines, clips);
    for (const [index, entry] of placed.entries()) {
      if (entry.clip) continue;
      entry.clip = await clipOf(voiceOf(entry.speaker), entry.text, workDir, `${item.id}-b${index}`);
      Object.assign(entry, { startMs: entry.at, endMs: entry.at + ms(entry.clip.length) });
      delete entry.at;
    }
    const clean = scaleTo(mix(placed, people, people.map(() => 0)), -20);
    await writePcm(path.join(output, "clean", `${item.id}.wav`), clean);
    const dry = path.join(workDir, `${item.id}-dry.wav`);
    const wet = path.join(workDir, `${item.id}-wet.wav`);
    await writePcm(dry, scaleTo(mix(placed, people, FAR_GAIN_DB), -20));
    await toPcmWav(dry, wet, ["aecho=0.8:0.7:23|47|83:0.35|0.25|0.15", "lowpass=f=6000"]);
    const reverberant = await readPcm(wet);
    await writePcm(path.join(output, "far", `${item.id}.wav`), scaleTo(mixAtSnr(reverberant, pinkNoise(reverberant.length, 700 + caseIndex), 15), -32));
    await writeFile(truthPath, JSON.stringify({
      id: item.id,
      people,
      utterances: placed.map(({ clip, startMs, ...entry }) => ({
        ...entry, startMs, spans: activeSpans(clip).map(([from, to]) => [startMs + ms(from), startMs + ms(to)])
      })).sort((left, right) => left.startMs - right.startMs)
    }));
    log(`✓ ${item.id}（${people.length} 人，${placed.length} 句，${(ms(clean.length) / 1_000).toFixed(0)} 秒）`);
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
