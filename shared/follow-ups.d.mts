import type { ActionItem, Meeting } from "../src/types";

export interface TodoEntry { meeting: Meeting; actions: ActionItem[]; questions: string[] }

export function isOpenAction(item: Pick<ActionItem, "done" | "status">): boolean;
export function ownersOf(item: Pick<ActionItem, "owner">): string[];
export function todosOf(meetings: Meeting[], name?: string | null, keep?: Set<string>): TodoEntry[];
export function peopleWithTodos(meetings: Meeting[]): { name: string; count: number }[];
export function messageForPerson(entries: TodoEntry[], name: string, options?: { quotes?: boolean }): string;
export function messageForGroup(meeting: Meeting, options?: { quotes?: boolean }): string;
export function messageSubject(entries: TodoEntry[]): string;
