export interface MeetingSearchFields {
  title: string;
  meta: string;
  notes: string;
  summary: string;
  transcript: string;
  /** 收录的画面里的字。 */
  pages: string;
}

export interface MeetingSearchIndexRow extends Omit<MeetingSearchFields, "pages"> {
  searchText: string;
}

export function normalizeSearchText(value: unknown): string;
export function parseSearchTerms(query: string): string[];
export function extractSummarySearchText(summary: unknown): string;
export function extractMeetingSearchFields(meeting: unknown): MeetingSearchFields;
export function buildMeetingSearchIndexRow(meeting: unknown): MeetingSearchIndexRow;
export function scoreMeetingQuery(meeting: unknown, query: string): number;
export function matchesMeetingQuery(meeting: unknown, query: string): boolean;
export function filterAndRankMeetings<T extends { scheduledAt?: string }>(meetings: T[], query: string): T[];
export function findMeetingSearchSnippet(meeting: unknown, query: string, maxLength?: number): string | null;
export function pageSearchSnippet(page: { text: string; reading?: unknown }, terms: string[], maxLength?: number): string;
