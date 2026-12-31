/**
 * 「上次遗留」：同主题上一场会议没做完的行动项和没结论的问题，在这一场有没有下文。
 * 主进程、渲染层与导出共用这里的标签和合并规则。
 */
export const CARRIED_OVER_LABELS = { done: "已完成", in_progress: "仍在进行", not_mentioned: "这次没提到" };

const MAX_ITEMS = 30;

const clean = (value) => (typeof value === "string" ? value.trim() : "");

/** 上一场会议留下来的事：未完成的行动项和未决问题。 */
export function openItemsOf(previousMeeting) {
  const summary = previousMeeting?.summary ?? {};
  const actions = (Array.isArray(summary.actionItems) ? summary.actionItems : [])
    .filter((item) => clean(item?.title) && !item.done && item.status !== "done")
    .map((item) => ({
      id: String(item.id),
      kind: "action",
      text: clean(item.title),
      ...(clean(item.owner) ? { owner: clean(item.owner) } : {}),
      ...(clean(item.dueDate) ? { dueDate: clean(item.dueDate) } : {})
    }));
  const questions = [...new Set((Array.isArray(summary.openQuestions) ? summary.openQuestions : []).map(clean).filter(Boolean))]
    .map((text) => ({ id: `question:${text}`, kind: "question", text }));
  return [...actions, ...questions].slice(0, MAX_ITEMS);
}

/** 界面与导出显示的状态：用户标过完成的，以用户为准。 */
export function carriedOverLabel(item) {
  return item?.resolved ? CARRIED_OVER_LABELS.done : (CARRIED_OVER_LABELS[item?.status] ?? CARRIED_OVER_LABELS.not_mentioned);
}

/** 导出用的条目文字：事项｜状态｜负责人。 */
export function carriedOverLines(summary) {
  return (Array.isArray(summary?.carriedOver) ? summary.carriedOver : [])
    .filter((item) => typeof item?.text === "string" && item.text.trim())
    .map((item) => [item.text.trim(), carriedOverLabel(item), item.owner].filter(Boolean).join("｜"));
}

/**
 * 合入新纪要时如何处理这一节：
 * - 新纪要没有这个字段（滚动纪要，或核对请求失败）时沿用原来的；
 * - 有这个字段时以新的为准，生成期间用户标的「完成」不丢。
 * @returns {{ carriedOver?: object[], carriedOverFrom?: object }}
 */
export function mergeCarriedOver(current, incoming) {
  const source = Array.isArray(incoming?.carriedOver) ? incoming : current;
  if (!Array.isArray(source?.carriedOver)) return {};
  const resolved = new Set(current?.carriedOverFrom?.id === source.carriedOverFrom?.id
    ? (current?.carriedOver ?? []).filter((item) => item.resolved).map((item) => item.id)
    : []);
  return {
    carriedOver: source.carriedOver.map((item) => (resolved.has(item.id) && !item.resolved ? { ...item, resolved: true } : item)),
    carriedOverFrom: source.carriedOverFrom
  };
}
