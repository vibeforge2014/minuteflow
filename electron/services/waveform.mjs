/**
 * 回放波形：把一份录音压成固定数量的响度柱，供播放器画整场声音全景。
 *
 * 音频经 FFmpeg 解码成 8 kHz 单声道 PCM 流，边到边累计，只留每 50 毫秒一个响度值，
 * 两小时的录音也不会整段进内存。结果只缓存在内存里：录音删除后不会在磁盘上留下派生数据。
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

const SAMPLE_RATE = 8_000;
const FRAME_SAMPLES = SAMPLE_RATE / 20;
/** 返回给界面的柱数上限：超过常见窗口宽度即可，界面再按实际像素合并。 */
export const WAVEFORM_BUCKETS = 2_048;
/** 整条录音都低于这个响度（约 -66 dBFS）时视为静音，不把底噪放大成波形。 */
const SILENCE_RMS = 0.0005;
const CACHE_LIMIT = 24;

/** 逐块累计 16 位小端 PCM 的响度；块边界可以落在任意字节上。 */
export function createLoudnessMeter(frameSamples = FRAME_SAMPLES) {
  const frames = [];
  let sum = 0;
  let count = 0;
  let samples = 0;
  let carry = -1;
  const add = (low, high) => {
    const value = ((high << 24) >> 16 | low) / 32_768;
    sum += value * value;
    samples += 1;
    count += 1;
    if (count === frameSamples) {
      frames.push(Math.sqrt(sum / count));
      sum = 0;
      count = 0;
    }
  };
  return {
    push(chunk) {
      let index = 0;
      if (carry >= 0 && chunk.length) {
        add(carry, chunk[0]);
        carry = -1;
        index = 1;
      }
      for (; index + 1 < chunk.length; index += 2) add(chunk[index], chunk[index + 1]);
      if (index < chunk.length) carry = chunk[index];
    },
    finish() {
      if (count) frames.push(Math.sqrt(sum / count));
      sum = 0;
      count = 0;
      return { frames, samples };
    }
  };
}

/**
 * 响度帧 → 0–255 的柱高。每根柱取区间内最响一帧与平均值的中点：
 * 短促的发言不会被平均掉，连续说话时又保留字句之间的起伏；
 * 以第 98 百分位为满格，一声咳嗽或关门不会把整场人声压扁。
 */
export function toPeaks(frames, buckets = WAVEFORM_BUCKETS) {
  const size = Math.min(buckets, frames.length);
  const peaks = new Uint8Array(size);
  if (!size) return peaks;
  const sorted = Float32Array.from(frames).sort();
  const reference = sorted[Math.floor((sorted.length - 1) * 0.98)];
  if (reference < SILENCE_RMS) return peaks;
  for (let bucket = 0; bucket < size; bucket += 1) {
    const from = Math.floor((bucket * frames.length) / size);
    const to = Math.max(from + 1, Math.floor(((bucket + 1) * frames.length) / size));
    let loudest = 0;
    let total = 0;
    for (let index = from; index < to; index += 1) {
      loudest = Math.max(loudest, frames[index]);
      total += frames[index];
    }
    const loudness = (loudest + total / (to - from)) / 2;
    // 略微抬高低响度，让轻声说话的人也看得见。
    peaks[bucket] = Math.round(Math.min(1, loudness / reference) ** 0.75 * 255);
  }
  return peaks;
}

/** 解码一份录音并返回波形；取消时以 signal.reason 拒绝。 */
export function extractWaveform({ ffmpegPath, filePath, signal }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const meter = createLoudnessMeter();
    const child = spawn(ffmpegPath, [
      "-hide_banner", "-nostdin", "-loglevel", "error",
      "-i", filePath,
      "-map", "0:a:0", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stdout.on("data", (chunk) => meter.push(chunk));
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      const { frames, samples } = meter.finish();
      if (code !== 0 || !samples) return reject(new Error(`波形解码失败（${code}）：${stderr.trim()}`));
      resolve({ peaks: toPeaks(frames), durationMs: Math.round((samples / SAMPLE_RATE) * 1_000) });
    });
  });
}

/**
 * 带缓存的波形读取。文件内容变了（大小或修改时间不同）就重新解码；
 * 同一份录音的并发请求共用一次解码；快速切换会议时，只保留最新一份的解码进程。
 */
export function createWaveformReader(extract = extractWaveform) {
  const cache = new Map();
  let active = null;
  return async function readWaveform({ ffmpegPath, filePath }) {
    const info = await stat(filePath);
    const key = `${filePath}:${info.size}:${info.mtimeMs}`;
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    if (active?.key === key) return active.promise;
    active?.controller.abort(new DOMException("已切换到其他录音。", "AbortError"));
    const controller = new AbortController();
    const job = { key, controller, promise: null };
    job.promise = extract({ ffmpegPath, filePath, signal: controller.signal })
      .then((waveform) => {
        cache.set(key, waveform);
        if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
        return waveform;
      })
      .finally(() => { if (active === job) active = null; });
    active = job;
    return job.promise;
  };
}
