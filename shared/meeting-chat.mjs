/**
 * AI 问答的上下文与引用（纯函数，主进程、渲染层与评测共用）。
 *
 * 1. 转写按段落编号（S1、S2……，与纪要提示词的编号规则一致）。模型只需要抄编号，
 *    时间、发言人和原话都由本机按编号查出来，引用是否真实存在也由此判断。
 * 2. 模型装得下就读整场；装不下时先放与问题相关的段落，再从开头和结尾补足，
 *    并如实告诉界面「只读了部分内容」。
 * 3. 跨会议问答在编号前加会议代号：M2-S15 表示第 2 场会议的第 15 段。
 * 4. 「刚才说到哪了」只问最近几分钟：范围写在问题里，前面的规则和转写不变，才能命中服务端缓存。
 * 5. 会上展示的画面编号为 P1、P2……（见 meeting-pages.mjs），按出现时间排在转写行之间，引用方式相同。
 */
import { carriedOverLabel } from "./carried-over.mjs";
import { normalizeSearchText } from "./meeting-search.mjs";

/** 毫秒 → mm:ss / h:mm:ss。 */
export function formatChatTime(ms) {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? Number(ms) : 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor(total / 60) % 60).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

/** 单段过长（整块没有断句的导入稿）时截断，避免一段就吃掉整个预算。 */
const MAX_LINE_CHARS = 1_500;

/**
 * 转写 → 带编号的行。编号取段落在转写中的位置，临时段落占位但不输出，
 * 与 summary-pipeline 的 buildIndexedTranscriptLines 保持一致。
 * @param {Array<object>} transcript
 * @param {string} [prefix] 跨会议问答的会议代号，如 "M2-"
 */
export function buildChatLines(transcript, prefix = "") {
  return (Array.isArray(transcript) ? transcript : []).flatMap((segment, index) => {
    const raw = typeof segment?.text === "string" ? segment.text.trim() : "";
    if (!raw || segment.status === "provisional" || segment.status === "failed") return [];
    const label = `${prefix}S${index + 1}`;
    const startMs = Number.isFinite(segment.startMs) ? segment.startMs : 0;
    const speaker = segment.speakerName || "发言人";
    return [{
      label,
      segmentId: segment.id,
      startMs,
      endMs: Number.isFinite(segment.endMs) ? Math.max(startMs, segment.endMs) : startMs,
      time: formatChatTime(startMs),
      speaker,
      raw,
      text: `[${label} ${formatChatTime(startMs)}] ${speaker}：${raw.slice(0, MAX_LINE_CHARS)}`
    }];
  });
}

/* ---------------- 按问题选段 ---------------- */

/** 提问里的虚词和泛指：几乎每段都有，或与内容无关，不参与相关度。 */
const STOP_GRAMS = new Set([
  "什么", "怎么", "为什", "哪些", "哪个", "哪里", "多少", "是否", "有没", "没有", "一下", "这次", "这场", "那个", "这个",
  "我们", "你们", "他们", "大家", "会议", "会上", "开会", "关于", "请问", "告诉", "帮我", "说的", "说了", "的是", "是什",
  "了吗", "了什", "的吗", "是不", "不是", "可以", "可能", "应该", "现在", "以及", "或者", "还有", "时候", "如何", "怎样",
  "提到", "讨论", "内容", "事情", "问题"
]);
const STOP_WORDS = new Set(["the", "and", "for", "are", "was", "what", "who", "how", "did", "does", "about", "this", "that", "with", "meeting"]);

/**
 * 从问句里取检索词：英文与数字按词，中文按相邻两字。
 * 不依赖分词器，人名、项目名和听错的写法都能部分命中。
 * @param {string} question
 * @returns {string[]}
 */
export function questionTerms(question) {
  const text = normalizeSearchText(question);
  const terms = new Set();
  for (const [word] of text.matchAll(/[a-z0-9][a-z0-9.+#_-]*/g)) {
    const clean = word.replace(/[.+_-]+$/, "");
    if ((clean.length > 1 || /\d/.test(clean)) && !STOP_WORDS.has(clean)) terms.add(clean);
  }
  for (const [run] of text.matchAll(/\p{Script=Han}+/gu)) {
    for (let index = 0; index + 2 <= run.length; index += 1) {
      const gram = run.slice(index, index + 2);
      if (!STOP_GRAMS.has(gram)) terms.add(gram);
    }
  }
  return [...terms];
}

/**
 * 给一组文本按与问题的相关度打分：越少见的词权重越高。
 * @param {string[]} texts
 * @param {string[]} terms
 * @returns {number[]} 与 texts 逐位对应，0 表示不相关
 */
export function scoreTexts(texts, terms) {
  const normalized = texts.map(normalizeSearchText);
  const scores = new Array(texts.length).fill(0);
  for (const term of terms) {
    const hits = normalized.flatMap((text, index) => (text.includes(term) ? [index] : []));
    if (!hits.length) continue;
    const weight = Math.log(1 + texts.length / hits.length);
    for (const index of hits) scores[index] += weight;
  }
  return scores;
}

const lineLength = (line) => line.text.length + 1;

/**
 * 选出这次提问要带的转写行。
 * @param {ReturnType<typeof buildChatLines>} lines
 * @param {{ question?: string, previousQuestion?: string, newestFirst?: boolean, maxChars: number }} options
 *   previousQuestion 用于「那谁负责？」这类追问：自身没有可检索的词，要靠上一问定位。
 *   newestFirst 用于「刚才说到哪了」：从最新一段往回放，放满为止。
 * @returns {{ text: string, included: number, total: number, partial: boolean }}
 */
export function selectChatTranscript(lines, { question = "", previousQuestion = "", newestFirst = false, maxChars }) {
  const total = lines.length;
  const size = lines.reduce((sum, line) => sum + lineLength(line), 0);
  if (size <= maxChars) {
    return { text: lines.map((line) => line.text).join("\n"), included: total, total, partial: false };
  }
  const chosen = new Set();
  // 每处省略会多一行说明，先留出余量。
  let remaining = Math.max(0, maxChars - 200);
  const take = (index, limit) => {
    const line = lines[index];
    if (!line || chosen.has(index)) return true;
    if (lineLength(line) > Math.min(remaining, limit.left)) return false;
    chosen.add(index);
    remaining -= lineLength(line);
    limit.left -= lineLength(line);
    return true;
  };

  if (newestFirst) {
    const all = { left: remaining };
    for (let index = total - 1; index >= 0 && take(index, all);) index -= 1;
  } else {
    const texts = lines.map((line) => `${line.speaker} ${line.raw}`);
    const own = scoreTexts(texts, questionTerms(question));
    const context = scoreTexts(texts, questionTerms(previousQuestion));
    const ranked = lines
      .map((_, index) => ({ index, score: own[index] + context[index] * 0.4 }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index);
    // 三分之二给相关段落（连同前一句和后两句，回答常在提问之后），其余留给开头和结尾。
    const relevant = { left: Math.floor(remaining * 0.67) };
    for (const { index } of ranked) {
      if (!take(index, relevant)) break;
      for (const neighbour of [index + 1, index - 1, index + 2]) take(neighbour, relevant);
    }
    const rest = { left: remaining };
    for (let head = 0, tail = total - 1; head <= tail; head += 1, tail -= 1) {
      if (!take(head, rest) || !take(tail, rest)) break;
    }
  }

  const picked = [...chosen].sort((left, right) => left - right);
  const output = [];
  let previous = -1;
  for (const index of picked) {
    if (index > previous + 1) output.push(`（此处省略 ${index - previous - 1} 段）`);
    output.push(lines[index].text);
    previous = index;
  }
  if (previous < total - 1) output.push(`（此处省略 ${total - 1 - previous} 段）`);
  return { text: output.join("\n"), included: picked.length, total, partial: true };
}

/* ---------------- 刚才说到哪了 ---------------- */

export const RECENT_MINUTES = [2, 5, 15];

/** 界面上显示、也写进会话历史的问法；手动照着输入也认得。 */
export const recentQuestionTitle = (minutes) => `最近 ${minutes} 分钟说了什么？`;

/** @param {string} question @returns {number | null} */
export function askedRecentMinutes(question) {
  const minutes = Number(String(question ?? "").trim().match(/^最近\s*(\d{1,2})\s*分钟(?:说|讲|聊|谈)了(?:什么|啥)[？?]?$/)?.[1]);
  return minutes >= 1 && minutes <= 60 ? minutes : null;
}

/**
 * 最近几分钟里的行：跨过起点的那一段也算，画面按那时还在不在屏幕上算。
 * @param {ReturnType<typeof buildChatLines>} lines
 * @param {{ minutes: number, toMs: number }} range toMs 是录音时间轴上的现在
 */
export function recentLines(lines, { minutes, toMs }) {
  const fromMs = toMs - minutes * 60_000;
  return lines.filter((line) => (line.untilMs ?? line.endMs ?? line.startMs) > fromMs);
}

/** 发给模型的问题：写明时间和编号范围。range 之外的内容仍在转写里，只能用来弄懂前因。 */
export function buildRecentQuestion(lines, { minutes, toMs }) {
  const labels = recentLines(lines, { minutes, toMs }).filter((line) => !line.pageId).map((line) => line.label);
  const span = labels.length > 1 ? `[${labels[0]}] 到 [${labels.at(-1)}]` : labels.length ? `[${labels[0]}]` : "这段时间展示的画面";
  return [
    `我刚才没跟上，最近 ${minutes} 分钟说了什么？`,
    `只讲 ${formatChatTime(Math.max(0, toMs - minutes * 60_000))} 到 ${formatChatTime(toMs)} 这段，也就是${span}。更早的发言和纪要只用来弄懂人名、代号和前因，不要写成刚才说的。`,
    "第一行用一句话说现在正在谈什么；再按先后列出说过的要点，每条一行，句末标编号，最多 6 条。",
    "这段时间里定下来的事、改了口的事、点名等谁答复或接手的事要单独说清楚；没有就不提。"
  ].join("\n");
}

/* ---------------- 纪要 → 文本 ---------------- */

const STATUS_LABELS = { todo: "待办", in_progress: "进行中", done: "已完成" };
const plain = (value) => (typeof value === "string" ? value.trim() : "");
const asList = (value) => (Array.isArray(value) ? value : []);

/**
 * 纪要写成带编号引用的纯文本。只取用户看得到的内容，不带内部字段与视觉纪要（与正文重复）。
 * @param {object} summary
 * @param {ReturnType<typeof buildChatLines>} lines 用于把证据段落换成编号
 * @param {number} [maxChars]
 */
export function summaryToChatText(summary, lines = [], maxChars = Infinity) {
  if (!summary || typeof summary !== "object") return "";
  const labels = new Map(lines.map((line) => [line.segmentId, line.label]));
  const byTime = new Map();
  for (const line of lines) if (!byTime.has(line.startMs)) byTime.set(line.startMs, line.label);
  const cite = (id) => (labels.has(id) ? ` [${labels.get(id)}]` : "");
  const decisionSources = new Map(asList(summary.decisionEvidence).map((pair) => [pair?.text, pair?.segmentId]));
  const pageSources = new Map(asList(summary.pageEvidence).map((pair) => [pair?.text, pair?.pageId]));
  const citePage = (item) => cite(pageSources.get(item));
  const blocks = [];
  const section = (title, items) => {
    const rows = items.filter(Boolean);
    if (rows.length) blocks.push(`${title}：\n${rows.map((row) => `- ${row}`).join("\n")}`);
  };
  if (plain(summary.overview)) blocks.push(`概览：${plain(summary.overview)}`);
  section("关键结论", asList(summary.keyPoints).map((item, index) => {
    if (!plain(item)) return "";
    const headline = plain(summary.keyPointHeadlines?.[index]);
    const label = byTime.get(summary.keyPointTimes?.[index]);
    return `${headline ? `${headline}：` : ""}${plain(item)}${citePage(item) || (label ? ` [${label}]` : "")}`;
  }));
  section("决定", asList(summary.decisions).map((item) => plain(item) && `${plain(item)}${cite(decisionSources.get(item))}`));
  section("行动项", asList(summary.actionItems).map((item) => plain(item?.title)
    && `${plain(item.title)}（负责人：${plain(item.owner) || "待确认"}；期限：${plain(item.dueDate) || "待确认"}；${STATUS_LABELS[item.done ? "done" : item.status] ?? "待办"}）${cite(item.evidenceSegmentIds?.[0])}`));
  const withPage = (item) => plain(item) && `${plain(item)}${citePage(item)}`;
  section("未决问题", asList(summary.openQuestions).map(withPage));
  section("风险", asList(summary.risks).map(withPage));
  section("下一步", asList(summary.nextSteps).map(withPage));
  section("上次遗留", asList(summary.carriedOver).map((item) => plain(item?.text)
    && `${plain(item.text)}（${carriedOverLabel(item)}）${cite(item.evidenceSegmentId)}`));
  for (const topic of asList(summary.discussionSections)) {
    section(`议题「${plain(topic?.title)}」`, [
      ...asList(topic?.points).map((point) => {
        const body = [plain(point?.heading), plain(point?.text)].filter(Boolean).join("：");
        return body && `${body}${cite(point.evidenceSegmentId)}`;
      }),
      ...asList(topic?.table?.rows).map((row) => asList(row).map(plain).filter(Boolean).join(" / "))
    ]);
  }
  const text = blocks.join("\n");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 12))}\n（纪要已截断）` : text;
}

/* ---------------- 引用解析 ---------------- */

const BRACKET_PATTERN = /[[［【]([^[\]［］【】\n]{1,120})[\]］】]/g;
const SEGMENT_REF = /^((?:M\d+-)?[SP]\d+)(?:[-–~至](?:M\d+-)?[SP]?\d+)?$/i;
const MEETING_REF = /^M\d+$/i;
const TIME_REF = /^\d{1,2}:\d{2}(?::\d{2})?$/;

/** 括号里的内容是不是引用；不是就返回 null，原文保持不动。 */
function parseReference(content) {
  const tokens = content.trim().split(/[\s,，、;；]+/).filter(Boolean);
  if (!tokens.length) return null;
  const segments = [];
  const times = [];
  for (const token of tokens) {
    const segment = token.match(SEGMENT_REF);
    if (segment) segments.push(segment[1].toUpperCase());
    else if (MEETING_REF.test(token)) segments.push(token.toUpperCase());
    else if (TIME_REF.test(token)) times.push(token);
    else return null;
  }
  // 「S12 03:20」是把整行开头抄了下来，时间只是附带。
  return segments.length ? { kind: "segment", refs: segments } : { kind: "time", refs: times };
}

/**
 * 编号 → 来源。时间戳也收录一份：有的模型仍按旧习惯写 [mm:ss]，
 * 只有正好落在某段开头的才认作引用。
 * @param {ReturnType<typeof buildChatLines>} lines
 * @param {object} [meeting] 跨会议问答时附带的会议信息
 */
export function buildChatSources(lines, meeting) {
  const sources = {};
  for (const line of lines) {
    const source = {
      label: line.label,
      segmentId: line.segmentId,
      ms: line.startMs,
      time: line.time,
      speaker: line.speaker,
      text: line.raw.slice(0, 240),
      ...(line.pageId ? { pageId: line.pageId } : {}),
      ...(meeting ?? {})
    };
    sources[line.label.toUpperCase()] = source;
    if (!meeting && !sources[line.time]) sources[line.time] = source;
  }
  return sources;
}

/**
 * 把回答切成「文字」和「引用」两种片段。
 * 对不上任何段落的编号直接略去（对读者没有意义），对不上的时间戳按普通文字保留。
 * @param {string} text
 * @param {Record<string, object>} sources
 * @returns {Array<{ type: "text", text: string } | { type: "cite", source: object }>}
 */
export function splitChatCitations(text, sources) {
  const parts = [];
  let cursor = 0;
  const pushText = (value) => { if (value) parts.push({ type: "text", text: value }); };
  for (const match of String(text ?? "").matchAll(BRACKET_PATTERN)) {
    const reference = parseReference(match[1]);
    if (!reference) continue;
    const found = [...new Set(reference.refs)].map((ref) => sources[ref]).filter(Boolean);
    if (!found.length && reference.kind === "time") continue;
    pushText(text.slice(cursor, match.index));
    for (const source of found) parts.push({ type: "cite", source });
    cursor = match.index + match[0].length;
  }
  pushText(String(text ?? "").slice(cursor));
  return parts;
}

/** 回答里真正对得上原文的来源，按出现顺序去重。 */
export function citedSources(text, sources) {
  const seen = new Set();
  return splitChatCitations(text, sources).flatMap((part) => {
    if (part.type !== "cite" || seen.has(part.source.label)) return [];
    seen.add(part.source.label);
    return [part.source];
  });
}

/**
 * 把跨会议回答里的编号写成会议名和时间，用于带给下一轮提问。
 * M1、M2 只在一次回答内有效，原样带过去会和新一轮的编号混淆。
 */
export function spellOutCitations(text, sources) {
  return splitChatCitations(text, sources)
    .map((part) => (part.type === "text" ? part.text : `（《${part.source.meetingTitle ?? ""}》${part.source.time ?? ""}）`))
    .join("");
}

/**
 * 跨会议问答的授权按服务地址记录：换了服务要重新询问。
 * 本机服务不会把内容发出这台设备，返回 null 表示不需要询问。
 */
export function libraryConsentKey(profile) {
  if (profile?.transport === "ollama") return null;
  let host = "";
  try { host = new URL(String(profile?.baseUrl ?? "")).host.toLowerCase(); } catch { /* 地址写错时按档案区分 */ }
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)) return null;
  return host || `profile:${profile?.id ?? ""}`;
}

/** 回答里写了、但原文中不存在的编号数量（评测用：衡量编造引用）。 */
export function countInvalidCitations(text, sources) {
  let invalid = 0;
  for (const match of String(text ?? "").matchAll(BRACKET_PATTERN)) {
    for (const ref of parseReference(match[1])?.refs ?? []) if (!sources[ref]) invalid += 1;
  }
  return invalid;
}
