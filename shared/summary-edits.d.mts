import type { MeetingSummary, SummaryEdit, SummaryEditField } from "../src/types";

export interface SummaryItem {
  ref: string;
  field: SummaryEditField;
  index: number;
  text: string;
  headline?: string;
  owner?: string;
  dueDate?: string;
  id?: string;
  section?: string;
  locked: boolean;
}

export interface EvidenceSource {
  id: string;
  label: string;
  startMs?: number;
  rawText?: string;
  raw?: string;
  speaker?: string;
  speakerName?: string;
}

export const EDIT_FIELD_LABELS: Record<SummaryEditField, string>;
export function numberSummaryItems(summary?: Partial<MeetingSummary>): SummaryItem[];
export function describeSummaryItems(items: SummaryItem[]): string;
export function instructionNames(instruction: string, item: Pick<SummaryItem, "field" | "index" | "text" | "headline">): boolean;
export function normalizeSummaryEdits(
  summary: Partial<MeetingSummary>,
  payload: unknown,
  context?: { instruction?: string; sources?: EvidenceSource[] }
): { edits: SummaryEdit[]; note: string; keptLocked: number };
export function isSafeEdit(edit: SummaryEdit): boolean;
export function applySummaryEdits(
  summary: MeetingSummary,
  edits: SummaryEdit[],
  createId?: () => string
): { summary: MeetingSummary; applied: string[]; missed: string[] };
