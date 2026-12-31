import type { Meeting, OpenItemKind } from "../src/types";

export interface OpenItem {
  kind: OpenItemKind;
  text: string;
  /** 在对应列表里的位置。 */
  index: number;
  /** 行动项还缺什么。 */
  missing: ("owner" | "dueDate")[];
  evidence?: string | string[];
  /** 有人答应了，只是还不知道他叫什么：是哪位发言人。 */
  claimedBy?: string;
}

export function isUnspecified(value: string | undefined): boolean;
export function openItems(meeting: Pick<Meeting, "goals" | "summary">): OpenItem[];
