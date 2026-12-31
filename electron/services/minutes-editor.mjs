/** 只检查新生成的终稿。历史稿、用户编辑和锁定项不经过此步骤。 */
import { decisionEvidenceFor, questionEvidenceFor, mergeItemEvidence, missingNumbers } from "../../shared/minutes-structure.mjs";

const compact = (s) => String(s ?? "").trim().replace(/[。！？!?]$/u, "");
const deferred = /今天不定|这次不定|暂不(?:定|决定|拍板)|先放(?:着|一放)|以后再(?:议|定)|下次再(?:议|定)|待(?:讨论|评估|拍板)|暂缓决定|不一定做|(?:本次|此次|暂时|今天)(?:会议)?(?:不作决定|不决定|未定)|再议[。！]?$/u;
const assent = /^(?:(?:行|对|是|好|嗯|可以|同意|明白|收到|没问题|没意见|认可|确认|就这样|就按这(?:个|[几一二两三四五六七八九十\d]+条)|那就这样|按你说的|可以接受|我来做)[啊吧了的]*[，。！ 、]*)+$/u;
const milestone = /(?:发布|上线|开售|投产|交付|验收|开工|开会|开幕|切换|签约|试运行|送审|发版|出货)(?:之|以)?前/u;

// 只对纯承接句或指代前文的确认句回溯。找不到文字或数字对应时沿用模型引用。
function anchor(text, id, index, lines) {
  const i = index.get(id);
  if (i == null || lines[i].pageId) return id;
  const raw = lines[i].rawText ?? "";
  if (!assent.test(raw) && !/就按这(?:个|几|[一二两三四五六七八九十\d])|按刚才说的/.test(raw)) return id;
  const grams = new Set(Array.from(compact(text).matchAll(/(?=(..))/gu), ([, pair]) => pair));
  const missing = missingNumbers(text, raw);
  let best = id;
  let score = 0;
  for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
    const source = lines[j];
    if (!source.id || !source.rawText || source.pageId || assent.test(source.rawText)) continue;
    const hits = missing.length - missingNumbers(missing.join(" / "), source.rawText).length;
    const overlap = [...grams].filter((piece) => source.rawText.includes(piece)).length;
    const weight = hits * 4 + overlap;
    if (weight > score && (hits > 0 || overlap >= 2)) {
      score = weight;
      best = source.id;
    }
  }
  return best;
}

// 模型有时把已撤回的值又写成括注或旁白。只删明确标为失效的从句，且同一条里
// 必须另有有效数值。不能因为出现“原计划”就删掉真实基线、否定句或唯一的决定。
function omitObsoleteAside(text) {
  if (!text || !/[0-9零一二三四五六七八九十]/.test(text)) return text;
  const result = text
    .replace(/（(?:此前|之前|原先|原来|先前)(?:说|报|误报|填报)的?[^（）。，；]*(?:结转|报错|作废|不再采用|有误)）/gu, "")
    .replace(/从原(?:定|计划)(?:的)?[\d年月日号周星期零一二三四五六七八九十.\s/-]+(?:调整为|改为|改到|推迟至|延期至)(?=[\d一二三四五六七八九十])/gu, "定为")
    .replace(/(^|[。；，])原(?:计划|定)?[\d年月日号周星期零一二三四五六七八九十.\s/-]+(?:因[^，。；否不未]*)?(?:已|而)?作废([。；]|$)/gu,
      (_, before, after) => before === "，" ? after : before)
    .replace(/，(?:原为)?[\d零一二三四五六七八九十.]+[\p{Script=Han}a-zA-Z%]{0,6}(?:为|是)(?:旧版|老样机|旧样机|旧型号)(?:的)?(?:数据|参数|数值|规格|口径)(?=[，。；]|$)/gu, "");
  return /[0-9零一二三四五六七八九十]/.test(result) ? result : text;
}

export function finalizeMinutes(summary, lines, verification) {
  const next = { ...summary };
  const index = new Map(lines.flatMap((line, i) => line.id ? [[line.id, i]] : []));
  const raw = (id) => lines[index.get(id)]?.rawText ?? "";
  const locate = (text, id) => anchor(text, id, index, lines);
  const corrections = [];
  const clean = (text) => {
    const value = omitObsoleteAside(text);
    if (value !== text) corrections.push("失效旁注");
    return value;
  };
  if (summary.overview) next.overview = clean(summary.overview);
  const refs = [];
  const moved = [];
  const questions = [...(summary.openQuestions ?? [])];
  next.decisions = (summary.decisions ?? []).flatMap((text) => {
    const source = decisionEvidenceFor(summary, text);
    // 简短的搁置答复不能用来证明否决。混合发言里还可能包含其他已确认事项。
    const quote = raw(source);
    const pending = deferred.test(text);
    if (pending || (quote.length < 40 && deferred.test(quote) && !/[；。].+|但|不过|同时|另外|改为|改成|决定采用/.test(quote))) {
      if (pending && !questions.includes(text) && !summary.questionEvidence?.some((p) => p.segmentId === source)) {
        questions.push(text);
        if (source) moved.push({ text, segmentId: source });
      }
      corrections.push("待议事项");
      return [];
    }
    const decision = clean(text);
    if (source) refs.push({ text: decision, segmentId: locate(decision, source) });
    return [decision];
  });
  next.openQuestions = questions.map((text) => {
    const segmentId = questionEvidenceFor(summary, text);
    const quote = raw(segmentId);
    // 待选的下一步保留原话里的情态，避免把“可以先做”写成分工。
    if (!segmentId || !quote) return text;
    const updated = text.replace(/(^|[，；。])先(调研|评估|了解|研究|试用|测试|试点)(?=[，；。]|$)/gu, (original, prefix, verb) => {
      const suggestion = "可以先" + verb;
      return quote.includes(suggestion) && !quote.includes("不" + suggestion) ? prefix + suggestion : original;
    });
    if (updated !== text) {
      moved.push({ text: updated, segmentId });
      corrections.push("建议语气");
    }
    return updated;
  });
  delete next.decisionEvidence;
  delete next.questionEvidence;
  Object.assign(next, mergeItemEvidence(summary, { decisionEvidence: refs, questionEvidence: moved }, next));
  if (next.discussionSections) {
    next.discussionSections = next.discussionSections.map((section) => ({
      ...section, points: section.points.map((p) => {
        const text = clean(p.text);
        return { ...p, text, ...(p.evidenceSegmentId ? { evidenceSegmentId: locate(text, p.evidenceSegmentId) } : {}) };
      })
    }));
  }
  next.actionItems = (summary.actionItems ?? []).map((item) => {
    if (item.dueDate && item.dueDate !== "待确认") return item;
    const due = item.title.match(milestone)?.[0];
    if (!due || !item.evidenceSegmentIds?.some((id) => raw(id).includes(due) && !/不用|无需|取消|不必|推迟|改成/.test(raw(id)))) return item;
    corrections.push("相对期限");
    return { ...item, dueDate: due };
  });

  // 保留有依据的条目，去掉同文的概览和重复要点。不同数字、否定、条件均视为新信息。
  const seen = new Set([...next.decisions, ...next.openQuestions, ...next.actionItems.map((a) => a.title),
    ...(next.discussionSections ?? []).flatMap((s) => s.points.map((p) => p.text))].map(compact));
  const keep = [];
  for (const [i, point] of (next.keyPoints ?? []).entries()) {
    const value = compact(point);
    if (value && !seen.has(value)) keep.push(i);
    seen.add(value);
  }
  if (keep.length !== next.keyPoints?.length) {
    for (const key of ["keyPoints", "keyPointTimes", "keyPointHeadlines"]) {
      if (next[key]) next[key] = keep.map((i) => next[key][i]);
    }
  }
  if (next.overview && seen.has(compact(next.overview))) delete next.overview;
  if (verification?.verified && corrections.length) {
    verification.issuesFound += corrections.length;
    verification.issuesFixed += corrections.length;
  }
  return next;
}

// 发现显式改口痕迹才做一次定点复读。只送已经进入本次生成的文字，不重写整篇纪要。
// 核对范围包括同稿中的数值对比，以免另一个议题也把弃用参数当成现状。
export function reviewableCopy(summary) {
  const rows = [];
  if (summary.overview) rows.push({ text: summary.overview });
  summary.discussionSections?.forEach((s, section) => s.points.forEach((p, point) => {
    if (!p.evidenceSegmentId?.startsWith("page:")) rows.push({ section, point, text: p.text });
  }));
  return rows.some(({ text }) => /作废|老样机|原提议|原计划|此前报|原定.{0,22}(?:调整|改为|推迟|延后)|原报价|说错了|原报数/.test(text)) ? rows : [];
}

export function applyCopyFixes(summary, rows, fixes, lines) {
  const sources = new Map(lines.filter(l => l.id && l.label && !l.pageId).map(l => [l.label, l]));
  const patched = { ...summary };
  const changed = new Set();
  for (const fix of Array.isArray(fixes) ? fixes : []) {
    if (!Number.isInteger(fix?.index) || changed.has(fix.index)) continue;
    const row = rows[fix.index];
    const text = typeof fix.text === "string" ? fix.text.trim() : "";
    const source = sources.get(fix.evidenceSegmentId);
    if (!row || !source || !text || text === row.text || missingNumbers(text, row.text).length) continue;
    const attributed = preserveAttribution(row.text, text);
    if (row.section == null) patched.overview = attributed;
    else {
      const section = patched.discussionSections[row.section];
      const point = { ...section.points[row.point], text: attributed, evidenceSegmentId: source.id };
      patched.discussionSections = patched.discussionSections.with(row.section, {
        ...section, points: section.points.with(row.point, point)
      });
    }
    changed.add(fix.index);
  }
  return { summary: patched, count: changed.size };
}

// 改写只去掉了发言人的“要求/建议”前缀时，恢复该句的原始归属。
export function preserveAttribution(original, revised) {
  const boundary = /(?<=[。；！？])/u;
  const attributed = new Map();
  for (const sentence of original.split(boundary)) {
    const match = sentence.match(/^[^，。；！？]{1,8}(?:要求|建议|希望|认为|提议)(.+[。；！？])$/u);
    if (match) attributed.set(match[1], sentence);
  }
  return revised.split(boundary).map(part => attributed.get(part) ?? part).join("");
}
