/**
 * 按一句话修改纪要：把模型返回的逐条修改核对成可以放心接受的改动，再落到纪要上（纯函数）。
 *
 * 1. 条目带编号（K2 是第二条关键结论，T1.3 是第一个议题的第三条），模型只说改哪条、改成什么，
 *    没点到的条目一个字都不动。
 * 2. 锁定的条目只有在用户点名时才改，由这里按原话判断，不靠模型自觉。
 * 3. 新出现的数字、人名和日期要有出处：原文或画面里找得到，或者就是用户自己说的；
 *    都不是就标成未核对，不能随「全部接受」一起进纪要。
 * 4. 改动按条目原文定位，请求期间用户改过的条目会被跳过，不会改错行。
 */
import { excludingSections } from "./minutes-order.mjs";
import { questionTerms } from "./meeting-chat.mjs";
import { normalizeSearchText } from "./meeting-search.mjs";
import { missingNumbers } from "./minutes-structure.mjs";

const LIST_CODES = { K: "keyPoints", D: "decisions", A: "actionItems", Q: "openQuestions", R: "risks", N: "nextSteps" };
/** 用户说话时对各部分的称呼，用来判断「第二条决策」说的是哪一条。 */
const FIELD_NAMES = {
  keyPoints: /结论|要点/, decisions: /决策|决定/, actionItems: /行动|待办|任务/,
  openQuestions: /问题|未决/, risks: /风险/, nextSteps: /下一步|计划/, points: /议题|章节/
};
export const EDIT_FIELD_LABELS = {
  overview: "概览", keyPoints: "关键结论", decisions: "决策", actionItems: "行动项",
  openQuestions: "未决问题", risks: "风险", nextSteps: "下一步", sections: "议题", points: "议题要点"
};
const UNKNOWN = "待确认";
const CN_ORDINALS = "一二三四五六七八九十";

const clean = (value) => (typeof value === "string" ? value.trim() : "");
const list = (value) => (Array.isArray(value) ? value : []);

/** 纪要里每一条可以改的内容，带编号。 */
export function numberSummaryItems(summary = {}) {
  const locks = new Set(list(summary.manualLocks));
  const items = [];
  if (clean(summary.overview)) items.push({ ref: "O", field: "overview", index: 0, text: clean(summary.overview), locked: false });
  for (const [code, field] of Object.entries(LIST_CODES)) {
    list(summary[field]).forEach((value, index) => {
      const action = field === "actionItems";
      const text = clean(action ? value?.title : value);
      if (!text) return;
      items.push({
        ref: `${code}${index + 1}`,
        field,
        index,
        text,
        locked: locks.has(action ? `action:${value.id}` : `${field}:${index}`),
        ...(action ? { id: value.id, owner: clean(value.owner) || UNKNOWN, dueDate: clean(value.dueDate) || UNKNOWN } : {}),
        ...(field === "keyPoints" && clean(summary.keyPointHeadlines?.[index]) ? { headline: clean(summary.keyPointHeadlines[index]) } : {})
      });
    });
  }
  list(summary.discussionSections).forEach((section, sectionIndex) => {
    if (!section || typeof section !== "object") return;
    if (clean(section.title)) items.push({ ref: `T${sectionIndex + 1}`, field: "sections", index: sectionIndex, text: clean(section.title), locked: false });
    list(section.points).forEach((point, index) => {
      if (!clean(point?.text)) return;
      items.push({
        ref: `T${sectionIndex + 1}.${index + 1}`,
        field: "points",
        index,
        section: clean(section.title),
        text: clean(point.text),
        locked: false,
        ...(clean(point.heading) ? { headline: clean(point.heading) } : {})
      });
    });
  });
  return items;
}

/** 编号条目写成给模型看的文字。 */
export function describeSummaryItems(items) {
  return items.map((item) => {
    const head = item.headline ? `${item.headline}｜` : "";
    const action = item.field === "actionItems" ? `（负责人：${item.owner}；期限：${item.dueDate}）` : "";
    const name = item.field === "sections" ? `议题标题：${item.text}` : `${head}${item.text}${action}`;
    return `[${item.ref}${item.locked ? " 已锁定" : ""}] ${name}`;
  }).join("\n");
}

/** 用户的话里有没有点到这一条：提到了它的内容，或者说了它是第几条。 */
export function instructionNames(instruction, item) {
  const text = normalizeSearchText(instruction);
  const ordinal = [...text.matchAll(/第\s*([0-9]+|[一二三四五六七八九十])\s*[条个项]/g)].some(([, value]) => {
    const number = /\d/.test(value) ? Number(value) : CN_ORDINALS.indexOf(value) + 1;
    if (number !== item.index + 1) return false;
    const named = Object.entries(FIELD_NAMES).filter(([, pattern]) => pattern.test(text)).map(([field]) => field);
    return !named.length || named.includes(item.field);
  });
  if (ordinal) return true;
  const terms = questionTerms([item.headline, item.text].filter(Boolean).join(" "));
  return terms.some((term) => text.includes(term));
}

/** 新文字有多大比例的词在参照文字里出现过。 */
function overlap(value, reference) {
  const terms = questionTerms(value);
  if (!terms.length) return 0;
  const text = normalizeSearchText(reference);
  return terms.filter((term) => text.includes(term)).length / terms.length;
}

const splitHeadline = (value) => {
  const at = value.indexOf("｜");
  return at > 0 && at <= 24 && value.slice(at + 1).trim() ? { headline: value.slice(0, at).trim(), text: value.slice(at + 1).trim() } : { text: value };
};

const comparable = (item) => [item?.headline, item?.text, item?.owner, item?.dueDate].filter(Boolean).join(" ");

/**
 * 核对模型返回的修改。
 * @param {object} summary 当前纪要
 * @param {object} payload 模型输出 { edits, note }
 * @param {{ instruction?: string, sources?: Array<{ id: string, label: string, startMs?: number, rawText?: string, raw?: string }> }} context
 *   sources 是带编号的原文行与画面页，编号 S12 / P3
 * @returns {{ edits: object[], note: string, keptLocked: number }}
 */
export function normalizeSummaryEdits(summary, payload, { instruction = "", sources = [] } = {}) {
  const items = numberSummaryItems(summary);
  const byRef = new Map(items.map((item) => [item.ref, item]));
  const minutesText = items.map(comparable).join("\n");
  const position = new Map(sources.map((source, index) => [source.label.toUpperCase(), index]));
  const sourceText = (index) => {
    const source = sources[index];
    if (source.label.startsWith("P")) return source.rawText ?? source.raw ?? "";
    // 数字常在前后一两句里补全，与关键数字的核对范围一致。
    return sources.slice(Math.max(0, index - 3), index + 4).filter((near) => !near.label.startsWith("P"))
      .map((near) => `${near.speakerName ?? near.speaker ?? ""} ${near.rawText ?? near.raw ?? ""}`).join("\n");
  };
  const used = new Set();
  const edits = [];
  let keptLocked = 0;

  for (const raw of list(payload?.edits)) {
    if (!raw || typeof raw !== "object") continue;
    const target = clean(raw.target).toUpperCase();
    const action = clean(raw.action);
    const known = byRef.get(target);
    const before = [];
    let field;
    let section;
    if (action === "add") {
      const parent = byRef.get(target.match(/^T\d+/)?.[0] ?? "");
      field = target === "T" ? "sections" : parent ? "points" : LIST_CODES[target[0]] ?? (target === "O" && !clean(summary.overview) ? "overview" : undefined);
      section = parent?.text;
    } else {
      if (!["rewrite", "delete", "merge"].includes(action) || !known) continue;
      field = known.field;
      section = known.section;
      before.push(known);
      if (action === "merge") {
        for (const ref of list(raw.mergeWith)) {
          const other = byRef.get(clean(ref).toUpperCase());
          if (other && other.ref !== known.ref && other.field === field && other.section === section && !before.includes(other)) before.push(other);
        }
        if (before.length < 2 || ["overview", "sections"].includes(field)) continue;
      }
    }
    if (!field || before.some((item) => used.has(item.ref))) continue;
    if (before.some((item) => item.locked && !instructionNames(instruction, item))) {
      keptLocked += 1;
      continue;
    }

    let after;
    if (action !== "delete") {
      const split = field === "keyPoints" ? splitHeadline(clean(raw.text)) : { text: clean(raw.text) };
      const first = before[0];
      const text = split.text || (first?.field === "actionItems" ? first.text : "");
      if (!text && field !== "sections") continue;
      const headline = clean(raw.headline) || split.headline || (field === "keyPoints" || field === "points" ? first?.headline : undefined);
      after = {
        text: field === "sections" && action === "rewrite" ? clean(raw.headline) || text : text,
        ...(headline && field !== "sections" ? { headline: headline.slice(0, field === "keyPoints" ? 24 : 100) } : {}),
        ...(field === "sections" && action === "add" ? { headline: headline || text.slice(0, 16) } : {}),
        ...(field === "actionItems" ? {
          owner: clean(raw.owner) || first?.owner || UNKNOWN,
          dueDate: clean(raw.dueDate) || first?.dueDate || UNKNOWN
        } : {})
      };
      if (!after.text) continue;
      if (action === "rewrite" && comparable(after) === comparable(first)) continue;
    }

    const evidenceIndex = position.get(clean(raw.evidence).replace(/[[\]\s]/g, "").toUpperCase());
    const source = after ? judgeSource({ after, before, instruction, minutesText, evidence: evidenceIndex === undefined ? undefined : { ...sources[evidenceIndex], context: sourceText(evidenceIndex) } }) : { source: { kind: "minutes" }, unverified: [] };
    before.forEach((item) => used.add(item.ref));
    edits.push({
      id: `edit-${edits.length + 1}`,
      action,
      field,
      ...(section !== undefined ? { section } : {}),
      before: before.map(({ text, headline, owner, dueDate, id }) => ({ text, ...(headline ? { headline } : {}), ...(id ? { id, owner, dueDate } : {}) })),
      ...(after ? { after } : {}),
      ...source,
      ...(before.some((item) => item.locked) ? { locked: true } : {})
    });
  }
  return { edits, note: clean(payload?.note).slice(0, 200), keptLocked };
}

/** 新写的内容从哪里来：原文、画面、用户自己说的，还是只是换了说法。 */
function judgeSource({ after, before, instruction, minutesText, evidence }) {
  const text = comparable(after);
  const previous = before.map(comparable).join("\n");
  const newNames = [after.owner, after.dueDate].filter((value) => value && value !== UNKNOWN && !previous.includes(value) && !minutesText.includes(value));
  const absent = (reference) => [
    ...missingNumbers(text, `${minutesText}\n${reference}`),
    ...newNames.filter((name) => !normalizeSearchText(reference).includes(normalizeSearchText(name)))
  ];
  const facts = absent("");
  const evidenceSource = evidence && {
    kind: evidence.label.startsWith("P") ? "page" : "transcript",
    id: evidence.id,
    label: evidence.label,
    ...(Number.isFinite(evidence.startMs) ? { ms: evidence.startMs } : {})
  };
  if (evidenceSource && !absent(evidence.context).length) return { source: evidenceSource, unverified: [] };
  if (facts.length && !absent(instruction).length) return { source: { kind: "manual" }, unverified: [] };
  if (facts.length) {
    // 一部分是用户说的、一部分在原文里，也算有出处；剩下找不到的才标出来。
    const left = absent(`${instruction}\n${evidence?.context ?? ""}`);
    return { source: evidenceSource ?? { kind: left.length ? "none" : "manual" }, unverified: left };
  }
  if (evidenceSource) return { source: evidenceSource, unverified: [] };
  if (before.length) return { source: { kind: overlap(text, `${previous}\n${minutesText}`) >= 0.5 ? "minutes" : overlap(text, instruction) >= 0.4 ? "manual" : "minutes" }, unverified: [] };
  if (overlap(text, instruction) >= 0.5) return { source: { kind: "manual" }, unverified: [] };
  if (overlap(text, minutesText) >= 0.6) return { source: { kind: "minutes" }, unverified: [] };
  return { source: { kind: "none" }, unverified: ["没有出处"] };
}

/** 可以随「全部接受」一起进纪要的改动。 */
export const isSafeEdit = (edit) => !edit.unverified?.length;

/* ---------------- 落到纪要上 ---------------- */

const evidenceIdOf = (edit) => (["transcript", "page"].includes(edit.source?.kind) ? edit.source.id : undefined);

/** 列表字段连同它的平行数组和锁，拆成一行一个对象；改完再合回去，下标不会错位。 */
function toRows(summary, field) {
  const locks = new Set(list(summary.manualLocks));
  if (field === "actionItems") {
    return list(summary.actionItems).map((item) => ({ text: clean(item.title), id: item.id, item, locked: locks.has(`action:${item.id}`) }));
  }
  return list(summary[field]).map((value, index) => ({
    text: clean(value),
    value,
    headline: summary.keyPointHeadlines?.[index] ?? null,
    ms: summary.keyPointTimes?.[index] ?? null,
    locked: locks.has(`${field}:${index}`)
  }));
}

function fromRows(summary, field, rows) {
  const prefix = field === "actionItems" ? "action:" : `${field}:`;
  const kept = list(summary.manualLocks).filter((lock) => !lock.startsWith(prefix));
  const next = {
    ...summary,
    manualLocks: [...kept, ...rows.flatMap((row, index) => (row.locked ? [field === "actionItems" ? `action:${row.item.id}` : `${field}:${index}`] : []))]
  };
  if (field === "actionItems") {
    next.actionItems = rows.map((row) => row.item);
    return next;
  }
  next[field] = rows.map((row) => row.value);
  if (field === "keyPoints") {
    if (summary.keyPointTimes || rows.some((row) => row.ms !== null)) next.keyPointTimes = rows.map((row) => row.ms);
    if (summary.keyPointHeadlines || rows.some((row) => row.headline)) next.keyPointHeadlines = rows.map((row) => row.headline);
  }
  return next;
}

function editRows(summary, edit, createId) {
  const rows = toRows(summary, edit.field);
  const find = (before) => rows.findIndex((row) => (before.id ? row.id === before.id && row.text === before.text : row.text === before.text));
  const indices = edit.before.map(find);
  if (indices.includes(-1)) return null;
  const manual = edit.source?.kind === "manual";
  const evidenceId = evidenceIdOf(edit);
  const write = (base) => {
    if (edit.field === "actionItems") {
      const { text, owner, dueDate } = edit.after;
      const item = {
        ...(base?.item ?? { id: createId(), status: "todo", done: false }),
        title: text,
        owner,
        dueDate,
        // 换了负责人，就不再跟着原来答应的那个人改名。
        ...(base?.item.ownerSpeakerId && owner !== base.item.owner ? { ownerSpeakerId: undefined } : {}),
        ...(evidenceId ? { evidenceSegmentIds: [...new Set([evidenceId, ...list(base?.item.evidenceSegmentIds)])] } : {})
      };
      return { text, id: item.id, item, locked: manual || Boolean(base?.locked) };
    }
    return {
      text: edit.after.text,
      value: edit.after.text,
      headline: edit.after.headline ?? null,
      ms: evidenceId && Number.isFinite(edit.source.ms) ? edit.source.ms : base?.ms ?? null,
      // 用户自己说的内容等同于手动编辑：锁住，之后重新生成不会丢。
      locked: manual || Boolean(base?.locked)
    };
  };
  let next = rows;
  if (edit.action === "add") next = [...rows, write()];
  else {
    const [first, ...others] = indices;
    next = rows.flatMap((row, index) => {
      if (index === first) return edit.action === "delete" ? [] : [write(row)];
      return others.includes(index) ? [] : [row];
    });
  }
  const result = fromRows(summary, edit.field, next);
  return moveTextEvidence(result, edit, evidenceId);
}

/** 决策与画面的出处按条目文字寻址：文字改了，出处跟着换到新文字上。 */
function moveTextEvidence(summary, edit, evidenceId) {
  const olds = new Set(edit.before.map((item) => item.text));
  const next = { ...summary };
  if (edit.field === "decisions") {
    const pairs = list(summary.decisionEvidence);
    const segmentId = evidenceId ?? pairs.find((pair) => olds.has(clean(pair.text)))?.segmentId;
    const kept = pairs.filter((pair) => !olds.has(clean(pair.text)));
    next.decisionEvidence = edit.after && segmentId ? [...kept, { text: edit.after.text, segmentId }] : kept;
    if (!next.decisionEvidence.length) delete next.decisionEvidence;
  } else if (edit.field !== "actionItems") {
    const pairs = list(summary.pageEvidence);
    const replacing = evidenceId?.startsWith("page:") ? evidenceId : evidenceId ? undefined : pairs.find((pair) => olds.has(clean(pair.text)))?.pageId;
    const kept = pairs.filter((pair) => !olds.has(clean(pair.text)));
    next.pageEvidence = edit.after && replacing ? [...kept, { text: edit.after.text, pageId: replacing }] : kept;
    if (!next.pageEvidence.length) delete next.pageEvidence;
  }
  return next;
}

function editSections(summary, edit) {
  const sections = list(summary.discussionSections);
  const evidenceId = evidenceIdOf(edit);
  const evidence = evidenceId ? { evidenceSegmentId: evidenceId } : {};
  if (edit.field === "sections") {
    if (edit.action === "add") {
      return { ...summary, discussionSections: [...sections, { title: edit.after.headline, points: [{ text: edit.after.text, ...evidence }] }] };
    }
    const index = sections.findIndex((section) => clean(section.title) === edit.before[0].text);
    if (index < 0) return null;
    return {
      ...summary,
      ...(edit.action === "delete" ? excludingSections(summary, new Set([index])) : {}),
      discussionSections: edit.action === "delete" ? sections.toSpliced(index, 1) : sections.with(index, { ...sections[index], title: edit.after.text })
    };
  }
  const index = sections.findIndex((section) => clean(section.title) === edit.section
    && edit.before.every((item) => list(section.points).some((point) => clean(point.text) === item.text)));
  if (index < 0) return null;
  const points = list(sections[index].points);
  const olds = edit.before.map((item) => points.findIndex((point) => clean(point.text) === item.text));
  const write = (point) => ({ ...point, ...(edit.after.headline ? { heading: edit.after.headline } : {}), text: edit.after.text, ...evidence });
  const next = edit.action === "add" ? [...points, write({})] : points.flatMap((point, pointIndex) => {
    if (pointIndex === olds[0]) return edit.action === "delete" ? [] : [write(point)];
    return olds.includes(pointIndex) ? [] : [point];
  });
  // 最后一条要点删掉后，没有表格的章节不留空标题。
  const keep = next.length > 0 || Boolean(sections[index].table);
  return { ...summary, ...(keep ? {} : excludingSections(summary, new Set([index]))), discussionSections: keep ? sections.with(index, { ...sections[index], points: next }) : sections.toSpliced(index, 1) };
}

/**
 * 把接受的改动写进纪要。
 * @returns {{ summary: object, applied: string[], missed: string[] }} missed 是条目已被用户改过、对不上的改动
 */
export function applySummaryEdits(summary, edits, createId = () => crypto.randomUUID()) {
  let next = summary;
  const applied = [];
  const missed = [];
  for (const edit of edits) {
    let result = null;
    if (edit.field === "overview") {
      const matches = edit.action === "add" ? !clean(next.overview) : clean(next.overview) === edit.before[0]?.text;
      result = matches ? { ...next, overview: edit.action === "delete" ? undefined : edit.after.text } : null;
    } else if (["sections", "points"].includes(edit.field)) result = editSections(next, edit);
    else result = editRows(next, edit, createId);
    if (result) {
      next = result;
      applied.push(edit.id);
    } else missed.push(edit.id);
  }
  return { summary: next, applied, missed };
}
