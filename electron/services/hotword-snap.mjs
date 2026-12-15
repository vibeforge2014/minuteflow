/**
 * 热词归位（纯函数，无 Electron 依赖）：识别结果里读音或拼写与术语对得上的片段，
 * 直接改成术语的标准写法。
 *
 * 本机 sherpa 引擎（Paraformer / SenseVoice / Parakeet）没有提示词通道，sherpa-onnx 的
 * 解码热词又只支持 transducer 的 modified_beam_search，术语表对它们完全不起作用。
 * 这里在解码结果出口补上这一环，不依赖大模型，现场、导入、评测走同一份规则。
 *
 * 只做拿得准的替换，拿不准的仍留给 AI 校对（transcript-correction.mjs）裁决：
 * - 中文：三字及以上逐字同音或模糊同音（平翘舌、前后鼻音、n/l）；两字必须逐字同音；
 * - 英文：大小写不同、被拆成单个字母（i o s → iOS）、长词的近似拼写；
 * - 片段本身就是另一条术语时不动；
 * - 用户写明或词汇记忆学到的「误听 → 标准」原样照改（读音对不上的也能改，如 密尼特弗洛 → MinuteFlow）。
 */
import { buildPhoneticTermSpec, charToSyllableOptions, levenshteinDistance, syllableSimilarity } from "./phonetic-hotwords.mjs";

const HANZI = /[一-鿿]/;
const LATIN_TERM = /^[A-Za-z][A-Za-z0-9._+-]*(?: [A-Za-z0-9][A-Za-z0-9._+-]*)*$/;
const LATIN_WORD = /[A-Za-z][A-Za-z0-9._+-]*/g;
/** 被引擎拆开的字母串：单个字母之间各隔一个空格，前后不连着别的字母。 */
const SPELLED_LETTERS = /(?<![A-Za-z])[A-Za-z](?: [A-Za-z]){1,11}(?![A-Za-z])/g;
const SPLIT_WORDS = /(?<![A-Za-z0-9])[A-Za-z]{2,}(?: [A-Za-z]{2,}){1,2}(?![A-Za-z0-9])/g;
/** 模糊同音（syllableSimilarity 对平翘舌等归一后相同给 0.92）。 */
const FUZZY_HOMOPHONE = 0.92;
/** 高频双字词：即使同音也不替换，避免把日常用语改成术语。 */
const COMMON_BIGRAMS = new Set([
  "我们", "你们", "他们", "这个", "那个", "可以", "没有", "不是", "已经", "就是", "如果", "应该",
  "时候", "然后", "还是", "或者", "其实", "可能", "一下", "一个", "一起", "一些", "一直", "什么",
  "怎么", "这样", "自己", "大家", "觉得", "知道", "需要", "进行", "完成", "开始", "主要", "目前",
  "现在", "今天", "明天", "问题", "工作", "比较", "非常", "这边", "那边", "里面", "这里", "通过"
]);

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function bestSimilarity(left, right) {
  let best = 0;
  for (const a of left) for (const b of right) best = Math.max(best, syllableSimilarity(a, b));
  return best;
}

/** 近似拼写允许的编辑距离：短词一旦放宽就会撞上别的常用词。 */
function latinDistanceBudget(length) {
  if (length >= 8) return 2;
  if (length >= 6) return 1;
  return 0;
}

function phoneticCandidates(chars, terms, termSet) {
  const options = chars.map((ch) => (HANZI.test(ch) || /[0-9+]/.test(ch) ? charToSyllableOptions(ch) : null));
  const candidates = [];
  for (const term of terms) {
    const spec = HANZI.test(term) ? buildPhoneticTermSpec(term) : null;
    if (!spec) continue;
    const length = spec.length;
    const required = length === 2 ? 1 : FUZZY_HOMOPHONE;
    for (let start = 0; start + length <= chars.length; start += 1) {
      let score = 0;
      let matched = true;
      for (let offset = 0; offset < length; offset += 1) {
        const opts = options[start + offset];
        const similarity = opts ? bestSimilarity(opts, spec.syllables[offset]) : 0;
        if (similarity < required) { matched = false; break; }
        score += similarity;
      }
      if (!matched) continue;
      const span = chars.slice(start, start + length).join("");
      if (span === term || termSet.has(span)) continue;
      if (length === 2 && COMMON_BIGRAMS.has(span)) continue;
      candidates.push({ start, end: start + length, to: term, score: score / length, size: length });
    }
  }
  return candidates;
}

function latinCandidates(text, terms) {
  const latinTerms = terms.filter((term) => LATIN_TERM.test(term) && term.length >= 2);
  if (!latinTerms.length) return [];
  const candidates = [];
  const add = (start, end, to, score) => {
    if (text.slice(start, end) !== to) candidates.push({ start, end, to, score, size: end - start });
  };
  const singleWord = latinTerms.filter((term) => !term.includes(" "));
  const byLower = new Map(singleWord.map((term) => [term.toLowerCase(), term]));
  const compact = new Map(latinTerms.map((term) => [term.replace(/[^A-Za-z0-9]/g, "").toLowerCase(), term]));

  // 多个单词组成的术语：只统一大小写与空白。
  for (const term of latinTerms.filter((item) => item.includes(" "))) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${term.split(" ").map(escapeRegExp).join("\\s+")}(?![A-Za-z0-9])`, "gi");
    for (const match of text.matchAll(pattern)) add(match.index, match.index + match[0].length, term, 1);
  }
  // 拆开的字母：i o s → iOS。
  for (const match of text.matchAll(SPELLED_LETTERS)) {
    const term = compact.get(match[0].replace(/ /g, "").toLowerCase());
    if (term) add(match.index, match.index + match[0].length, term, 1);
  }
  // 一个词被拆成两三截：deep seek → DeepSeek。
  for (const match of text.matchAll(SPLIT_WORDS)) {
    const term = compact.get(match[0].replace(/ /g, "").toLowerCase());
    if (term && !term.includes(" ") && term.length >= 5) add(match.index, match.index + match[0].length, term, 1);
  }
  for (const match of text.matchAll(LATIN_WORD)) {
    const word = match[0];
    const lower = word.toLowerCase();
    const exact = byLower.get(lower);
    if (exact) {
      add(match.index, match.index + word.length, exact, 1);
      continue;
    }
    let best = null;
    for (const term of singleWord) {
      const budget = latinDistanceBudget(term.length);
      if (!budget || Math.abs(word.length - term.length) > budget) continue;
      const distance = levenshteinDistance(lower, term.toLowerCase());
      if (distance <= budget && (!best || distance < best.distance)) best = { term, distance };
    }
    if (best) add(match.index, match.index + word.length, best.term, 1 - best.distance / Math.max(word.length, best.term.length));
  }
  return candidates;
}

/** 误听写法原样出现时改成标准写法：英文不分大小写且要落在词边界上，中文按原串匹配。 */
function aliasCandidates(text, aliases, termSet) {
  const candidates = [];
  const seen = new Set();
  for (const alias of aliases) {
    const from = String(alias?.from ?? "").trim();
    const to = String(alias?.to ?? "").trim();
    if (from.length < 2 || !to || from === to || seen.has(from) || termSet.has(from) || COMMON_BIGRAMS.has(from)) continue;
    seen.add(from);
    const body = from.split(/\s+/).map(escapeRegExp).join("\\s+");
    const pattern = /^[A-Za-z0-9]/.test(from) || /[A-Za-z0-9]$/.test(from)
      ? new RegExp(`${/^[A-Za-z0-9]/.test(from) ? "(?<![A-Za-z0-9])" : ""}${body}${/[A-Za-z0-9]$/.test(from) ? "(?![A-Za-z0-9])" : ""}`, "gi")
      : new RegExp(body, "g");
    for (const match of text.matchAll(pattern)) {
      if (match[0] !== to) candidates.push({ start: match.index, end: match.index + match[0].length, to, score: 2, size: match[0].length });
    }
  }
  return candidates;
}

/**
 * @param {string} text 识别结果
 * @param {string[]} hotwords 术语的标准写法（已剥离别名）
 * @param {Array<{from: string, to: string}>} [aliases] 确定的「误听 → 标准」替换
 * @returns {{text: string, replacements: Array<{from: string, to: string}>}}
 */
export function snapHotwords(text, hotwords = [], aliases = []) {
  const source = String(text ?? "");
  const terms = [...new Set((Array.isArray(hotwords) ? hotwords : []).map((term) => String(term ?? "").trim()).filter(Boolean))];
  const fixed = Array.isArray(aliases) ? aliases : [];
  if (!source.trim() || (!terms.length && !fixed.length)) return { text: source, replacements: [] };

  // 中文按字符滑窗，英文按原串匹配；两者统一成 UTF-16 下标后一起去重叠。
  const chars = [...source];
  const offsets = [];
  let cursor = 0;
  for (const ch of chars) { offsets.push(cursor); cursor += ch.length; }
  offsets.push(cursor);
  const candidates = [
    ...phoneticCandidates(chars, terms, new Set(terms)).map((item) => ({ ...item, start: offsets[item.start], end: offsets[item.end] })),
    ...latinCandidates(source, terms),
    ...aliasCandidates(source, fixed, new Set(terms))
  ].sort((left, right) => right.size - left.size || right.score - left.score || left.start - right.start);

  const chosen = [];
  for (const candidate of candidates) {
    if (chosen.every((item) => candidate.end <= item.start || candidate.start >= item.end)) chosen.push(candidate);
  }
  if (!chosen.length) return { text: source, replacements: [] };
  chosen.sort((left, right) => left.start - right.start);
  let result = "";
  let position = 0;
  const replacements = [];
  for (const item of chosen) {
    result += source.slice(position, item.start) + item.to;
    replacements.push({ from: source.slice(item.start, item.end), to: item.to });
    position = item.end;
  }
  return { text: result + source.slice(position), replacements };
}

/** 对识别结果整体归位：正文与逐段文字一起改，其余字段原样保留。 */
export function snapTranscriptionResult(result, hotwords = [], aliases = []) {
  if (!result || (!hotwords?.length && !aliases?.length)) return result;
  const snapped = snapHotwords(result.text, hotwords, aliases);
  const segments = Array.isArray(result.segments)
    ? result.segments.map((segment) => ({ ...segment, text: snapHotwords(segment.text, hotwords, aliases).text }))
    : result.segments;
  return { ...result, text: snapped.text, ...(segments ? { segments } : {}) };
}
