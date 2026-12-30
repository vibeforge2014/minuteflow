/** 在增强前判断整块是否没有人声。只跳过完整的空窗，不裁剪原声或改变会议时间轴。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isSilenceSkipEnabled, isSilentPcmWav, parsePcmWav } from "./audio-quality.mjs";
import { createAsrWorkerHost } from "./asr-runtime.mjs";

const MODEL_SHA256 = "2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f";
const RATE = 16_000;
const WINDOW = 512;
const host = createAsrWorkerHost({ serviceName: "minuteflow-vad", timeoutMs: 3_000 });
let detector;
let unavailableUntil = 0;

/** 仅在独立进程或离线评测里执行原生推理。块之间不继承状态（可能来自不同音轨）。 */
export function detectSpeech(samples) {
  if (!detector) {
    const { Vad } = createRequire(import.meta.url)("sherpa-onnx-node");
    const model = fileURLToPath(new URL("../../resources/vad/silero_vad.onnx", import.meta.url))
      .replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2");
    if (createHash("sha256").update(readFileSync(model)).digest("hex") !== MODEL_SHA256) {
      throw new Error("内置人声检测模型校验失败。");
    }
    detector = new Vad({
      sileroVad: { model, threshold: 0.3, minSpeechDuration: 0.09, minSilenceDuration: 0.15, windowSize: WINDOW, maxSpeechDuration: 30 },
      sampleRate: RATE, numThreads: 1, provider: "cpu", debug: 0
    }, 35);
  }
  detector.reset();
  // 安静的远场人声适当放大，尾部补零让最后几个音节也能参与检测。
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const gain = Math.min(32, 1 / peak);
  const input = new Float32Array(samples.length + WINDOW * 6);
  for (let i = 0; i < samples.length; i++) input[i] = samples[i] * gain;
  for (let i = 0; i + WINDOW <= input.length; i += WINDOW) {
    detector.acceptWaveform(input.subarray(i, i + WINDOW));
    if (detector.isDetected() || !detector.isEmpty()) return true;
  }
  detector.flush();
  return !detector.isEmpty();
}

export async function isNonSpeech(samples) {
  // 极短的收尾块可能只有一声回应。组件缺失、进程退出或超时也放行原来的识别。
  if (!isSilenceSkipEnabled() || samples.length < RATE / 2 || Date.now() < unavailableUntil) return false;
  try {
    const speech = process.versions.electron
      ? (await host.decode({ type: "vad", samples })).speech
      : detectSpeech(samples);
    return speech === false;
  } catch (error) {
    unavailableUntil = Date.now() + 60_000;
    console.warn("[vad] 人声检测不可用，保留原有转写。", error.message);
    return false;
  }
}

export async function isNonSpeechWav(buffer, { leadingMs = 0 } = {}) {
  if (isSilentPcmWav(buffer, { leadingMs })) return true;
  const wav = parsePcmWav(buffer);
  if (!isSilenceSkipEnabled() || !wav || wav.channels !== 1 || wav.sampleRate !== RATE) return false;
  const start = Math.max(0, Math.round(leadingMs * RATE / 1000));
  const count = Math.floor(wav.length / 2) - start;
  if (count <= 0) return false;
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = buffer.readInt16LE(wav.start + (start + i) * 2) / 32768;
  return isNonSpeech(samples);
}

export function stopSpeechActivity() {
  host.stop(new Error("人声检测已结束。"));
}
