/**
 * 边说边出字的规则（纯函数）：哪些字已经稳定、预览接在哪一段后面。
 * 预览只在界面上存在，不进会议转写，不保存、不搜索、不发给模型。
 */
import { groupTranscriptSegments } from "./transcript";
import type { AudioTrackKind, TranscriptSegment } from "../types";

/** 一个还没定稿的转写块当前认出的文字。 */
export interface LivePreviewEntry {
  /** `${track}:${startMs}`，与转写块一一对应。 */
  key: string;
  track: AudioTrackKind;
  /** 这一块里第一次和最近一次听到人声的时间（会议时间轴）。 */
  speechStartMs: number;
  speechEndMs: number;
  /** 连续两次识别结果一致的开头。 */
  stable: string;
  /** 还可能变的尾巴。 */
  tentative: string;
}

const WORD = /[a-z\d]/i;
/** 与定稿分段的停顿上限一致。 */
const SAME_PARAGRAPH_GAP_MS = 1_500;
const OPENING_LENGTH = 12;

/**
 * 两次识别结果共同的开头。英文单词和数字认到一半不算（pro → project），退回到词的开头。
 */
export function agreedPrefix(previous: string, next: string): string {
  let length = 0;
  while (length < previous.length && length < next.length && previous[length] === next[length]) length += 1;
  const cutsWord = (text: string) => length > 0 && length < text.length && WORD.test(text[length - 1]) && WORD.test(text[length]);
  if (cutsWord(previous) || cutsWord(next)) while (length > 0 && WORD.test(next[length - 1])) length -= 1;
  return next.slice(0, length);
}

export function entryText(entry: LivePreviewEntry) {
  return entry.stable + entry.tentative;
}

/** 英文或数字接在一起时补一个空格，与定稿段落的拼接规则一致。 */
export function previewJoiner(before: string, after: string) {
  return WORD.test(before.at(-1) ?? "") && WORD.test(after[0] ?? "") ? " " : "";
}

/** 紧跟着上一段说的：同一条音轨，停顿不到 1.5 秒。另起一段时也不重复名字，与定稿段落的规则一致。 */
export function followsSegment(last: TranscriptSegment, entry: LivePreviewEntry) {
  return last.status === "final" && last.track === entry.track && entry.speechStartMs - last.endMs < SAME_PARAGRAPH_GAP_MS;
}

/**
 * 预览是否接在这一段后面显示。直接用定稿的分段规则判断，定稿到达时文字留在原地。
 * 只看开头几个字和开口的时间：说得再长也不改主意，不会说到一半从段尾跳到新的一段。
 */
export function continuesSegment(last: TranscriptSegment | undefined, entry: LivePreviewEntry) {
  if (!last || !followsSegment(last, entry)) return false;
  const startMs = Math.max(entry.speechStartMs, last.endMs);
  const opening: TranscriptSegment = {
    ...last,
    id: entry.key,
    startMs,
    endMs: startMs + 1_000,
    text: entryText(entry).slice(0, OPENING_LENGTH),
    track: entry.track
  };
  return groupTranscriptSegments([last, opening]).length === 1;
}

/** 预览的排布：接在最后一段后面的几块，和另起的段落。同一条音轨停顿不到 1.5 秒的块合成一段。 */
export function arrangePreview(entries: LivePreviewEntry[], last: TranscriptSegment | undefined) {
  const visible = entries.filter((entry) => entryText(entry).trim())
    .sort((left, right) => left.speechStartMs - right.speechStartMs);
  const inline: LivePreviewEntry[] = [];
  const paragraphs: LivePreviewEntry[][] = [];
  for (const entry of visible) {
    const previous = (paragraphs.at(-1) ?? inline).at(-1);
    if (!paragraphs.length && !inline.length && continuesSegment(last, entry)) inline.push(entry);
    else if (previous && previous.track === entry.track && entry.speechStartMs - previous.speechEndMs < SAME_PARAGRAPH_GAP_MS) {
      (paragraphs.at(-1) ?? inline).push(entry);
    } else paragraphs.push([entry]);
  }
  return { inline, paragraphs };
}
