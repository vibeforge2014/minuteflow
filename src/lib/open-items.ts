/**
 * 「还差几项」里当场补上的内容（纯函数）；有哪些没定由 shared/open-items.mjs 判断。
 *
 * 补上的一律按用户手写处理：行动项锁定，答案记成一条锁定的决策，之后的滚动更新和终稿都以它为准。
 */
import type { Meeting, MeetingSummary, OpenItemDismissal } from "../types";
import { setAgendaStatus } from "../../shared/agenda.mjs";
import type { OpenItem } from "../../shared/open-items.mjs";
import { isUnsureSpeaker, pickSpeaker, renameSpeakerInMeeting, UNSURE_SPEAKER } from "../../shared/speakers.mjs";
import { lockSummaryField, removeSummaryListItem } from "./summary";

const remember = (summary: MeetingSummary, entry: OpenItemDismissal): MeetingSummary => ({
  ...summary,
  dismissed: [...(summary.dismissed ?? []).filter((item) => item.kind !== entry.kind || item.text !== entry.text), entry]
});

/** 标为不需要：只从「还差几项」里拿掉，纪要正文不动。 */
export const dismissOpenItem = (summary: MeetingSummary, item: OpenItem) => remember(summary, { kind: item.kind, text: item.text });

/** 打勾或取消打勾；这一条从此以用户标的为准。 */
export function toggleActionItem(summary: MeetingSummary, id: string): MeetingSummary {
  return lockSummaryField({
    ...summary,
    actionItems: summary.actionItems.map((item) => (item.id === id ? { ...item, done: !item.done, status: item.done ? "todo" as const : "done" as const } : item))
  }, `action:${id}`);
}

/** 补上负责人或期限；这一条从此以用户写的为准。 */
export function fillActionItem(summary: MeetingSummary, item: OpenItem, field: "owner" | "dueDate", value: string): MeetingSummary {
  const action = summary.actionItems[item.index];
  if (!value.trim() || action?.title !== item.text) return summary;
  return lockSummaryField({
    ...summary,
    actionItems: summary.actionItems.map((other) => (other === action
      ? { ...other, [field]: value.trim(), ...(field === "owner" ? { ownerSpeakerId: undefined } : {}) } : other))
  }, `action:${action.id}`);
}

/** 有人答应了、但还不知道他叫什么：写上名字，这件事就归他。没听出是谁的，只认定答应的那一段。 */
export function nameClaimant(meeting: Meeting, item: OpenItem, value: string): Meeting {
  const name = value.trim();
  const id = item.claimedBy;
  if (!name || !id || meeting.summary.actionItems[item.index]?.title !== item.text) return meeting;
  if (id !== UNSURE_SPEAKER.speakerId) return renameSpeakerInMeeting(meeting, id, name);
  const said = meeting.transcript.find((segment) => segment.speakerId === id && item.evidence?.includes(segment.id));
  const known = meeting.transcript.find((segment) => segment.speakerName === name && !isUnsureSpeaker(segment));
  return said ? pickSpeaker(meeting, said.id, { speakerId: known?.speakerId ?? `person-${crypto.randomUUID()}`, speakerName: name }) : meeting;
}

/** 给没谈到的议程或没回答的问题写下结论：记成一条锁定的决策。 */
export function concludeOpenItem(summary: MeetingSummary, item: OpenItem, conclusion: string): MeetingSummary {
  if (!conclusion.trim() || item.kind === "action") return summary;
  const decided = lockSummaryField({
    ...summary,
    decisions: [...summary.decisions, `${item.text.trim().replace(/[？?。：:]+$/, "")}：${conclusion.trim()}`]
  }, `decisions:${summary.decisions.length}`);
  if (item.kind === "agenda") return { ...decided, agenda: setAgendaStatus(decided.agenda, item.text, "settled") };
  const at = decided.openQuestions.indexOf(item.text);
  return remember(at < 0 ? decided : { ...removeSummaryListItem(decided, "openQuestions", at), stale: summary.stale },
    { kind: "question", text: item.text, answered: true });
}
