/**
 * 双轨实时转写的上屏闸门（纯逻辑，无浏览器依赖）。
 *
 * 线上会议有麦克风（我）和系统音频（远端）两条音轨，各自按停顿切块（5–12 秒）、各自排队转写。
 * 若哪条先转完就先上屏，逐字稿按时间排序时，后到的那条会插到已显示内容的上面
 * （例如你的一句「对」先上屏，随后对方同一时段的话出现在它上方）。
 * 线下只有一条音轨，新内容永远追加在末尾，没有这个问题。
 *
 * 闸门让两条音轨「对齐」后再上屏：一段话只有在其他仍在采集的音轨都已转写到它的
 * 开始时间之后才放行，于是放行顺序与时间顺序一致，新内容永远追加在末尾。
 * 单轨（线下）时没有别的音轨要等，立即放行，行为与以前完全相同。
 *
 * 放行时顺带去掉外放串音：开着扬声器时，麦克风会把远端的声音再录一遍，
 * 与系统音频同一时间、内容几乎一样的麦克风段直接丢弃。
 */
import type { TranscriptSegment } from "../types";

export type GateTrack = "microphone" | "system";

/**
 * 某条音轨迟迟没有进展（重试退避、网关卡住）时，最多压住另一条音轨这么久。
 * 须大于一块的最长时长（12 秒）加正常识别耗时，否则另一条音轨还在录这一块就被提前放行。
 */
export const GATE_MAX_HOLD_MS = 15_000;
/** 串音判定：麦克风段与远端段的时间容差。 */
const BLEED_WINDOW_MS = 2_000;
/** 串音判定：麦克风段至少这么多个字才判断（「对」「好的」这类短回应不动）。 */
const BLEED_MIN_CHARS = 4;
/** 串音判定：麦克风段的字二元组有这么大比例出现在同时段远端文本里。 */
const BLEED_MIN_OVERLAP = 0.6;
/** 放行后仍保留多久的远端段，用于判断稍后到达的麦克风段是否串音。 */
const RECENT_SYSTEM_MS = 20_000;

export interface GateChunk {
  track: GateTrack;
  /** 该块覆盖到的会议时间（毫秒）：这条音轨在此之前的内容都已转写完。 */
  endMs: number;
  /** 该块的「转写中」占位 id；块内文字全部上屏时一起撤掉。 */
  provisionalId: string;
  segments: TranscriptSegment[];
}

export interface GateRelease {
  segments: TranscriptSegment[];
  settledProvisionalIds: string[];
}

interface HeldSegment {
  segment: TranscriptSegment;
  chunk: HeldChunk;
  heldAt: number;
}

interface HeldChunk {
  provisionalId: string;
  remaining: number;
}

const normalized = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();

function bigrams(text: string) {
  const units = [...normalized(text)];
  const grams: string[] = [];
  for (let index = 0; index + 1 < units.length; index += 1) grams.push(units[index] + units[index + 1]);
  return grams;
}

/** 麦克风段是否是远端声音经扬声器串进麦克风的重复。 */
export function isSpeakerBleed(microphone: TranscriptSegment, system: TranscriptSegment[]) {
  if ([...normalized(microphone.text)].length < BLEED_MIN_CHARS) return false;
  const nearby = system.filter((segment) =>
    segment.startMs <= microphone.endMs + BLEED_WINDOW_MS && segment.endMs >= microphone.startMs - BLEED_WINDOW_MS);
  if (!nearby.length) return false;
  const remote = new Set(bigrams(nearby.map((segment) => segment.text).join("")));
  const grams = bigrams(microphone.text);
  if (!grams.length) return false;
  const shared = grams.filter((gram) => remote.has(gram)).length;
  return shared / grams.length >= BLEED_MIN_OVERLAP;
}

export class LiveTranscriptGate {
  private covered = new Map<GateTrack, number>();
  private held: HeldSegment[] = [];
  private settledQueue: string[] = [];
  private recentSystem: TranscriptSegment[] = [];

  /** 一条音轨开始采集：起点之前视为已覆盖（不会去等它还没录的时间）。 */
  startTrack(track: GateTrack, offsetMs: number) {
    if (!this.covered.has(track)) this.covered.set(track, offsetMs);
  }

  /** 音轨暂停后重新开启：关闭期间没有内容，覆盖进度直接推进到当前时刻。 */
  resumeTrack(track: GateTrack, positionMs: number) {
    this.covered.set(track, Math.max(this.covered.get(track) ?? 0, positionMs));
  }

  /** 一条音轨按序完成一个块。 */
  push(chunk: GateChunk, now: number) {
    this.covered.set(chunk.track, Math.max(this.covered.get(chunk.track) ?? 0, chunk.endMs));
    if (!chunk.segments.length) {
      if (chunk.provisionalId) this.settledQueue.push(chunk.provisionalId);
      return;
    }
    const heldChunk: HeldChunk = { provisionalId: chunk.provisionalId, remaining: chunk.segments.length };
    for (const segment of chunk.segments) this.held.push({ segment, chunk: heldChunk, heldAt: now });
  }

  /** 还有没放行的内容（调用方据此安排超时复查）。 */
  get pending() {
    return this.held.length > 0;
  }

  /** 最早一段被压住的时刻，用于安排超时复查。 */
  oldestHeldAt() {
    return this.held.reduce((oldest, item) => Math.min(oldest, item.heldAt), Number.POSITIVE_INFINITY);
  }

  /**
   * 放行可以上屏的内容。
   * @param activeTracks 仍在采集的音轨（暂停的系统音频、已断开的音轨不参与等待）
   * @param flush 停止录音时全部放行
   */
  release(activeTracks: GateTrack[], now: number, { flush = false } = {}): GateRelease {
    const horizon = flush
      ? Number.POSITIVE_INFINITY
      : Math.min(...activeTracks.map((track) => this.covered.get(track) ?? Number.NEGATIVE_INFINITY));
    const timedOut = (item: HeldSegment) => now - item.heldAt >= GATE_MAX_HOLD_MS;
    // 超时的段落按时间顺序放行：连同它之前的所有段落一起，保持上屏顺序单调。
    const latestTimedOut = this.held.filter(timedOut).reduce((max, item) => Math.max(max, item.segment.startMs), Number.NEGATIVE_INFINITY);
    const threshold = Math.max(horizon, latestTimedOut + 1);
    const ready = this.held.filter((item) => item.segment.startMs < threshold);
    this.held = this.held.filter((item) => item.segment.startMs >= threshold);
    ready.sort((left, right) => left.segment.startMs - right.segment.startMs);

    const systemContext = [
      ...this.recentSystem,
      ...ready.filter((item) => item.segment.track === "system").map((item) => item.segment),
      ...this.held.filter((item) => item.segment.track === "system").map((item) => item.segment)
    ];
    const segments: TranscriptSegment[] = [];
    const settled = this.settledQueue.splice(0);
    for (const item of ready) {
      const bleed = item.segment.track === "microphone" && isSpeakerBleed(item.segment, systemContext);
      if (!bleed) segments.push(item.segment);
      item.chunk.remaining -= 1;
      if (item.chunk.remaining === 0 && item.chunk.provisionalId) settled.push(item.chunk.provisionalId);
    }
    const latest = segments.reduce((max, segment) => Math.max(max, segment.endMs), 0);
    this.recentSystem = [...this.recentSystem, ...segments.filter((segment) => segment.track === "system")]
      .filter((segment) => segment.endMs >= latest - RECENT_SYSTEM_MS);
    return { segments, settledProvisionalIds: settled };
  }
}
