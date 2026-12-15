/**
 * 评测脚本用的音频工具：托管 FFmpeg、16 kHz 单声道 PCM 读写、确定性噪声。
 * 只在 Node 下运行，不依赖 Electron。
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { parsePcmWav } from "../../electron/services/audio-quality.mjs";

const require = createRequire(import.meta.url);

export const SAMPLE_RATE = 16_000;

/** 与应用同一份打包 FFmpeg，避免系统版本差异影响结果。 */
export function ffmpegPath() {
  return require("@ffmpeg-installer/ffmpeg").path;
}

/** 运行 FFmpeg，返回 stderr；非零退出时抛出带尾部日志的错误。 */
export function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`FFmpeg 退出码 ${code}：${stderr.slice(-600)}`));
    });
  });
}

/** 任意音频 → 16 kHz 单声道 PCM WAV 文件。 */
export async function toPcmWav(input, output, filters = []) {
  const args = ["-y", "-i", input, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE)];
  if (filters.length) args.push("-af", filters.join(","));
  args.push("-c:a", "pcm_s16le", output);
  await runFfmpeg(args);
}

/** 读 16-bit PCM WAV 为 Int16Array（要求单声道 16 kHz）。 */
export async function readPcm(filePath) {
  const buffer = await readFile(filePath);
  const wav = parsePcmWav(buffer);
  if (!wav || wav.channels !== 1 || wav.sampleRate !== SAMPLE_RATE) {
    throw new Error(`${filePath} 不是 16 kHz 单声道 16-bit WAV`);
  }
  const samples = new Int16Array(wav.length / 2);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = buffer.readInt16LE(wav.start + index * 2);
  }
  return samples;
}

/** Int16Array → 标准 44 字节头 WAV Buffer。 */
export function encodeWav(samples) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples.length * 2, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index += 1) buffer.writeInt16LE(samples[index], 44 + index * 2);
  return buffer;
}

export async function writePcm(filePath, samples) {
  await writeFile(filePath, encodeWav(samples));
}

export function rms(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

/** 固定种子的伪随机数（mulberry32），保证每次生成的噪声完全一致。 */
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Paul Kellet 近似粉红噪声（贴近空调、风扇等会议室底噪的频谱）。 */
export function pinkNoise(length, seed = 1) {
  const random = seededRandom(seed);
  const output = new Float64Array(length);
  let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
  for (let index = 0; index < length; index += 1) {
    const white = random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    output[index] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
    b6 = white * 0.115926;
  }
  return output;
}

/** 按目标信噪比把噪声叠加到语音上（信噪比按整段 RMS 计算）。 */
export function mixAtSnr(speech, noise, snrDb) {
  let noiseEnergy = 0;
  for (let index = 0; index < speech.length; index += 1) noiseEnergy += noise[index] ** 2;
  const noiseRms = Math.sqrt(noiseEnergy / Math.max(1, speech.length));
  const gain = noiseRms ? rms(speech) / (noiseRms * 10 ** (snrDb / 20)) : 0;
  const output = new Int16Array(speech.length);
  for (let index = 0; index < speech.length; index += 1) {
    output[index] = Math.max(-32768, Math.min(32767, Math.round(speech[index] + noise[index] * gain)));
  }
  return output;
}
