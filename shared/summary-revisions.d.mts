import type { Meeting, MeetingSummary, SummaryChange } from "../src/types";

export const SUMMARY_REVISION_LIMIT: number;
export const SUMMARY_CHANGE_LABELS: Readonly<Record<SummaryChange, string>>;
export function summaryHasContent(summary?: Partial<MeetingSummary> | null): boolean;
export function summaryFingerprint(summary?: Partial<MeetingSummary>): string;
export function revisionToKeep(
  previous: Pick<Meeting, "summary"> | null | undefined,
  next: Pick<Meeting, "summary">
): { summary: MeetingSummary; reason: SummaryChange } | null;
export function describeRevision(summary?: Partial<MeetingSummary>): string;
