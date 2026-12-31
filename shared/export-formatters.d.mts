import type { ExportedPage } from "./meeting-pages.mjs";

/** 导出范围：all=纪要+转写，summary=只导出纪要，transcript=只导出逐字稿。 */
export type ExportScope = "all" | "summary" | "transcript";

export interface FormatOptions {
  scope?: ExportScope;
  includeTimestamps?: boolean;
  includeSpeakers?: boolean;
  /** 文末附上纪要引用过的画面。 */
  includePages?: boolean;
  pageHref?: (page: ExportedPage) => string;
}

export function formatTime(ms: number): string;
export function scopeLabel(scope?: string): string;
export function exportNameSuffix(scope?: string): string;
export function citedPages(meeting: object): ExportedPage[];
export function markdown(meeting: object, options?: FormatOptions): string;
export function subtitle(meeting: object, type: "srt" | "vtt", options?: { includeSpeakers?: boolean }): string;

export interface StructuredExport {
  chapters: { title: string; prose?: boolean; points: string[]; table?: { columns: string[]; rows: string[][] } }[];
  outline: { text: string; level: 0 | 1 }[];
  timelineRows: string[][];
  speakerShare: string;
  metricColumns: string[];
  metricRows: string[][];
  progressNotes: string[];
  decisions: string[];
  openQuestions: string[];
  keyPoints: string[];
  actionItems: string[];
}

export function exportBlocks(meeting: object): {
  key?: string;
  title: string;
  paragraphs?: string[];
  items?: string[];
  table?: { columns: string[]; rows: string[][] };
  outline?: StructuredExport["outline"];
}[];

export function structuredExport(meeting: object): StructuredExport;
export function printDocumentHtml(meeting: object, options?: FormatOptions): string;
