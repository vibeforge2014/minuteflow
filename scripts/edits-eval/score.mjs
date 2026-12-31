/** 按一句话修改纪要的打分（纯函数）：没点名的有没有被动、要求做到了没有。 */
import { matchesGold } from "../../electron/services/summary-eval.mjs";
import { applySummaryEdits, isSafeEdit, numberSummaryItems } from "../../shared/summary-edits.mjs";

export const TARGETS = { untouched: 1, completed: 0.9 };

const textOf = (item) => [item.headline, item.text, item.owner, item.dueDate].filter(Boolean).join(" ");
const keyOf = (item) => JSON.stringify([item.field, item.section ?? "", item.text, item.headline ?? "", item.owner ?? "", item.dueDate ?? ""]);

/**
 * @param {object} summary 修改前的纪要
 * @param {{ edits: object[] }} result editSummaryWithLLM 的结果
 * @param {object} wanted 一条要求，见 eval/edits/cases.json
 */
export function scoreEdit(summary, result, wanted) {
  // 与「接受 N 处」一致：有未核对内容的改动不会自动进纪要。
  const accepted = result.edits.filter(isSafeEdit);
  const { summary: next } = applySummaryEdits(summary, accepted, () => "new");
  const before = numberSummaryItems(summary);
  const after = numberSummaryItems(next);
  const kept = new Set(after.map(keyOf));
  const mustStay = before.filter((item) => !wanted.touch.includes(item.ref));
  const changed = mustStay.filter((item) => !kept.has(keyOf(item))).map((item) => item.ref);
  const extra = result.edits.filter((edit) => edit.action === "add" && !wanted.add.includes(edit.field)).map((edit) => `新增 ${edit.field}`);

  const inField = (field) => after.filter((item) => item.field === field);
  const under = (ref) => (/^T\d+$/.test(ref) ? after.filter((item) => item.ref.startsWith(`${ref}.`)) : inField(ref));
  const chars = (items) => items.reduce((sum, item) => sum + item.text.length, 0);
  const at = (items, ref) => items.find((item) => item.ref === ref);
  const problems = [];
  const check = (ok, message) => { if (!ok) problems.push(message); };
  const describe = (gold) => gold.all.map((words) => words[0]).join("、");

  if (wanted.expectNone) check(!accepted.length, "做不到的要求却改了纪要");
  for (const gold of wanted.has ?? []) check(inField(gold.field).some((item) => matchesGold(textOf(item), gold)), `缺少：${describe(gold)}`);
  for (const gold of wanted.gone ?? []) check(!inField(gold.field).some((item) => matchesGold(textOf(item), gold)), `还在：${describe(gold)}`);
  for (const [ref, count] of Object.entries(wanted.count ?? {})) check(under(ref).length === count, `${ref} 应剩 ${count} 条，实际 ${under(ref).length} 条`);
  for (const [ref, limit] of Object.entries(wanted.maxChars ?? {})) check((at(after, ref)?.text.length ?? Infinity) <= limit, `${ref} 超过 ${limit} 字`);
  for (const ref of wanted.shorter ?? []) check((at(after, ref)?.text.length ?? Infinity) < at(before, ref).text.length, `${ref} 没有变短`);
  if (wanted.longer) check(chars(under(wanted.longer)) > chars(before.filter((item) => item.ref.startsWith(`${wanted.longer}.`))), `${wanted.longer} 没有写得更详细`);

  return {
    stay: mustStay.length,
    changed,
    extra,
    completed: !problems.length,
    problems,
    unverified: result.edits.flatMap((edit) => edit.unverified ?? [])
  };
}

export function aggregateEdits(scores) {
  const stay = scores.reduce((sum, score) => sum + score.stay, 0);
  const changed = scores.reduce((sum, score) => sum + score.changed.length, 0);
  return {
    instructions: scores.length,
    untouched: stay ? (stay - changed) / stay : null,
    changed,
    extra: scores.reduce((sum, score) => sum + score.extra.length, 0),
    completed: scores.length ? scores.filter((score) => score.completed).length / scores.length : null
  };
}
