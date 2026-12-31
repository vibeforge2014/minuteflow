import type { MeetingSummary, TranscriptSegment } from "../src/types";

export interface ChatLine {
  /** 画面行才有。 */
  pageId?: string;
  label: string;
  segmentId: string;
  startMs: number;
  endMs?: number;
  /** 画面最后一次展示到什么时候。 */
  untilMs?: number;
  time: string;
  speaker: string;
  raw: string;
  text: string;
}

/** 一条引用的来源：点击回到原文、悬停看原话都靠它。 */
export interface ChatSource {
  label: string;
  /** 只引用了整场会议的纪要时为空。 */
  segmentId?: string;
  ms?: number;
  time?: string;
  speaker?: string;
  text?: string;
  /** 来源是会上展示的画面时才有。 */
  pageId?: string;
  /** 跨会议问答才有。 */
  meetingId?: string;
  meetingTitle?: string;
  meetingDate?: string;
}

/** 最近 minutes 分钟，截止到录音时间轴上的 toMs。 */
export interface ChatRecentRange {
  minutes: number;
  toMs: number;
}

export type ChatSourceIndex = Record<string, ChatSource>;
export type ChatCitationPart = { type: "text"; text: string } | { type: "cite"; source: ChatSource };

export function formatChatTime(ms: number): string;
export function buildChatLines(transcript: readonly TranscriptSegment[], prefix?: string): ChatLine[];
export function questionTerms(question: string): string[];
export function scoreTexts(texts: string[], terms: string[]): number[];
export function selectChatTranscript(
  lines: ChatLine[],
  options: { question?: string; previousQuestion?: string; newestFirst?: boolean; maxChars: number }
): { text: string; included: number; total: number; partial: boolean };
export const RECENT_MINUTES: number[];
export function recentQuestionTitle(minutes: number): string;
export function askedRecentMinutes(question: string): number | null;
export function recentLines(lines: ChatLine[], range: ChatRecentRange): ChatLine[];
export function buildRecentQuestion(lines: ChatLine[], range: ChatRecentRange): string;
export function summaryToChatText(summary: MeetingSummary | undefined, lines?: ChatLine[], maxChars?: number): string;
export function buildChatSources(
  lines: ChatLine[],
  meeting?: { meetingId: string; meetingTitle: string; meetingDate: string }
): ChatSourceIndex;
export function splitChatCitations(text: string, sources: ChatSourceIndex): ChatCitationPart[];
export function citedSources(text: string, sources: ChatSourceIndex): ChatSource[];
export function spellOutCitations(text: string, sources: ChatSourceIndex): string;
export function libraryConsentKey(profile: { id?: string; transport?: string; baseUrl?: string } | undefined): string | null;
export function countInvalidCitations(text: string, sources: ChatSourceIndex): number;
