/**
 * 谁有哪些没做完的事，以及发给他的话（纯函数，不用模型，内容不离开设备）。
 *
 * 只写纪要里有的：没人认领、没有期限的写成「想跟你确认」，不写成已经答应。
 * 「全部」的范围与 iOS 的行动项总览一致：没删除的会议里、没做完的行动项，按会议分组，保持原来的顺序。
 */
import { isUnspecified } from "./open-items.mjs";
import { questionEvidenceFor } from "./minutes-structure.mjs";
import { isNamedSpeaker } from "./speakers.mjs";

export const isOpenAction = (item) => !item.done && item.status !== "done";

/** 「王敏、陈涛」是两个人；没人认领、或只写着「发言人2」这类代称的返回空。 */
export const ownersOf = (item) => (isUnspecified(item.owner) ? [] : [...new Set(item.owner.split(/[、，,/&]+/).map((name) => name.trim()).filter((name) => name === "我" || isNamedSpeaker(name)))]);

const byId = (meeting) => new Map((meeting.transcript ?? []).map((segment) => [segment.id, segment]));

/** 问他、还没回答的：问题里点了他的名，或者提问那句话里点了。他自己问的不算。 */
function questionsFor(meeting, name) {
  const segments = byId(meeting);
  return (meeting.summary?.openQuestions ?? []).filter((text) => {
    const asked = segments.get(questionEvidenceFor(meeting.summary, text));
    return asked?.speakerName !== name && (text.includes(name) || asked?.text.includes(name));
  });
}

/**
 * 一个人在每场会里的事；name 为 null 时是全部，为空字符串时是没人认领的。
 * keep 里的条目做完了也留着（刚打过勾的，方便撤回）。
 * @param {object[]} meetings
 * @param {string | null} [name]
 * @param {Set<string>} [keep]
 * @returns {{ meeting: object, actions: object[], questions: string[] }[]}
 */
export function todosOf(meetings, name = null, keep = undefined) {
  return meetings.flatMap((meeting) => {
    const actions = (meeting.summary?.actionItems ?? []).filter((item) => (isOpenAction(item) || keep?.has(item.id))
      && (name === null || (name ? ownersOf(item).includes(name) : !ownersOf(item).length)));
    const questions = name ? questionsFor(meeting, name) : [];
    return actions.length || questions.length ? [{ meeting, actions, questions }] : [];
  });
}

/** 有事没做完的人，「我」在最前，其余按事情多少排。 */
export function peopleWithTodos(meetings) {
  const counts = new Map();
  for (const { actions } of todosOf(meetings)) {
    for (const item of actions) for (const name of ownersOf(item)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((left, right) => Number(right.name === "我") - Number(left.name === "我") || right.count - left.count);
}

const QUOTE_CHARS = 60;
const dateOf = (meeting) => {
  const date = new Date(meeting.scheduledAt);
  return Number.isNaN(date.getTime()) ? "" : `（${date.getMonth() + 1}月${date.getDate()}日）`;
};
const titleOf = (meeting) => `「${meeting.title?.trim() || "未命名会议"}」${dateOf(meeting)}`;
const trimEnd = (text) => text.trim().replace(/[。．.；;，,、]+$/, "");
const asQuestion = (text) => `${text.trim().replace(/[。．.？?；;，,]+$/, "")}？`;
const describe = (item) => `${trimEnd(item.title)}${isUnspecified(item.dueDate) ? "" : `，${item.dueDate.trim()}`}`;

/** 引用他自己说的那句；没有就引用派给他的那句，并写明是谁说的。 */
function quoteOf(meeting, item, name) {
  const segments = byId(meeting);
  const said = (item.evidenceSegmentIds ?? []).map((id) => segments.get(id)).filter((segment) => segment?.text?.trim());
  const segment = said.find((candidate) => candidate.speakerName === name) ?? said[0];
  if (!segment) return "";
  const text = segment.text.trim();
  const speaker = segment.speakerName !== name && isNamedSpeaker(segment.speakerName) ? `（${segment.speakerName}）` : "";
  return `会上原话${speaker}：「${text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS)}……` : text}」`;
}

/** 发给一个人的话。entries 是 todosOf(会议, 他的名字)。 */
export function messageForPerson(entries, name, { quotes = true } = {}) {
  const several = entries.length > 1;
  const parts = entries.map(({ meeting, actions, questions }) => {
    const lines = [];
    if (actions.length) {
      lines.push(`${titleOf(meeting)}上，由你跟进的事：`);
      actions.forEach((item, index) => {
        const others = ownersOf(item).filter((owner) => owner !== name);
        lines.push(`${actions.length > 1 ? `${index + 1}. ` : "- "}${describe(item)}${others.length ? `（和${others.join("、")}一起）` : ""}`);
        const quote = quotes && quoteOf(meeting, item, name);
        if (quote) lines.push(`   ${quote}`);
      });
    }
    const unsettled = [
      ...actions.filter((item) => isUnspecified(item.dueDate)).map((item) => `「${trimEnd(item.title)}」什么时候能完成？`),
      ...questions.map(asQuestion)
    ];
    if (unsettled.length) {
      lines.push(...(actions.length ? ["", "想跟你确认："] : [`${titleOf(meeting)}上还没定，想跟你确认：`]), ...unsettled.map((text) => `- ${text}`));
    }
    return lines.join("\n");
  });
  return `${name}，你好：\n\n${parts.join(several ? "\n\n\n" : "\n\n")}\n`;
}

/** 发到群里的话：按人列出定下来的事，没定的单独列。 */
export function messageForGroup(meeting, { quotes = false } = {}) {
  const [entry] = todosOf([meeting]);
  const groups = new Map();
  const unsettled = [];
  for (const item of entry?.actions ?? []) {
    const owners = ownersOf(item);
    const missing = [...(owners.length ? [] : ["谁来做"]), ...(isUnspecified(item.dueDate) ? ["什么时候完成"] : [])];
    if (missing.length) unsettled.push(`${trimEnd(item.title)}：${missing.join("、")}？`);
    if (!owners.length) continue;
    const key = owners.join("、");
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  unsettled.push(...(meeting.summary?.openQuestions ?? []).map(asQuestion));
  const lines = [...groups].flatMap(([owners, items]) => [
    "", owners,
    ...items.flatMap((item) => {
      const quote = quotes && quoteOf(meeting, item, owners);
      return [`- ${describe(item)}`, ...(quote ? [`  ${quote}`] : [])];
    })
  ]);
  return [
    `${titleOf(meeting)}会后要做的事：`,
    ...lines,
    ...(unsettled.length ? ["", "还没定的：", ...unsettled.map((text) => `- ${text}`)] : []),
    ""
  ].join("\n");
}

export const messageSubject = (entries) => (entries.length === 1 ? `「${entries[0].meeting.title?.trim() || "未命名会议"}」会后跟进` : "会后跟进");
