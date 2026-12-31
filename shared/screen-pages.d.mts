export interface PageBox { text: string; x: number; y: number; w: number; h: number }
export interface PageSpan { startMs: number; endMs: number }
export const SCREEN_GRID: Readonly<{ width: number; height: number }>;
export const SCREEN_SAMPLE_MS: number;
export const SCREEN_RECHECK_MS: number;
export const SCREEN_PAGE_LIMIT: number;
export function grayGrid(rgba: ArrayLike<number>): Uint8Array;
export function createPageDetector(options?: { recheckMs?: number }): {
  push(grid: Uint8Array, atMs: number): { reason: "settled" | "recheck"; sinceMs: number } | null;
};
export function matchScreenPage(
  pages: Array<{ id: string; boxes: PageBox[] }>,
  current: { id: string; boxes: PageBox[] } | null | undefined,
  boxes: PageBox[]
): { outcome: "empty" | "same" | "continued" | "back" | "new"; pageId?: string };
export function layoutPageText(boxes: PageBox[]): string;
export function extendPageSpans(spans: PageSpan[] | undefined, startMs: number, endMs: number): PageSpan[];
