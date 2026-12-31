import type { AgendaEntry, AgendaStatus } from "../src/types";

interface AgendaFields {
  agenda?: AgendaEntry[];
}

export const AGENDA_LABELS: Record<AgendaStatus, string>;
export function splitAgenda(text: string): string[];
export function agendaProgress(goals: string[], agenda: AgendaEntry[] | undefined): AgendaEntry[];
export function renameAgendaItem(agenda: AgendaEntry[] | undefined, before: string, after: string): AgendaEntry[] | undefined;
export function setAgendaStatus(agenda: AgendaEntry[] | undefined, text: string, status: AgendaStatus): AgendaEntry[];
export function toggleAgendaItem(agenda: AgendaEntry[] | undefined, text: string): AgendaEntry[];
export function mergeAgenda(current: AgendaFields | undefined, incoming: AgendaFields | undefined): AgendaFields;
export function agendaLines(goals: string[], agenda: AgendaEntry[] | undefined): string[];
