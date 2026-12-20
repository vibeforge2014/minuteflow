/**
 * 转录流式揭示核心（纯函数）。转录文本以传输块为粒度到达（导入约 10 秒一块、
 * 直播约 5–12 秒一块），直接渲染会一次砸出整段；这里把每段的新增文本放入揭示队列，
 * 由 useStreamingTranscript 按 typewriter 节奏逐拍出字，得到与 AI 问答一致的
 * 流式观感。规则：
 * - revealed 记录每个在场段已揭示的字符数（完整揭示也保留，用于检测后续追加）；
 * - queue 只收还有待揭示文本的段，按到达顺序逐段揭示（一段铺完才铺下一段）；
 * - 非追加的改写（识别修正/替换）立即揭示到位，不重打；
 * - 会话结束（active=false）或切换会议时全部立即揭示，历史内容绝不打字机。
 */
import type { TranscriptSegment } from "../types";
import { typewriterStep } from "./typewriter";

export interface TranscriptRevealState {
  /** 每段已揭示的字符数；值 ≥ 文本长度 = 该段已完整揭示。 */
  revealed: Map<string, number>;
  /** 上一份完整原文，用于区分续写与识别修正。 */
  textById: Map<string, string>;
  /** 仍有待揭示文本的段 id，按到达顺序。 */
  queue: string[];
  /** 标点小停剩余拍数（一拍 40ms）。 */
  pauseTicks: number;
}

export function emptyRevealState(): TranscriptRevealState {
  return { revealed: new Map(), textById: new Map(), queue: [], pauseTicks: 0 };
}

/**
 * 新转录到达（或激活状态变化）时更新揭示状态。
 * @param segments 当前完整转录（揭示长度以其文本为准）
 * @param state 上一状态（原地更新后返回）
 * @param active 转录是否仍在进行；false 时清空全部揭示记账（直接透传渲染）
 */
export function absorbTranscriptSegments(
  segments: TranscriptSegment[],
  state: TranscriptRevealState,
  active: boolean
): TranscriptRevealState {
  if (!active) {
    return seedTranscriptReveal(segments, state, false);
  }
  const nextText = sourceText(segments);
  const pending = new Set(state.queue);
  for (const [id, text] of nextText) {
    const previousText = state.textById.get(id) ?? "";
    if (text === previousText) continue;
    if (text.startsWith(previousText)) {
      state.revealed.set(id, state.revealed.get(id) ?? previousText.length);
      pending.add(id);
    } else {
      state.revealed.delete(id);
      pending.delete(id);
    }
  }
  for (const id of pending) if (!nextText.has(id)) pending.delete(id);
  for (const id of state.revealed.keys()) if (!pending.has(id)) state.revealed.delete(id);
  state.textById = nextText;
  state.queue = [...pending];
  if (!state.queue.length) state.pauseTicks = 0;
  return state;
}

/**
 * 切换会议/首次挂载时的基线登记：当前已有内容全部视为已揭示（历史内容不打字机），
 * 之后的增量才流式铺开。
 */
export function seedTranscriptReveal(
  segments: TranscriptSegment[],
  state: TranscriptRevealState,
  active: boolean
): TranscriptRevealState {
  state.revealed.clear();
  state.queue.length = 0;
  state.pauseTicks = 0;
  state.textById = active ? sourceText(segments) : new Map();
  return state;
}

function sourceText(segments: TranscriptSegment[]): Map<string, string> {
  const textById = new Map<string, string>();
  for (const segment of segments) {
    if (segment.status === "final") textById.set(segment.id, segment.text);
  }
  return textById;
}

/**
 * 出字一拍：停顿拍直接跳过；否则揭示队首段的一个增量（typewriter 节奏，
 * 按整个队列积压字数平滑提速，标点处断句并留下小停）。返回 null 表示本拍无字可出。
 */
export function revealTick(state: TranscriptRevealState): { id: string; emit: string } | null {
  if (state.pauseTicks > 0) {
    state.pauseTicks -= 1;
    return null;
  }
  let totalPending = 0;
  for (const queuedId of state.queue) {
    const queued = state.textById.get(queuedId);
    if (!queued) continue;
    const done = state.revealed.get(queuedId) ?? 0;
    if (queued.length > done) totalPending += queued.length - done;
  }
  while (state.queue.length) {
    const id = state.queue[0];
    const text = state.textById.get(id);
    const revealed = state.revealed.get(id) ?? 0;
    if (!text || revealed >= text.length) {
      state.queue.shift();
      continue;
    }
    const step = typewriterStep(text.slice(revealed), totalPending);
    if (!step) {
      state.queue.shift();
      continue;
    }
    const next = revealed + step.emit.length;
    if (next >= text.length) {
      state.revealed.delete(id);
      state.queue.shift();
    } else {
      state.revealed.set(id, next);
    }
    state.pauseTicks = step.pauseTicks;
    return { id, emit: step.emit };
  }
  return null;
}

/** 队列是否还有待揭示内容。 */
export function revealPending(state: TranscriptRevealState): boolean {
  return state.queue.length > 0;
}
