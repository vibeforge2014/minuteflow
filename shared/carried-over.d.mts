import type { CarriedOverItem, CarriedOverSource, CarriedOverStatus, MeetingSummary } from "../src/types";

interface CarriedOverFields {
  carriedOver?: CarriedOverItem[];
  carriedOverFrom?: CarriedOverSource;
}

export type OpenItem = Pick<CarriedOverItem, "id" | "kind" | "text" | "owner" | "dueDate">;

export function openItemsOf(meeting: { summary?: Partial<MeetingSummary> } | undefined | null): OpenItem[];
export const CARRIED_OVER_LABELS: Record<CarriedOverStatus, string>;
export function carriedOverLabel(item: Pick<CarriedOverItem, "status" | "resolved"> | undefined): string;
export function carriedOverLines(summary: CarriedOverFields | undefined): string[];
export function mergeCarriedOver(current: CarriedOverFields | undefined, incoming: CarriedOverFields | undefined): CarriedOverFields;
