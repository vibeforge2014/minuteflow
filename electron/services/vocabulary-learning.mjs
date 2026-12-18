/**
 * 词汇记忆的学习规则（纯函数，无 Electron 依赖；主进程与浏览器预览共用）。
 *
 * 用户改过的字就是现成的「误听 → 标准」样本。这里只负责两件事：
 *  1. 从一次修改的前后文本里找出改动的词（extractCorrectionPairs）；
 *  2. 判断这一对值不值得记（qualifyCorrection）以及记到第几次才生效（applyObservations）。
 *
 * 学到的东西分两层，门槛不同：
 *  - 词（标准写法）：同一个词被改对两次就记住，不要求两次的误听相同——真实的误听每次都不一样
 *    （TestFlight 会被认成 toast p、21、trust ri）。记住的词只进提示词和同音归位，不会乱改别的字；
 *  - 误听写法（遇到就直接改成标准写法）：必须两次一模一样，而且本身不能是一个正常的词
 *    （西岸 → CI、交易 → ROI 这类一旦照改就会改坏别处，只记词、不记误听）。
 * 「全部替换」和给发言人改名是明确表态，一次生效。
 *
 * 宁可少学也不乱学：只记短的专有名词（人名、产品名、缩写）；整句改写、增删内容、
 * 长短不一的中文改写、代词助词之类的单字改动（他 → 她、的 → 地）一律不记。
 */
import { charToSyllableOptions, levenshteinDistance, syllableSimilarity } from "./phonetic-hotwords.mjs";

/** 手动修改要攒够的次数（词按标准写法累计，误听按一模一样的写法累计）；全部替换与发言人改名一次生效。 */
export const LEARN_THRESHOLD = 2;
/** 每个主题送进识别链路的词数上限（超出时最久没再改到的先让位；词条本身不删）。 */
export const TOPIC_VOCABULARY_LIMIT = 60;

const HANZI = /[㐀-鿿]/;
const HANZI_ONLY = /^[㐀-鿿]+$/;
const LATIN_TOKEN = /[A-Za-z0-9][A-Za-z0-9._+#-]*/y;
/** 词条只允许这些字符：词汇以「标准 = 误听1、误听2」的术语表写法喂回识别链路，不能带分隔符。 */
const WORD_CHARS = /^[\u3400-\u9fffA-Za-z0-9 ._+#-]+$/;
const PLACEHOLDER_NAME = /^(?:我|待识别|远端发言人\s*\d*|未分离|发言人\s*\d*(?:\s*·\s*待校准)?|speaker\s*\d*)$/i;

/** 单字改动落在这些字上时多半是语法或指代修正，不是专有名词。 */
const FUNCTION_CHARS = new Set([..."的地得了着过是在再做作和与及或跟同请让把被给对向从到用叫找问说讲看这那哪个们也都就还又很太最不没有要会能可想去来吧吗呢啊呀嘛哦嗯我你他她它您咱谁啥每各某本该此其之以为而且但如若等于将已曾正才只仅"]);
/** 即使读音对得上也不当术语的日常词。 */
const COMMON_WORDS = new Set([
  "我们", "你们", "他们", "她们", "它们", "这个", "那个", "可以", "没有", "不是", "已经", "就是", "如果", "应该",
  "时候", "然后", "还是", "或者", "其实", "可能", "一下", "一个", "一起", "一些", "一直", "什么", "怎么", "这样",
  "那样", "自己", "大家", "觉得", "知道", "需要", "进行", "完成", "开始", "主要", "目前", "现在", "今天", "明天",
  "昨天", "后天", "问题", "工作", "比较", "非常", "这边", "那边", "里面", "这里", "那里", "通过", "因为", "所以",
  "但是", "会议", "讨论", "同步", "计划", "方案", "优化", "进展", "确认", "处理", "安排", "目标", "内容", "情况",
  "本周", "上周", "下周", "这周", "本月", "上月", "下月", "上午", "下午", "晚上", "早上", "今年", "明年", "去年",
  "之前", "之后", "以前", "以后", "左右", "大概", "大约", "不过", "而且", "虽然", "只是", "只有", "还有", "所有"
]);
const COMMON_LATIN = new Set([
  "the", "and", "for", "with", "from", "this", "that", "have", "will", "about", "ok", "okay", "yes", "no",
  "is", "are", "was", "to", "of", "in", "on", "at", "it", "we", "you", "they", "a", "an", "or", "not"
]);

const hanziCount = (text) => [...text].filter((ch) => HANZI.test(ch)).length;
const normalizeSpaces = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** 把文本切成比对单位：汉字逐字、英文数字整词、空白与标点各自成块。 */
function tokenize(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    LATIN_TOKEN.lastIndex = index;
    const latin = LATIN_TOKEN.exec(text);
    if (latin) {
      tokens.push({ text: latin[0], start: index, end: index + latin[0].length, kind: "latin" });
      index += latin[0].length;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(index));
    const kind = HANZI.test(ch) ? "hanzi" : /\s/.test(ch) ? "space" : "punct";
    tokens.push({ text: ch, start: index, end: index + ch.length, kind });
    index += ch.length;
  }
  return tokens;
}

/** 最长公共子序列比对，返回成对的改动区间（before / after 的 token 下标，左闭右开）。 */
function diffTokens(before, after) {
  const rows = before.length;
  const cols = after.length;
  const table = Array.from({ length: rows + 1 }, () => new Uint16Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i][j] = before[i].text === after[j].text
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  let open = null;
  const close = () => { if (open) { hunks.push(open); open = null; } };
  while (i < rows || j < cols) {
    if (i < rows && j < cols && before[i].text === after[j].text) {
      close();
      i += 1;
      j += 1;
      continue;
    }
    open ??= { beforeStart: i, beforeEnd: i, afterStart: j, afterEnd: j };
    if (j < cols && (i >= rows || table[i][j + 1] >= table[i + 1][j])) {
      j += 1;
      open.afterEnd = j;
    } else {
      i += 1;
      open.beforeEnd = i;
    }
  }
  close();
  return hunks;
}

/** 只隔着空白（英文多词术语）或一个汉字（多字词中间碰巧没错的字）的改动并成一处。 */
function mergeNearbyHunks(hunks, after) {
  const merged = [];
  for (const hunk of hunks) {
    const previous = merged[merged.length - 1];
    const gap = previous ? after.slice(previous.afterEnd, hunk.afterStart) : null;
    const joinable = gap && gap.length <= 1 && gap.every((token) => token.kind === "space" || token.kind === "hanzi");
    if (joinable) {
      previous.beforeEnd = hunk.beforeEnd;
      previous.afterEnd = hunk.afterEnd;
    } else {
      merged.push({ ...hunk });
    }
  }
  return merged;
}

let wordSegmenter;
function segmentWords(text) {
  wordSegmenter ??= typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
  if (!wordSegmenter) return [...text].map((ch, index) => ({ segment: ch, index }));
  return [...wordSegmenter.segment(text)].map(({ segment, index }) => ({ segment, index }));
}

/** 紧挨着专名出现、但几乎不会是专名一部分的单字：并词时遇到就停。 */
const ABSORB_STOP = new Set([...FUNCTION_CHARS, ..."由周年月日号点时分秒带陪帮替等至比按据经因当使令派约见听读写查改加减第"]);
const isLooseHanzi = (word) => Boolean(word) && HANZI_ONLY.test(word.segment) && [...word.segment].length === 1 && !ABSORB_STOP.has(word.segment);
/** 并词后的字数上限：人名两三个字，术语多为四个字。 */
const ABSORB_LIMIT = 4;

/**
 * 把改动扩到词的边界。分词器不认识专名时会把它切成一串单字（飞|书|妙|记、张三|丰），
 * 所以把紧挨着的单字并进来；已知的人名和术语优先整体锚定。
 * 返回在 after 文本里向左、向右各多带了几个字符（这些字符前后文本相同）。
 */
function expandToWord(afterText, start, end, knownTerms) {
  for (const term of knownTerms) {
    let from = afterText.indexOf(term);
    while (from !== -1) {
      const to = from + term.length;
      if (from <= start && to >= end) return { left: start - from, right: to - end };
      from = afterText.indexOf(term, from + 1);
    }
  }
  if (!HANZI.test(afterText.slice(start, end))) return { left: 0, right: 0 };
  const words = segmentWords(afterText);
  const first = words.findIndex((word) => word.index + word.segment.length > start);
  if (first < 0) return { left: 0, right: 0 };
  let last = first;
  while (last + 1 < words.length && words[last + 1].index < end) last += 1;
  // 改动落在一个汉字词中间时先补齐这个词。
  let from = HANZI_ONLY.test(words[first].segment) ? Math.min(start, words[first].index) : start;
  let to = HANZI_ONLY.test(words[last].segment) ? Math.max(end, words[last].index + words[last].segment.length) : end;
  const count = () => hanziCount(afterText.slice(from, to));
  let left = first - 1;
  let right = last + 1;
  // 分词器认得的词（苏州）已经是完整的词；只有被切成单字的才需要向两边并。
  const unrecognized = words.slice(first, last + 1).every((word) => [...word.segment].length === 1);
  while (unrecognized && count() < ABSORB_LIMIT && isLooseHanzi(words[left]) && words[left].index + words[left].segment.length === from) {
    from = words[left].index;
    left -= 1;
  }
  while (unrecognized && count() < ABSORB_LIMIT && isLooseHanzi(words[right]) && words[right].index === to) {
    to += words[right].segment.length;
    right += 1;
  }
  // 只改了一个字、旁边又没有单字可并时，带上左边紧挨着的短词（张三|丰）。
  const neighbor = words[left];
  if (count() < 2 && neighbor && neighbor.index + neighbor.segment.length === from
    && HANZI_ONLY.test(neighbor.segment) && [...neighbor.segment].length <= 2
    && !COMMON_WORDS.has(neighbor.segment)) {
    from = neighbor.index;
  }
  return { left: start - from, right: to - end };
}

/**
 * 从一次修改的前后文本里找出改动的词。
 * @param {string} before 修改前
 * @param {string} after 修改后
 * @param {{ knownTerms?: string[] }} [options] 已知的人名与术语，用来确定词的边界
 * @returns {Array<{ wrong: string, right: string }>}
 */
export function extractCorrectionPairs(before, after, { knownTerms = [] } = {}) {
  const source = String(before ?? "");
  const target = String(after ?? "");
  if (!source.trim() || !target.trim() || source === target) return [];
  const beforeTokens = tokenize(source);
  const afterTokens = tokenize(target);
  if (beforeTokens.length > 800 || afterTokens.length > 800) return [];
  const hunks = mergeNearbyHunks(diffTokens(beforeTokens, afterTokens), afterTokens);
  // 改动太散或太多说明是在改写内容，不是在纠正听错的词。
  const changed = hunks.reduce((sum, hunk) => sum + Math.max(hunk.beforeEnd - hunk.beforeStart, hunk.afterEnd - hunk.afterStart), 0);
  if (hunks.length > 4 || changed > Math.max(8, afterTokens.length * 0.4)) return [];
  const terms = [...new Set(knownTerms.map((term) => normalizeSpaces(term)).filter((term) => term.length >= 2))]
    .sort((left, right) => right.length - left.length);
  const pairs = [];
  for (const hunk of hunks) {
    // 纯插入、纯删除是在增删内容。
    if (hunk.beforeEnd === hunk.beforeStart || hunk.afterEnd === hunk.afterStart) continue;
    const beforeStart = beforeTokens[hunk.beforeStart].start;
    const beforeEnd = beforeTokens[hunk.beforeEnd - 1].end;
    const afterStart = afterTokens[hunk.afterStart].start;
    const afterEnd = afterTokens[hunk.afterEnd - 1].end;
    const { left, right } = expandToWord(target, afterStart, afterEnd, terms);
    // 多带的字符前后文本必须一致，否则就不是同一个词的上下文。
    if (target.slice(afterStart - left, afterStart) !== source.slice(beforeStart - left, beforeStart)) continue;
    if (target.slice(afterEnd, afterEnd + right) !== source.slice(beforeEnd, beforeEnd + right)) continue;
    const wrong = normalizeSpaces(source.slice(beforeStart - left, beforeEnd + right));
    const fixed = normalizeSpaces(target.slice(afterStart - left, afterEnd + right));
    const minimalWrong = source.slice(beforeStart, beforeEnd);
    const minimalRight = target.slice(afterStart, afterEnd);
    if ([...minimalWrong, ...minimalRight].every((ch) => FUNCTION_CHARS.has(ch))) continue;
    if (wrong && fixed && wrong !== fixed) pairs.push({ wrong, right: fixed });
  }
  return pairs;
}

/** 逐字读音相似度的平均值与最小值；任一字没有读音时返回 null。 */
function phoneticAgreement(left, right) {
  const a = [...left];
  const b = [...right];
  if (a.length !== b.length) return null;
  let total = 0;
  let lowest = 1;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] === b[index]) { total += 1; continue; }
    const optionsA = charToSyllableOptions(a[index]);
    const optionsB = charToSyllableOptions(b[index]);
    if (!optionsA || !optionsB) return null;
    let best = 0;
    for (const x of optionsA) for (const y of optionsB) best = Math.max(best, syllableSimilarity(x, y));
    total += best;
    lowest = Math.min(lowest, best);
  }
  return { average: total / a.length, lowest };
}

/** 标准写法像不像一个短的专有名词。 */
function qualifyTerm(term) {
  if (!term || term.length > 32 || !WORD_CHARS.test(term) || /^\d+$/.test(term)) return false;
  if (HANZI_ONLY.test(term)) {
    const count = hanziCount(term);
    return count >= 2 && count <= 8 && !COMMON_WORDS.has(term);
  }
  // 中英混写的代号（B站、4A 景区）：至少带一个字母或数字。
  if (HANZI.test(term)) return /[A-Za-z0-9]/.test(term) && term.length <= 12;
  // 纯英文：要有大写字母或数字（产品名、缩写），小写普通词多半是语法修正。
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._+#-]*$/.test(term) || term.split(" ").length > 3 || term.length < 2) return false;
  return /[A-Z0-9]/.test(term) && !COMMON_LATIN.has(term.toLowerCase());
}

/** 分词器把它当成一个完整的词（词典里有）：这样的写法在别处也会正常出现，不能照改。 */
function isDictionaryWord(text) {
  const words = segmentWords(text);
  return words.length === 1 && [...text].length >= 2;
}

/**
 * 误听写法能不能做确定替换（遇到就改）。标准写法此时已经确认是专名。
 * 能照改的只有两类：一看就不是正常词的（密尼特弗洛、万维网RTC、p 一），和只差一两个字母的英文（ROID → ROI）。
 */
function aliasIsSafe(misheard, term) {
  const compact = misheard.replace(/\s+/g, "");
  if (compact.length < 2 || COMMON_WORDS.has(misheard) || COMMON_LATIN.has(misheard.toLowerCase())) return false;
  if (HANZI_ONLY.test(compact)) return [...compact].length >= 3 && !isDictionaryWord(compact);
  if (HANZI.test(compact)) return true;
  // 纯英文数字：只差一两个字母才算；School → SKU、Test Freak → TestFlight 是听成了别的词，每次都不一样。
  const target = term.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  const source = compact.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (!target || !source || !/[A-Za-z]/.test(source)) return false;
  const distance = levenshteinDistance(source, target);
  return distance <= 2 && 1 - distance / Math.max(source.length, target.length) >= 0.6;
}

/**
 * 判断一对「误听 → 标准」值不值得记，返回规范化后的词条或 null。
 * 返回的 wrong 为空表示只记这个词本身：没有误听写法（发言人姓名），或误听写法不能照改。
 */
export function qualifyCorrection({ wrong = "", right = "" } = {}) {
  const term = normalizeSpaces(right);
  const misheard = normalizeSpaces(wrong);
  if (!qualifyTerm(term) || PLACEHOLDER_NAME.test(term)) return null;
  if (!misheard) return { term, wrong: "" };
  if (misheard === term || misheard.length > 32 || !WORD_CHARS.test(misheard)) return null;
  if (HANZI_ONLY.test(term) && HANZI_ONLY.test(misheard)) {
    // 中文改中文：听错不会改变字数，长短不一的是在改写内容（第三季度 → 年度）。
    const agreement = phoneticAgreement(misheard, term);
    if (!agreement) return null;
    // 读音对得上：记下误听写法（黎明 → 李明）。
    if (agreement.average >= 0.8 && agreement.lowest >= 0.5) return { term, wrong: COMMON_WORDS.has(misheard) ? "" : misheard };
    // 读音对不上（有一 → 抖音、您要 → 李娜）：可能听得很偏，也可能是改了意思。只给这个词记一次，
    // 并且词本身不能像一句日常话（她说后天）。
    const chars = [...term];
    if (FUNCTION_CHARS.has(chars[0]) || FUNCTION_CHARS.has(chars[chars.length - 1])) return null;
    if ([...COMMON_WORDS].some((word) => term.includes(word))) return null;
    return { term, wrong: "" };
  }
  // 只差大小写与空格的写法热词归位本来就会处理，不占词条。
  if (misheard.replace(/\s+/g, "").toLowerCase() === term.replace(/\s+/g, "").toLowerCase()) return { term, wrong: "" };
  // 跨文字（密尼特弗洛 → MinuteFlow）或英文改英文（Periformer → Paraformer）。
  return { term, wrong: aliasIsSafe(misheard, term) ? misheard : "" };
}

const entryKey = (entry) => `${entry.term}\u0000${entry.wrong}`;

/**
 * 把一批观察记进词表。
 *
 * 词条 (term, wrong) 的 active 含义：wrong 非空时是「这个误听写法照改」，wrong 为空时是「这个词已记住」。
 * 一个词只要有任何一条 active 就算记住了；误听各不相同但加起来够次数时，由 (term, "") 这条来标记。
 *
 * @param {Array<{ term: string, wrong: string, count: number, active: boolean }>} entries 相关的现有词条（至少包含本次涉及的词的全部词条）
 * @param {Array<{ term: string, wrong: string }>} observations 本次修改里合格的词条
 * @param {{ explicit?: boolean }} [options] explicit 为真时一次生效（全部替换、发言人改名）
 * @returns {{ entries: typeof entries, learned: typeof entries }} learned 是这次刚生效的词条
 */
export function applyObservations(entries, observations, { explicit = false } = {}) {
  const next = new Map(entries.map((entry) => [entryKey(entry), { ...entry }]));
  const learned = [];
  const touched = new Set();
  for (const observation of observations) {
    const key = entryKey(observation);
    const existing = next.get(key) ?? { term: observation.term, wrong: observation.wrong, count: 0, active: false };
    existing.count += 1;
    if (!existing.active && (explicit || existing.count >= LEARN_THRESHOLD)) {
      existing.active = true;
      learned.push(existing);
    }
    next.set(key, existing);
    touched.add(observation.term);
  }
  for (const term of touched) {
    const group = [...next.values()].filter((entry) => entry.term === term);
    if (group.some((entry) => entry.active)) continue;
    if (group.reduce((total, entry) => total + entry.count, 0) < LEARN_THRESHOLD) continue;
    const marker = next.get(entryKey({ term, wrong: "" })) ?? { term, wrong: "", count: 0, active: false };
    marker.active = true;
    next.set(entryKey(marker), marker);
    learned.push(marker);
  }
  return { entries: [...next.values()], learned };
}

/** 生效的词条合并成术语表写法（「标准 = 误听1、误听2」），供热词提取直接复用。 */
export function vocabularyToGlossary(entries) {
  const byTerm = new Map();
  for (const entry of entries) {
    if (!entry.active) continue;
    const aliases = byTerm.get(entry.term) ?? [];
    if (entry.wrong) aliases.push(entry.wrong);
    byTerm.set(entry.term, aliases);
  }
  return [...byTerm.entries()].map(([term, aliases]) => (aliases.length ? `${term} = ${[...new Set(aliases)].join("、")}` : term));
}
