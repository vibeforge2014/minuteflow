/** 画面放在转写的哪两段之间。 */
import type { MeetingPage, TranscriptSegment } from "../types";

/** 键是「放在哪一段之前」的段落 id；空串表示排在最后。 */
export type PageSlots = Map<string, MeetingPage[]>;

/**
 * 一页画面排在它出现之后才说到一半的那段话之前：先看到画面，再读对着画面说的话。
 * @param segments 正在显示的段落，按时间先后
 * @param truncated 更早的段落没有显示时，属于那部分的画面也不显示
 */
export function placePages(pages: readonly MeetingPage[], segments: readonly TranscriptSegment[], truncated = false): PageSlots {
  const slots: PageSlots = new Map();
  let cursor = 0;
  for (const page of pages) {
    if (truncated && segments.length && page.startMs < segments[0].startMs) continue;
    while (cursor < segments.length && (segments[cursor].startMs + segments[cursor].endMs) / 2 <= page.startMs) cursor += 1;
    const key = segments[cursor]?.id ?? "";
    slots.set(key, [...(slots.get(key) ?? []), page]);
  }
  return slots;
}
