/**
 * 纪要评测的打分器（纯函数，无 Electron 依赖）。
 *
 * 转写有 npm run eval:asr，纪要此前没有任何度量：改提示词、改分章阈值、换模型之后
 * 是变好还是变坏只能凭感觉。这里对照人工写的标准答案给出几个能直接比较的数字：
 *   - 决定召回：会上拍板的事有没有写进纪要；
 *   - 误记决定：只是建议、设想的事有没有被写成「已决定」；
 *   - 行动项召回、负责人与期限是否正确；
 *   - 编造的负责人：行动项的负责人在原文里根本没出现过；
 *   - 数字召回：金额、比例、日期有没有保真。
 *
 * 标准答案里的每一项是一组「必须同时出现」的关键词，每个关键词可以列出几种等价写法：
 *   { "all": [["小红书"], ["B站"], ["50万"]] }
 * 比较前统一简繁、全半角、大小写，中文数字转阿拉伯数字（「五十万」=「50万」）。
 */
import { normalizeForEval } from "./asr-eval.mjs";

const PENDING_OWNER = /^(?:待确认|待定|未定|未明确|未指定|无|暂无|tbd|n\/a)?$/i;

// 先去空白再归一：模型常写「50 万元」，中间的空格会让数字换算认不出来。
const flatten = (text) => normalizeForEval(String(text ?? "").replace(/\s+/g, "")).replace(/\s+/g, "");

/** 纪要条目可能是字符串，也可能是 {text|title|...} 对象：取出其中所有文字。 */
function itemText(item) {
  if (item == null) return "";
  if (typeof item === "string") return item;
  if (Array.isArray(item)) return item.map(itemText).join(" ");
  if (typeof item === "object") {
    return Object.entries(item)
      .filter(([key]) => !/^(?:id|evidence|status|done|kind)/i.test(key))
      .map(([, value]) => itemText(value))
      .join(" ");
  }
  return String(item);
}

/** 文字是否满足一条标准答案：每组关键词至少命中一种写法。 */
export function matchesGold(text, gold) {
  const haystack = flatten(text);
  return (gold?.all ?? []).every((alternatives) =>
    alternatives.some((keyword) => haystack.includes(flatten(keyword))));
}

const ratio = (hit, total) => (total ? hit / total : null);

/**
 * 给一份纪要打分。
 * @param {object} summary 流水线产出的纪要
 * @param {object} gold 标准答案：decisions / notDecisions / actionItems / numbers
 * @param {Array<{speakerName?: string, text: string}>} transcript 原始转写（判断负责人是否编造）
 */
export function scoreSummary(summary, gold = {}, transcript = []) {
  const decisions = (summary?.decisions ?? []).map(itemText);
  const actionItems = Array.isArray(summary?.actionItems) ? summary.actionItems : [];
  const commitments = [
    ...decisions,
    ...actionItems.map(itemText),
    ...(summary?.nextSteps ?? []).map(itemText)
  ];
  const everything = flatten(itemText({ ...summary, pipelineStats: undefined, verification: undefined }));
  const source = flatten(transcript.map((segment) => `${segment.speakerName ?? ""}${segment.text}`).join(""));

  const goldDecisions = gold.decisions ?? [];
  const decisionHits = goldDecisions.filter((item) => commitments.some((text) => matchesGold(text, item)));
  const falseDecisions = (gold.notDecisions ?? []).filter((item) => decisions.some((text) => matchesGold(text, item)));

  const goldActions = gold.actionItems ?? [];
  let actionHits = 0;
  let ownerChecked = 0;
  let ownerCorrect = 0;
  let dueChecked = 0;
  let dueCorrect = 0;
  for (const expected of goldActions) {
    const found = actionItems.find((item) => matchesGold(itemText(item), expected));
    if (!found) continue;
    actionHits += 1;
    if (expected.owners) {
      ownerChecked += 1;
      const owner = flatten(found.owner);
      const pending = PENDING_OWNER.test(String(found.owner ?? "").trim());
      if (expected.owners.some((name) => (name === "待确认" ? pending : owner.includes(flatten(name))))) ownerCorrect += 1;
    }
    if (expected.due) {
      dueChecked += 1;
      const due = flatten(found.dueDate);
      const pending = PENDING_OWNER.test(String(found.dueDate ?? "").trim());
      if (expected.due.some((value) => (value === "待确认" ? pending : due.includes(flatten(value))))) dueCorrect += 1;
    }
  }
  const inventedOwners = actionItems.filter((item) => {
    const owner = String(item?.owner ?? "").trim();
    if (PENDING_OWNER.test(owner)) return false;
    // 「张伟、李娜」这类并列负责人逐个核对。
    return owner.split(/[、，,/&和与]+/).map(flatten).filter(Boolean).some((name) => !source.includes(name));
  });

  const goldNumbers = gold.numbers ?? [];
  const numberHits = goldNumbers.filter((alternatives) =>
    (Array.isArray(alternatives) ? alternatives : [alternatives]).some((value) => everything.includes(flatten(value))));

  return {
    decisionRecall: ratio(decisionHits.length, goldDecisions.length),
    decisionsExpected: goldDecisions.length,
    decisionsFound: decisionHits.length,
    falseDecisions: falseDecisions.length,
    falseDecisionChecks: (gold.notDecisions ?? []).length,
    actionRecall: ratio(actionHits, goldActions.length),
    actionsExpected: goldActions.length,
    actionsFound: actionHits,
    ownerAccuracy: ratio(ownerCorrect, ownerChecked),
    ownerChecked,
    ownerCorrect,
    dueAccuracy: ratio(dueCorrect, dueChecked),
    dueChecked,
    dueCorrect,
    inventedOwners: inventedOwners.length,
    actionItemsProduced: actionItems.length,
    numberRecall: ratio(numberHits.length, goldNumbers.length),
    numbersExpected: goldNumbers.length,
    numbersFound: numberHits.length,
    ungroundedMetrics: (summary?.metrics ?? []).filter((metric) => metric?.unverified).length
  };
}

/** 汇总多场会议的得分：比例按条目数加权（先求和再相除），计数直接相加。 */
export function aggregateSummaryScores(scores) {
  const sum = (key) => scores.reduce((total, score) => total + (Number(score[key]) || 0), 0);
  return {
    cases: scores.length,
    decisionRecall: ratio(sum("decisionsFound"), sum("decisionsExpected")),
    falseDecisions: sum("falseDecisions"),
    falseDecisionChecks: sum("falseDecisionChecks"),
    actionRecall: ratio(sum("actionsFound"), sum("actionsExpected")),
    ownerAccuracy: ratio(sum("ownerCorrect"), sum("ownerChecked")),
    dueAccuracy: ratio(sum("dueCorrect"), sum("dueChecked")),
    inventedOwners: sum("inventedOwners"),
    actionItemsProduced: sum("actionItemsProduced"),
    numberRecall: ratio(sum("numbersFound"), sum("numbersExpected")),
    ungroundedMetrics: sum("ungroundedMetrics")
  };
}
