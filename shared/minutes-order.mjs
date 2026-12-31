/** 只排序已知内容，不执行模型提供的标记。新添、锁定或模型漏列的块按原顺序补回。 */
export function orderedMinutes(summary, blocks) {
  const pending = new Map(blocks);
  if (!Array.isArray(summary?.readingOrder)) return [...pending.values()];
  const result = [];
  let section = 0;
  for (const field of summary.readingOrder) {
    const key = field === "section" ? "section:" + section++ : field;
    if (!pending.has(key)) continue;
    result.push(pending.get(key));
    pending.delete(key);
  }
  return result.concat([...pending.values()]);
}

/** 短稿无需再派生目录、时间线和发言占比。保留老纪要原来的展示。 */
export function showMinutesStructure(summary) {
  return !Array.isArray(summary?.readingOrder) || (Array.isArray(summary.discussionSections) ? summary.discussionSections : []).filter(s => s?.title).length > 1;
}

/** 删除章节时同步删除它在原阅读顺序里的位置，避免后面的段落跨过其他内容。 */
export function excludingSections(summary, removed) {
  if (!Array.isArray(summary.readingOrder) || !removed.size) return {};
  let index = 0;
  return { readingOrder: summary.readingOrder.filter((field) => field !== "section" || !removed.has(index++)) };
}
