import type { MeetingSummary } from "../src/types";
export function orderedMinutes<T>(summary: MeetingSummary, blocks: Iterable<[string, T]>): T[];
export function showMinutesStructure(summary: MeetingSummary): boolean;
export function excludingSections(summary: MeetingSummary, removed: ReadonlySet<number>): Pick<MeetingSummary, "readingOrder">;
