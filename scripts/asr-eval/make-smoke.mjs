#!/usr/bin/env node
/**
 * 生成合成冒烟集音频：eval/asr/smoke/cases.json → eval/asr/.cache/smoke/<variant>/<id>.wav
 *
 * 用 macOS 系统中文语音逐句朗读，句间留 0.5 秒、换人留 1 秒停顿（让自适应切块能吸附到自然停顿）。
 * 每条用例再派生几种声学条件：
 *   clean  原声
 *   noisy  叠加粉红噪声，信噪比 10 dB（空调、风扇）
 *   quiet  整体压到约 -38 dBFS（离麦克风远、增益过低）
 *   phone  300–3400 Hz 带通并降到 8 kHz 再升回（电话 / 低码率会议软件）
 * 音频只依赖系统语音与固定种子噪声，同一台机器上重复生成结果一致；不入库。
 *
 * 用法：node scripts/asr-eval/make-smoke.mjs [--force]
 */
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mixAtSnr, pinkNoise, readPcm, rms, SAMPLE_RATE, toPcmWav, writePcm } from "./audio.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const corpusPath = path.join(root, "eval/asr/smoke/cases.json");
const outputRoot = path.join(root, "eval/asr/.cache/smoke");
const force = process.argv.includes("--force");

function say(voice, text, output) {
  return new Promise((resolve, reject) => {
    const child = spawn("say", ["-v", voice, "-o", output, "--file-format=WAVE", "--data-format=LEI16@16000", text]);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`say 失败（${voice}）：${stderr}`))));
  });
}

const exists = (filePath) => access(filePath).then(() => true, () => false);

function silence(ms) {
  return new Int16Array(Math.round((SAMPLE_RATE * ms) / 1000));
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Int16Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function scale(samples, targetDbfs) {
  const gain = (32768 * 10 ** (targetDbfs / 20)) / Math.max(1, rms(samples));
  return Int16Array.from(samples, (value) => Math.max(-32768, Math.min(32767, Math.round(value * gain))));
}

async function renderCase(testCase, voices, workDir) {
  const parts = [silence(400)];
  let previousSpeaker = null;
  for (const [index, [speaker, text]] of testCase.lines.entries()) {
    const voice = voices[speaker];
    if (!voice) throw new Error(`${testCase.id} 第 ${index + 1} 句的说话人 ${speaker} 没有配置语音`);
    const raw = path.join(workDir, `${testCase.id}-${index}.wav`);
    await say(voice, text, raw);
    // say 输出的 WAVE 头里可能带 FLLR 填充块，统一经 FFmpeg 规整成标准 PCM。
    const normalized = path.join(workDir, `${testCase.id}-${index}-pcm.wav`);
    await toPcmWav(raw, normalized);
    if (index > 0) parts.push(silence(speaker === previousSpeaker ? 500 : 1000));
    parts.push(await readPcm(normalized));
    previousSpeaker = speaker;
  }
  parts.push(silence(600));
  return scale(concat(parts), -20);
}

async function main() {
  const corpus = JSON.parse(await readFile(corpusPath, "utf8"));
  const workDir = await mkdtemp(path.join(tmpdir(), "mf-asr-smoke-"));
  try {
    for (const variant of corpus.variants) await mkdir(path.join(outputRoot, variant), { recursive: true });
    // followups 是同主题的第二场会议（词汇记忆评测用），与第一场共用同一套声学条件。
    for (const [caseIndex, testCase] of [...corpus.cases, ...(corpus.followups ?? [])].entries()) {
      const cleanPath = path.join(outputRoot, "clean", `${testCase.id}.wav`);
      if (!force && await exists(cleanPath)) {
        process.stdout.write(`· ${testCase.id} 已存在，跳过（--force 重新生成）\n`);
        continue;
      }
      const clean = await renderCase(testCase, corpus.voices, workDir);
      await writePcm(cleanPath, clean);
      await writePcm(path.join(outputRoot, "noisy", `${testCase.id}.wav`), mixAtSnr(clean, pinkNoise(clean.length, 1000 + caseIndex), 10));
      await writePcm(path.join(outputRoot, "quiet", `${testCase.id}.wav`), scale(clean, -38));
      await toPcmWav(cleanPath, path.join(outputRoot, "phone", `${testCase.id}.wav`), [
        "highpass=f=300", "lowpass=f=3400", "aresample=8000", "aresample=16000"
      ]);
      process.stdout.write(`✓ ${testCase.id}（${(clean.length / SAMPLE_RATE).toFixed(1)} 秒）\n`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  process.stdout.write(`冒烟集音频已生成：${path.relative(root, outputRoot)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
