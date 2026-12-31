import type { ActionItem, OpenItemDismissal, OpenItemKind } from "../src/types";

export function textSimilarity(before: string, after: string, names?: readonly string[]): number;
export function placeLocked(current: readonly string[], incoming: readonly string[], isLocked: (index: number) => boolean): { items: string[]; locked: number[] };
export function placeLockedActions(current: ActionItem[], incoming: ActionItem[], isLocked: (item: ActionItem) => boolean): ActionItem[];
export function isHandled(handled: OpenItemDismissal[] | undefined, kind: OpenItemKind, text: string): boolean;
export function dropAnswered(questions: string[], handled: OpenItemDismissal[] | undefined): string[];
