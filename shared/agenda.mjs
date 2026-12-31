/**
 * 议程：会议目标逐条的进展。主进程、渲染层与导出共用这里的标签、分条和合并规则。
 *
 * 条目本身仍是 meeting.goals 里的一行文字，进展另存在 summary.agenda，按文字对应：
 * 旧会议、导入任务和 iOS 都不用跟着改结构。
 */
export const AGENDA_LABELS = { pending: "没谈到", discussed: "谈过", settled: "有结论" };

/** 一次粘贴最多收多少条；再长多半是把整篇文档贴进来了。 */
const MAX_PASTED = 30;
const NUMERALS = "一二三四五六七八九十";
/** 行首的项目符号、编号和勾选框。「2.0 版发布」里的 2. 后面还是数字，不算编号。 */
const LEAD = new RegExp(`^(?:[-*+•·▪◦‣–—]\\s*)?(?:\\[[ xX✓]?\\]\\s*|[☐☑✅□]\\s*)?(?:[（(]?(?:\\d{1,2}|[${NUMERALS}]{1,3})(?:[.．、)）:：](?!\\d)|\\s*[)）])\\s*|[①-⑳]\\s*|第[${NUMERALS}\\d]{1,3}[，、,:：]\\s*)?`);
const INLINE_NUMBER = /(?:^|[\s；;。，,])(?=(?:\d{1,2}[.．、)）](?!\d)|[①-⑳]))/;

const clean = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

/** 把粘贴进来的一段文字分成一条条议程：按行，或一行里的「1. … 2. …」「…；…」。 */
export function splitAgenda(text) {
  let rows = String(text ?? "").split(/\r?\n/).filter((row) => row.trim());
  if (rows.length === 1) {
    const numbered = rows[0].split(INLINE_NUMBER).filter((row) => row.trim());
    rows = numbered.length > 1 ? numbered : rows[0].split(/[；;]/);
  }
  const items = rows
    .map((row) => clean(clean(row).replace(LEAD, "")).replace(/[；;，,。]$/, ""))
    // 「会议议程：」这类小标题不是议程。
    .filter((row, index) => row && !(rows.length > 1 && index === 0 && /[:：]$/.test(row)));
  return [...new Set(items)].slice(0, MAX_PASTED);
}

/** 按议程顺序列出进展；还没有判断过的算「没谈到」。 */
export function agendaProgress(goals, agenda) {
  const known = new Map((Array.isArray(agenda) ? agenda : []).map((entry) => [entry?.text, entry]));
  return (Array.isArray(goals) ? goals : []).map((text) => {
    const entry = known.get(text);
    return AGENDA_LABELS[entry?.status] ? entry : { text, status: "pending" };
  });
}

/** 改了一条的写法，进展跟着走；其余不变。 */
export function renameAgendaItem(agenda, before, after) {
  if (!Array.isArray(agenda)) return undefined;
  return agenda.map((entry) => (entry.text === before ? { ...entry, text: after } : entry));
}

/** 用户亲手定的进展，之后不再自动改。 */
export function setAgendaStatus(agenda, text, status) {
  const entries = Array.isArray(agenda) ? agenda : [];
  const known = entries.find((entry) => entry.text === text);
  return [...entries.filter((entry) => entry.text !== text), { ...known, text, status, manual: true }];
}

/** 点一下勾：没有结论的标成有结论，自动判断有误的改回没谈到；自己勾上的再点一次，交还给自动判断。 */
export function toggleAgendaItem(agenda, text) {
  const entries = Array.isArray(agenda) ? agenda : [];
  const entry = entries.find((item) => item.text === text);
  if (entry?.status !== "settled") return setAgendaStatus(entries, text, "settled");
  return entry.manual ? entries.filter((item) => item.text !== text) : setAgendaStatus(entries, text, "pending");
}

/** 合入新纪要：没有这个字段（终稿、导入）时沿用原来的；用户改过的始终以用户为准。 */
export function mergeAgenda(current, incoming) {
  const before = Array.isArray(current?.agenda) ? current.agenda : [];
  if (!Array.isArray(incoming?.agenda)) return before.length ? { agenda: before } : {};
  const next = new Map([...before, ...incoming.agenda].map((entry) => [entry.text, entry]));
  for (const entry of before) if (entry.manual) next.set(entry.text, entry);
  return { agenda: [...next.values()] };
}

/** 导出用的条目文字。会后只写谈到了哪一步，不点名「没谈到」：最后几分钟可能没算进去。 */
export function agendaLines(goals, agenda) {
  return agendaProgress(goals, agenda).filter((entry) => clean(entry.text))
    .map((entry) => (entry.status === "pending" ? entry.text : `${entry.text}｜${AGENDA_LABELS[entry.status]}`));
}
