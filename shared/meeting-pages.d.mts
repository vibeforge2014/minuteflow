import type { MeetingPage, PageReading, PageKind } from "../src/types";
import type { PageBox } from "./screen-pages.mjs";

export interface PageLine {
  label: string;
  id: string;
  segmentId: string;
  pageId: string;
  startMs: number;
  untilMs: number;
  time: string;
  speaker: string;
  raw: string;
  rawText: string;
  text: string;
}
export interface PageRect { x: number; y: number; w: number; h: number }

export const PAGE_KINDS: Readonly<Record<PageKind, string>>;
export const PAGE_RULES: string;
export function pageEvidenceId(pageId: string): string;
export function pageIdFromEvidence(value: unknown): string | null;
export function formatPageTime(ms: number): string;
export function comparePages(left: MeetingPage, right: MeetingPage): number;
export function numberPages(pages: readonly MeetingPage[] | undefined): Array<{ label: string; page: MeetingPage }>;
export interface ExportedPage extends Pick<MeetingPage, "id" | "source" | "startMs" | "spans" | "width" | "height" | "text" | "reading"> {
  label: string;
  title: string;
  file: string;
}
export function pageTitle(page: Pick<MeetingPage, "text" | "reading" | "source">): string;
export function citedPageIds(summary: unknown): Set<string>;
export function exportPages(pages: readonly MeetingPage[] | undefined): ExportedPage[];
export function pageAtTime(pages: readonly MeetingPage[] | undefined, ms: number): MeetingPage | null;
export function normalizePageReading(raw: unknown, pageText: string): PageReading;
export function pageFullText(page: Pick<MeetingPage, "text" | "reading">): string;
export function verifiedPageText(page: Pick<MeetingPage, "text" | "reading">): string;
export function suggestsImageReading(page: MeetingPage): boolean;
export function buildPageLines(pages: readonly MeetingPage[] | undefined, options?: { maxChars?: number; prefix?: string }): PageLine[];
export function mergeEvidenceLines<Line extends object>(lines: Line[], pageLines: PageLine[]): Array<Line | PageLine>;
export function pageEvidenceTexts(pages: readonly MeetingPage[] | undefined): Array<{ id: string; text: string }>;
type PageEvidenceHolder = { pageEvidence?: Array<{ text: string; pageId: string }> } | undefined;
export function pageEvidenceFor(summary: PageEvidenceHolder, item: string): string | undefined;
export function mergePageEvidence(current: PageEvidenceHolder, incoming: PageEvidenceHolder, merged: object): Array<{ text: string; pageId: string }> | undefined;
export function holdBackUnverified<Summary extends object>(summary: Summary, transcript: ReadonlyArray<{ text?: string }>, pages: readonly MeetingPage[] | undefined): Summary;
export function screenTerms(pages: ReadonlyArray<{ boxes: PageBox[] }> | undefined, limit?: number): string[];
export function locateOnPage(boxes: readonly PageBox[], statement: string): PageRect[];
