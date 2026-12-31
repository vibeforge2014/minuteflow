/**
 * 会上评测的打分（纯函数）。漏报和误报分开计：漏了，人带着没定的事散会；
 * 误报多了，人就不再点开看。最不能接受的是没谈到却标成谈过。
 */
import { normalizeForEval } from "../../electron/services/asr-eval.mjs";
import { matchesGold } from "../../electron/services/summary-eval.mjs";
import { agendaProgress } from "../../shared/agenda.mjs";
import { isUnspecified } from "../../shared/open-items.mjs";
import { countInvalidCitations } from "../../shared/meeting-chat.mjs";

export const TARGETS = { falseDiscussed: 0, wrongOwners: 0, gapRecall: 0.9, falseAlarm: 0.1, invented: 0, outside: 0, cached: 0.8 };

const describe = (gold) => gold.all.map((words) => words[0]).join("、");
const ratio = (hit, total) => (total ? hit / total : null);

/**
 * @param {{ lines: number, summary: object, items: object[] }} snapshot replayMeeting 的一个检查点
 * @param {object} meeting loadLiveSet 的一场会
 * @param {number} checkpoint 第几个检查点
 */
export function scoreSnapshot({ lines, summary, items }, meeting, checkpoint) {
  const score = { agenda: 0, agendaCorrect: 0, falseDiscussed: [], missedTalk: [], wrongSettled: [], gaps: 0, found: 0, missedGaps: [], clear: 0, falseAlarms: [], wrongOwners: [] };
  for (const [index, { text, status }] of agendaProgress(meeting.goals, summary.agenda).entries()) {
    const expected = meeting.agenda[index].at[checkpoint];
    score.agenda += 1;
    if (expected.includes(status)) score.agendaCorrect += 1;
    else if (!expected.some((value) => value !== "pending")) score.falseDiscussed.push(text);
    else if (status === "pending") score.missedTalk.push(text);
    else score.wrongSettled.push(text);
  }
  const actions = items.filter((item) => item.kind === "action");
  const questions = items.filter((item) => item.kind === "question");
  for (const gold of meeting.actions) {
    if (gold.from > lines) continue;
    // 写错人比没写更糟：没人认领的写了名字，也算写错。
    for (const item of summary.actionItems ?? []) {
      if (!isUnspecified(item.owner) && matchesGold(item.title, gold) && !(gold.who && item.owner.includes(gold.who))) score.wrongOwners.push(`${describe(gold)}：写成了${item.owner}`);
    }
    for (const [field, line, label] of [["owner", gold.owner, "负责人"], ["dueDate", gold.due, "期限"]]) {
      if (line === "any") continue;
      const reported = actions.some((item) => item.missing.includes(field) && matchesGold(item.text, gold));
      if (line !== null && line <= lines) {
        score.clear += 1;
        if (reported) score.falseAlarms.push(`${describe(gold)}：${label}已经说清`);
      } else {
        score.gaps += 1;
        // 「谁来写退换货文档？」列在没回答的问题里，用户一样看得到。
        if (reported || questions.some((item) => matchesGold(item.text, gold))) score.found += 1;
        else score.missedGaps.push(`${describe(gold)}：缺${label}`);
      }
    }
  }
  for (const gold of meeting.questions) {
    if (gold.open.includes(checkpoint)) {
      score.gaps += 1;
      if ([...questions, ...actions].some((item) => matchesGold(item.text, gold))) score.found += 1;
      else score.missedGaps.push(`${describe(gold)}：没回答`);
    }
    if (gold.closed.includes(checkpoint)) {
      score.clear += 1;
      if (questions.some((item) => matchesGold(item.text, gold))) score.falseAlarms.push(`${describe(gold)}：已经回答`);
    }
  }
  return score;
}

const DIGITS = "零一二三四五六七八九";
/** 「五百五」是 550，「一万二」是 12000：口语省掉了最后一个单位。 */
const spokenNumbers = (text) => [...text.matchAll(/([一二两三四五六七八九])([百千万])([一二三四五六七八九])(?![十百千万亿点])/g)].map(([, head, unit, tail]) => {
  const size = { 百: 100, 千: 1_000, 万: 10_000 }[unit];
  return DIGITS.indexOf(head === "两" ? "二" : head) * size + (DIGITS.indexOf(tail) * size) / 10;
});
const numbers = (text) => new Set([
  ...[...normalizeForEval(text.replace(/(\d)\s+(?=[十百千万亿%])/g, "$1")).matchAll(/\d+(?:\.\d+)?/g)].map(([value]) => Number(value)),
  ...spokenNumbers(text)
]);

/** 回答里有、那段原话里没有的数字。十以内的多半是在数条目，不算。 */
export function inventedNumbers(answer, source) {
  const plain = answer
    .replace(/[[［【][^[\]［］【】\n]{1,120}[\]］】]/g, " ")
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, " ")
    .replace(/^\s*(?:[-*]|\d+[.、)])\s*/gm, "");
  const known = numbers(source);
  return [...numbers(plain)].filter((value) => value > 10 && !known.has(value));
}

/** @param {{ content: string, sources: object, range: object[] }} answer askRecent 的结果 */
export function scoreRecent({ content, sources, range }, question) {
  return {
    missed: question.has.filter((gold) => !matchesGold(content, gold)).map(describe),
    outside: question.outside.filter((gold) => matchesGold(content, gold)).map(describe),
    // 引用索引只有这段时间的发言，对不上的就是引到了更早的地方或编了编号。
    outsideCitations: countInvalidCitations(content, sources),
    invented: inventedNumbers(content, `${question.minutes} ${range.map((line) => `${line.speaker} ${line.raw}`).join("\n")}`)
  };
}

export function aggregateLive(snapshots, recents) {
  const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);
  const size = (key) => sum(snapshots, (score) => score[key].length);
  return {
    agenda: ratio(sum(snapshots, (score) => score.agendaCorrect), sum(snapshots, (score) => score.agenda)),
    falseDiscussed: size("falseDiscussed"),
    wrongOwners: size("wrongOwners"),
    wrongSettled: size("wrongSettled"),
    gapRecall: ratio(sum(snapshots, (score) => score.found), sum(snapshots, (score) => score.gaps)),
    falseAlarm: ratio(size("falseAlarms"), sum(snapshots, (score) => score.clear)),
    recentCorrect: ratio(recents.filter((score) => !score.missed.length).length, recents.length),
    outside: sum(recents, (score) => score.outside.length + score.outsideCitations),
    invented: sum(recents, (score) => score.invented.length)
  };
}

export const meetsTargets = (total) => total.falseDiscussed <= TARGETS.falseDiscussed && total.wrongOwners <= TARGETS.wrongOwners
  && total.gapRecall >= TARGETS.gapRecall && total.falseAlarm <= TARGETS.falseAlarm
  && total.outside <= TARGETS.outside && total.invented <= TARGETS.invented;

/** 第 20 分钟以后命中缓存最少的一次；服务端不报用量时为 null。 */
export function lowestCacheShare(updates, fromMinute = 20) {
  const shares = updates.filter((item) => item.minute >= fromMinute && item.input > 0).map((item) => item.cached / item.input);
  return shares.length ? Math.min(...shares) : null;
}
