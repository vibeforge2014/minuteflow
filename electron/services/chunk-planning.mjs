/**
 * 自适应转录切块计划（纯函数，无 Electron 依赖，便于单测）。
 *
 * 10 秒固定网格只是兜底：真实的目标是让每个传输块起止于自然停顿。
 * 边界在目标点前后一个小窗口内吸附最近的静音中点，避免把词切成两半
 * 伤害识别断句；找不到可用静音时回落到固定网格。块长始终限制在
 * [minMs, maxMs]，保证进度节奏与单块转录时延可控。
 */

export const ADAPTIVE_CHUNK_TARGET_MS = 10_000;
/** 边界搜索半径：目标点前后各 2.5 秒内的静音才参与吸附。 */
export const ADAPTIVE_CHUNK_WINDOW_MS = 2_500;
export const ADAPTIVE_CHUNK_MIN_MS = 7_000;
export const ADAPTIVE_CHUNK_MAX_MS = 13_000;

/**
 * 规划切块边界（含 0 起点，不含终点；尾块 = 最后边界到 duration）。
 * @param {number} durationMs 音频总时长（毫秒）
 * @param {Array<number>} silenceMidpointsMs 静音段中点列表（毫秒，无需排序）
 * @param {object} [tuning] 目标/窗口/上下限覆盖（测试用）
 * @returns {Array<number>} 升序边界列表，首项恒为 0
 */
export function planTranscriptionChunkBoundaries(durationMs, silenceMidpointsMs = [], {
  targetMs = ADAPTIVE_CHUNK_TARGET_MS,
  windowMs = ADAPTIVE_CHUNK_WINDOW_MS,
  minMs = ADAPTIVE_CHUNK_MIN_MS,
  maxMs = ADAPTIVE_CHUNK_MAX_MS
} = {}) {
  const duration = Math.max(0, Number(durationMs) || 0);
  const boundaries = [0];
  while (duration - boundaries[boundaries.length - 1] > maxMs) {
    const previous = boundaries[boundaries.length - 1];
    const nominal = previous + targetMs;
    const candidate = silenceMidpointsMs
      .filter((point) =>
        point > previous + minMs
        && point < previous + maxMs
        && Math.abs(point - nominal) <= windowMs)
      .sort((left, right) => Math.abs(left - nominal) - Math.abs(right - nominal))[0];
    boundaries.push(candidate ?? nominal);
  }
  return boundaries;
}

/**
 * 解析 ffmpeg silencedetect 的 stderr，返回各静音段中点（毫秒，升序）。
 * 事件按出现顺序配对：每个 silence_start 与其后第一个 silence_end 组成一段；
 * 未闭合的 start、孤立的 end 一律忽略。贴近文件结尾的静音对切界没有价值，跳过。
 * @param {string} stderr ffmpeg stderr 文本
 * @param {number} [durationMs] 音频总时长；缺省视为无限长
 * @returns {Array<number>}
 */
export function parseSilenceMidpoints(stderr, durationMs = Number.POSITIVE_INFINITY) {
  const events = [];
  for (const match of String(stderr || "").matchAll(/silence_(start|end):\s*(-?\d+(?:\.\d+)?)/g)) {
    events.push({ kind: match[1], atMs: Number(match[2]) * 1000 });
  }
  const midpoints = [];
  let openStartMs = null;
  for (const event of events) {
    if (event.kind === "start") {
      openStartMs = event.atMs;
    } else if (openStartMs !== null) {
      const endMs = Math.min(event.atMs, durationMs);
      if (openStartMs < durationMs - 500) {
        midpoints.push(Math.round((openStartMs + endMs) / 2));
      }
      openStartMs = null;
    }
  }
  return midpoints.sort((left, right) => left - right);
}

/** 固定门限：安静录音里沿用旧的 silencedetect 判定（-35 dBFS）。 */
export const PAUSE_FIXED_DBFS = -35;
const PAUSE_FRAME_MS = 30;
const PAUSE_MIN_MS = 300;

/**
 * 在 PCM 上找停顿（返回各停顿中点，毫秒，升序），供切块边界吸附。
 *
 * 固定 -35 dBFS 门限只在安静录音里有效：会议室底噪高于它时一个停顿都找不到，
 * 录得很轻（整体低于它）时整段都被当成停顿，两种情况切块都会退回固定网格、把词切成两半。
 * 这里按这条录音自己的电平定门限：
 *   - 底噪取各帧电平的第 10 百分位，人声取第 95 百分位；
 *   - 门限在「底噪之上一小段」与 -35 dBFS 之间取较高者，且至少比人声低 6 dB；
 *   - 人声与底噪相差不足 6 dB（纯噪声、纯静音或一直有人说话）时不下结论，返回空数组。
 * 安静且音量正常的录音算出来仍是 -35 dBFS，行为与以前一致。
 *
 * @param {Int16Array} samples 单声道 16-bit PCM
 * @param {number} [sampleRate]
 * @param {{minPauseMs?: number}} [options]
 * @returns {number[]}
 */
export function detectPauseMidpoints(samples, sampleRate = 16_000, { minPauseMs = PAUSE_MIN_MS } = {}) {
  const frameSize = Math.max(1, Math.round((sampleRate * PAUSE_FRAME_MS) / 1000));
  const frameCount = Math.floor((samples?.length ?? 0) / frameSize);
  if (frameCount < 4) return [];
  const levels = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let energy = 0;
    const from = frame * frameSize;
    for (let index = from; index < from + frameSize; index += 1) {
      const value = samples[index] / 32768;
      energy += value * value;
    }
    levels[frame] = 10 * Math.log10(energy / frameSize || 1e-10);
  }
  const sorted = Float32Array.from(levels).sort();
  const floorDb = sorted[Math.floor((frameCount - 1) * 0.1)];
  const speechDb = sorted[Math.floor((frameCount - 1) * 0.95)];
  const range = speechDb - floorDb;
  if (range < 6) return [];
  const margin = Math.min(15, Math.max(3, range * 0.35));
  const threshold = Math.min(Math.max(PAUSE_FIXED_DBFS, floorDb + margin), speechDb - 6);

  const durationMs = (frameCount * frameSize * 1000) / sampleRate;
  const minFrames = Math.ceil(minPauseMs / PAUSE_FRAME_MS);
  const midpoints = [];
  let runStart = -1;
  for (let frame = 0; frame <= frameCount; frame += 1) {
    const quiet = frame < frameCount && levels[frame] < threshold;
    if (quiet) {
      if (runStart < 0) runStart = frame;
      continue;
    }
    if (runStart >= 0 && frame - runStart >= minFrames) {
      const startMs = runStart * PAUSE_FRAME_MS;
      // 贴近结尾的停顿对切界没有价值，与 parseSilenceMidpoints 一致。
      if (startMs < durationMs - 500) midpoints.push(Math.round((startMs + frame * PAUSE_FRAME_MS) / 2));
    }
    runStart = -1;
  }
  return midpoints;
}
