/**
 * 回放时间轴的声音全景：把响度波形、发言人和关键结论合到同一组柱子上。
 * 这里只有纯计算（归属、合并、弹簧），绘制在 components/SoundscapeTrack.tsx。
 */
import type { AudioWaveform, TranscriptSegment } from "../types";
import { SPEAKER_COLORS, speakerColor } from "./speaker-color";

/** 没有人说话的柱子。 */
export const NO_SPEAKER = SPEAKER_COLORS.length;
/** 波形到达前，有人说话的位置先画成等高的柱子：只表示「这里有话」，不假装知道响度。 */
const PLACEHOLDER_SPEECH = 0.34;
const FLOOR = 0.07;

export interface SoundscapeMarker {
  ms: number;
  text: string;
}

/** 按开始时间排好序、时长有效的段落；悬停查找与着色共用。 */
export function sortedSpeech(segments: TranscriptSegment[]): TranscriptSegment[] {
  return segments
    .filter((segment) => segment.endMs > segment.startMs)
    .sort((left, right) => left.startMs - right.startMs);
}

/** 每根柱子归给在它的时间范围里说得最久的人；返回 SPEAKER_COLORS 下标，无人说话为 NO_SPEAKER。 */
export function speakerBins(speech: TranscriptSegment[], durationMs: number, count: number): Uint8Array {
  const bins = new Uint8Array(count).fill(NO_SPEAKER);
  if (durationMs <= 0 || count <= 0) return bins;
  const width = durationMs / count;
  const talk = new Float32Array(count * SPEAKER_COLORS.length);
  for (const segment of speech) {
    const color = SPEAKER_COLORS.findIndex((name) => name === speakerColor(segment.speakerId));
    if (color < 0) continue;
    const last = Math.min(count - 1, Math.ceil(segment.endMs / width) - 1);
    for (let bin = Math.max(0, Math.floor(segment.startMs / width)); bin <= last; bin += 1) {
      const overlap = Math.min(segment.endMs, (bin + 1) * width) - Math.max(segment.startMs, bin * width);
      talk[bin * SPEAKER_COLORS.length + color] += overlap;
    }
  }
  for (let bin = 0; bin < count; bin += 1) {
    let longest = 0;
    for (let color = 0; color < SPEAKER_COLORS.length; color += 1) {
      const value = talk[bin * SPEAKER_COLORS.length + color];
      if (value > longest) {
        longest = value;
        bins[bin] = color;
      }
    }
  }
  return bins;
}

/**
 * 柱高（0–1）。波形与播放器各有自己的时长（浏览器录的 WebM 没有时长头），
 * 按绝对时间对齐而不是按比例拉伸；波形没覆盖到的部分留在底线。
 */
export function barHeights(
  waveform: AudioWaveform | null,
  bins: Uint8Array,
  durationMs: number
): Float32Array {
  const count = bins.length;
  const heights = new Float32Array(count).fill(FLOOR);
  if (!waveform?.peaks.length || waveform.durationMs <= 0) {
    for (let bin = 0; bin < count; bin += 1) if (bins[bin] !== NO_SPEAKER) heights[bin] = PLACEHOLDER_SPEECH;
    return heights;
  }
  const perBin = (durationMs / count) * (waveform.peaks.length / waveform.durationMs);
  for (let bin = 0; bin < count; bin += 1) {
    const from = Math.floor(bin * perBin);
    const to = Math.min(waveform.peaks.length, Math.max(from + 1, Math.floor((bin + 1) * perBin)));
    // 与主进程同一种合并：最响与平均的中点。
    let loudest = 0;
    let total = 0;
    for (let index = from; index < to; index += 1) {
      loudest = Math.max(loudest, waveform.peaks[index]);
      total += waveform.peaks[index];
    }
    if (to > from) heights[bin] = Math.max(FLOOR, (loudest + total / (to - from)) / 510);
  }
  return heights;
}

/** 某一刻正在说的段落；两轨同时有人说话时取后开口的那一位。 */
export function speechAt(speech: TranscriptSegment[], ms: number): TranscriptSegment | null {
  let low = 0;
  let high = speech.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (speech[middle].startMs <= ms) low = middle + 1;
    else high = middle;
  }
  // 重叠只发生在相邻几段之间，往回看几段就够，不必扫完整场。
  for (let index = low - 1; index >= Math.max(0, low - 8); index -= 1) {
    if (speech[index].endMs > ms) return speech[index];
  }
  return null;
}

/** 有出处时间的关键结论。 */
export function conclusionMarkers(
  keyPoints: string[],
  times: (number | null)[] | undefined,
  headlines: (string | null)[] | undefined,
  durationMs: number
): SoundscapeMarker[] {
  return keyPoints.flatMap((point, index) => {
    const ms = times?.[index];
    const text = headlines?.[index]?.trim() || point.trim();
    return typeof ms === "number" && ms >= 0 && ms <= durationMs && text ? [{ ms, text }] : [];
  });
}

/** 离 ms 最近且不超过 toleranceMs 的标记。 */
export function nearestMarker(markers: SoundscapeMarker[], ms: number, toleranceMs: number): SoundscapeMarker | null {
  let nearest: SoundscapeMarker | null = null;
  let distance = toleranceMs;
  for (const marker of markers) {
    const gap = Math.abs(marker.ms - ms);
    if (gap <= distance) {
      nearest = marker;
      distance = gap;
    }
  }
  return nearest;
}

/** 弹簧步长上限：标签页切回来的长帧也按小步积分，不会炸开。 */
const STEP = 1 / 120;

/**
 * 一组互相独立的弹簧。每根柱子各自追目标，指针划过时留下一道回落的尾波。
 * advance 返回是否仍在运动；全部停稳后调用方就不再请求下一帧。
 */
export function createSpringField(count: number, stiffness = 320, damping = 24) {
  const value = new Float32Array(count);
  const target = new Float32Array(count);
  const velocity = new Float32Array(count);
  return {
    value,
    target,
    settle() {
      value.set(target);
      velocity.fill(0);
    },
    advance(seconds: number): boolean {
      const steps = Math.max(1, Math.ceil(Math.min(seconds, 0.05) / STEP));
      const dt = Math.min(seconds, 0.05) / steps;
      let moving = false;
      for (let index = 0; index < count; index += 1) {
        for (let step = 0; step < steps; step += 1) {
          velocity[index] += ((target[index] - value[index]) * stiffness - velocity[index] * damping) * dt;
          value[index] += velocity[index] * dt;
        }
        if (Math.abs(target[index] - value[index]) < 0.002 && Math.abs(velocity[index]) < 0.02) {
          value[index] = target[index];
          velocity[index] = 0;
        } else {
          moving = true;
        }
      }
      return moving;
    }
  };
}
