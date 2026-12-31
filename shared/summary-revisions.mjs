/**
 * 纪要的版本：每次整体改写（生成、重新生成、按要求修改、恢复）之前，把旧的那份留下来。
 *
 * 判断放在保存会议的那一层，而不是各个生成入口：渲染层、导入队列、单章重写都会写纪要，
 * 只有保存这一步是必经之路。纯函数，主进程与浏览器预览共用。
 */

/** 每场会议保留的版本数。 */
export const SUMMARY_REVISION_LIMIT = 10;

/** 这份纪要是被什么动作换掉的，决定版本列表里的说法。 */
export const SUMMARY_CHANGE_LABELS = Object.freeze({
  generate: "重新生成前",
  rolling: "继续录音前",
  section: "重写章节前",
  "key-points": "更新关键结论前",
  edit: "按要求修改前",
  restore: "恢复版本前"
});

const LISTS = ["keyPoints", "decisions", "actionItems", "openQuestions", "risks", "nextSteps", "discussionSections", "metrics"];

export function summaryHasContent(summary) {
  return Boolean(summary?.overview?.trim?.()) || LISTS.some((key) => Array.isArray(summary?.[key]) && summary[key].length > 0);
}

/** 只比内容：更新时间、过期标记、耗时统计不同不算新版本。 */
export function summaryFingerprint(summary = {}) {
  const { updatedAt, changedBy, stale, pipelineStats, sourceThroughMs, visualSummary, ...content } = summary;
  return JSON.stringify(content, (_key, value) => (value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
    : value));
}

/**
 * 保存会议时判断要不要留下旧纪要。
 * - 只有更新时间往后走才算整体改写；手动编辑不改更新时间，不产生版本；
 * - 会议进行中每分钟滚动一次，滚动稿换滚动稿不留；终稿换掉最后一份滚动稿、续录换掉终稿都会留；
 * - 迟到的旧快照（更新时间更早）不算。
 * @returns {{ summary: object, reason: string } | null}
 */
export function revisionToKeep(previous, next) {
  const before = previous?.summary;
  const after = next?.summary;
  if (!before || !after?.updatedAt || !summaryHasContent(before)) return null;
  if (before.updatedAt && after.updatedAt <= before.updatedAt) return null;
  if (before.changedBy === "rolling" && after.changedBy === "rolling") return null;
  if (summaryFingerprint(before) === summaryFingerprint(after)) return null;
  const reason = after.changedBy && after.changedBy in SUMMARY_CHANGE_LABELS ? after.changedBy : "generate";
  return { summary: before, reason };
}

/** 版本列表里的一行说明：有多少条结论、行动项。 */
export function describeRevision(summary = {}) {
  return [
    [summary.keyPoints?.length, "条结论"],
    [summary.actionItems?.length, "项行动"],
    [summary.decisions?.length, "条决策"],
    [summary.discussionSections?.length, "个议题"]
  ].filter(([count]) => count > 0).map(([count, unit]) => `${count} ${unit}`).join(" · ");
}
