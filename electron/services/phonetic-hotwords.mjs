/**
 * 中文拼音 + 模糊音 + 英文近似拼写热词召回引擎（纯函数，零外部依赖）。
 *
 * 用于在受控 LLM 语义校对前，扫描当前滑窗的原始转写文本，自动找出与热词库读音高度相近的
 * 疑似误听片段（无需用户提前穷举每一种错别字别名），例如：
 * - 完全同音：精分→经分、尔开→二开、移体机→一体机、吴感→无感
 * - 模糊音/平翘舌/前后鼻音：现场→信产、参数→产数、山同步→三同步、只能提→智能体
 * - 数字/字母混合口语读法：私诶/四A→4A、尔加尔/二加二→2+2、五记→5G
 * - 英文拼写与大小写偏差：deepseek→DeepSeek、Wisper→Whisper、k8s→K8s
 *
 * 召回结果仅作为「疑似误听提示」连同段落 ID 送入 LLM，由大模型结合前后文语义最终裁决。
 */
import { PINYIN_SYLLABLE_CHARS, POLYPHONE_SYLLABLES } from "../../shared/pinyin-table.mjs";

const HANZI_PINYIN_MAP = new Map();
for (const [syllable, chars] of Object.entries(PINYIN_SYLLABLE_CHARS)) {
  for (const ch of chars) {
    const existing = HANZI_PINYIN_MAP.get(ch);
    if (!existing) {
      HANZI_PINYIN_MAP.set(ch, [syllable]);
    } else if (!existing.includes(syllable)) {
      existing.push(syllable);
    }
  }
}
for (const [ch, extraSyllables] of Object.entries(POLYPHONE_SYLLABLES)) {
  const existing = HANZI_PINYIN_MAP.get(ch) ?? [];
  for (const syl of extraSyllables) {
    if (!existing.includes(syl)) existing.push(syl);
  }
  HANZI_PINYIN_MAP.set(ch, existing);
}

const DIGIT_SYLLABLES = {
  "0": ["ling"],
  "1": ["yi", "yao"],
  "2": ["er", "liang"],
  "3": ["san"],
  "4": ["si"],
  "5": ["wu"],
  "6": ["liu"],
  "7": ["qi"],
  "8": ["ba"],
  "9": ["jiu"],
  "+": ["jia"]
};

const LETTER_SYLLABLES = {
  a: ["ei", "a"],
  b: ["bi"],
  c: ["xi", "si"],
  d: ["di"],
  e: ["yi"],
  g: ["ji"],
  i: ["ai"],
  j: ["jie"],
  k: ["kei"],
  n: ["en"],
  o: ["ou"],
  p: ["pi"],
  q: ["qiu"],
  s: ["si"],
  t: ["ti"],
  u: ["you"],
  v: ["wei"],
  y: ["wai"],
  z: ["zi"]
};

/** 极高频虚词/日常双字词，避免对普通虚词产生过多无效模糊音噪音（精确匹配用户显式别名不在此限）。 */
const COMMON_STOP_BIGRAMS = new Set([
  "我们", "你们", "他们", "她们", "因为", "所以", "但是", "这个", "那个", "可以",
  "没有", "不是", "已经", "就是", "如果", "应该", "时候", "然后", "还是", "或者",
  "其实", "可能", "一下", "一个", "一起", "一些", "一直", "什么", "怎么", "这样",
  "那样", "自己", "大家", "觉得", "知道", "不会", "不能", "需要", "进行", "完成",
  "开始", "主要", "目前", "现在", "今天", "明天", "昨天", "今年", "去年", "问题",
  "工作", "比较", "非常", "一下", "这边", "那边", "里面", "外面", "上面", "下面",
  "前面", "后面", "这里", "那里", "多少", "关于", "对于", "通过", "根据", "包括"
]);

const HANZI_CHAR = /^[\u4e00-\u9fff]$/;
const PHONETIC_RUN_PATTERN = /[\u4e00-\u9fff0-9+]+(?:[A-Za-z][\u4e00-\u9fff0-9+]*)*/g;
const LATIN_WORD_PATTERN = /\b[A-Za-z][A-Za-z0-9._+-]{1,31}\b/g;

/** 查询单个汉字的普通话拼音列表（不含声调，支持常见多音字）。 */
export function hanziToPinyin(char) {
  return HANZI_PINYIN_MAP.get(char) ?? [];
}

/**
 * 模糊音归一：合并中文语音识别最高频的混淆维度：
 * - 平翘舌：zh→z, ch→c, sh→s
 * - 鼻边音：l→n
 * - 前后鼻音：ing→in, eng→en, ang→an
 * - ü/u 混用：v→u
 */
export function normalizeFuzzySyllable(syllable) {
  let s = String(syllable ?? "").toLowerCase().trim();
  if (!s) return "";
  if (s.startsWith("zh")) s = `z${s.slice(2)}`;
  else if (s.startsWith("ch")) s = `c${s.slice(2)}`;
  else if (s.startsWith("sh")) s = `s${s.slice(2)}`;
  else if (s.startsWith("l")) s = `n${s.slice(1)}`;
  s = s.replace(/v/g, "u");
  if (s.endsWith("ing")) s = `${s.slice(0, -3)}in`;
  else if (s.endsWith("eng")) s = `${s.slice(0, -3)}en`;
  else if (s.endsWith("ang")) s = `${s.slice(0, -3)}an`;
  return s;
}

function splitInitialFinal(syl) {
  if (!syl) return ["", ""];
  const initial = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])/.exec(syl)?.[0] ?? "";
  return [initial, syl.slice(initial.length)];
}

/** 计算两个短字符串（音节或英文词）的编辑距离。 */
export function levenshteinDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

const similarityCache = new Map();

/** 中文语音识别中真正容易混淆的声母组（同组声母 + 同韵母才算近音，避免 t↔z 等无关声母误召回）。 */
const CONFUSABLE_INITIAL_GROUPS = [
  ["b", "p"],
  ["d", "t"],
  ["g", "k"],
  ["j", "q", "x"],
  ["z", "c", "s"],
  ["f", "h"],
  ["n", "r"],
  ["y", "r"]
];

/** 中文语音识别中容易混淆的韵母组（同声母 + 同组韵母才算近音，避免 i↔ie 等明显不同元音误召回）。 */
const CONFUSABLE_FINAL_GROUPS = [
  ["in", "ian"],
  ["an", "en"],
  ["an", "ian"],
  ["un", "ong", "iong"],
  ["ei", "ai"],
  ["ou", "ao"],
  ["u", "ou"],
  ["uan", "uang", "an"]
];

function inSameGroup(a, b, groups) {
  if (!a || !b || a === b) return false;
  return groups.some((group) => group.includes(a) && group.includes(b));
}

/** 计算两个拼音音节之间的听觉相似度（0~1）。 */
export function syllableSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1.0;
  const key = a < b ? `${a}|${b}` : `${b}|${a}`;
  const cached = similarityCache.get(key);
  if (cached !== undefined) return cached;

  let score = 0;
  const fa = normalizeFuzzySyllable(a);
  const fb = normalizeFuzzySyllable(b);
  if (fa === fb) {
    score = 0.92;
  } else {
    const [ia, ra] = splitInitialFinal(fa);
    const [ib, rb] = splitInitialFinal(fb);
    if (ia === ib && inSameGroup(ra, rb, CONFUSABLE_FINAL_GROUPS)) {
      // 同声母 + 近音韵母（如 xin↔xian、yun↔yong、ei↔ai）
      score = 0.80;
    } else if (ra && ra === rb && inSameGroup(ia, ib, CONFUSABLE_INITIAL_GROUPS)) {
      // 同韵母 + 近音声母（如 kai↔gai、ji↔qi/xi、ruan↔luan、shu↔xu）
      score = 0.80;
    }
  }
  if (similarityCache.size < 20_000) similarityCache.set(key, score);
  return score;
}

function bestSyllableOptionSimilarity(optionsA, optionsB) {
  let best = 0;
  for (const a of optionsA) {
    for (const b of optionsB) {
      const sim = syllableSimilarity(a, b);
      if (sim > best) {
        best = sim;
        if (best === 1.0) return 1.0;
      }
    }
  }
  return best;
}

/** 将单个字符（汉字/数字/短代号字母）转为可读音节候选数组；不可转换返回 null。 */
export function charToSyllableOptions(ch, { allowSingleLetter = false } = {}) {
  if (HANZI_CHAR.test(ch)) {
    const py = hanziToPinyin(ch);
    return py.length ? py : null;
  }
  if (ch in DIGIT_SYLLABLES) return DIGIT_SYLLABLES[ch];
  if (allowSingleLetter) {
    const lower = ch.toLowerCase();
    if (lower in LETTER_SYLLABLES) return LETTER_SYLLABLES[lower];
  }
  return null;
}

/**
 * 将一条热词解析为可参与拼音匹配的结构（支持纯中文与短数字字母混合词，如 4A、2+2、5G、二开）。
 * 纯英文长词（如 DeepSeek、Whisper）交给英文拼写匹配通道。
 */
export function buildPhoneticTermSpec(term) {
  const clean = String(term ?? "").trim();
  if (!clean || clean.length < 2 || clean.length > 16) return null;
  const hasHanzi = /[\u4e00-\u9fff]/.test(clean);
  const isShortAlnumCode = !hasHanzi && /^[0-9A-Za-z+]{2,5}$/.test(clean) && /[0-9+]/.test(clean);
  if (!hasHanzi && !isShortAlnumCode) return null;

  const chars = [...clean];
  // 含中文但带长英文片段（如「信产AI平台」超过 8 字）或超长短语不做逐字滑窗
  if (chars.length < 2 || chars.length > 8) return null;

  const syllables = [];
  for (const ch of chars) {
    const opts = charToSyllableOptions(ch, { allowSingleLetter: true });
    if (!opts) return null;
    syllables.push(opts);
  }
  return {
    term: clean,
    lower: clean.toLowerCase(),
    length: syllables.length,
    syllables
  };
}

function isPureLatinHotword(term) {
  const clean = String(term ?? "").trim();
  return clean.length >= 3 && clean.length <= 32 && /^[A-Za-z][A-Za-z0-9._+-]*$/.test(clean);
}

/** 将连续文本片段拆为可做滑窗音节对齐的原子数组。 */
function tokenizePhoneticRun(run) {
  const tokens = [];
  const chars = [...run];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const opts = charToSyllableOptions(ch, { allowSingleLetter: true });
    if (!opts) return [];
    tokens.push({ ch, opts });
  }
  return tokens;
}

function scorePhoneticWindow(runTokens, start, termSpec) {
  let sum = 0;
  let minSim = 1.0;
  let fuzzyExactCount = 0;
  const len = termSpec.length;
  for (let i = 0; i < len; i += 1) {
    const sim = bestSyllableOptionSimilarity(runTokens[start + i].opts, termSpec.syllables[i]);
    if (sim < 0.75) return 0;
    sum += sim;
    if (sim < minSim) minSim = sim;
    if (sim >= 0.90) fuzzyExactCount += 1;
  }
  const avg = sum / len;
  if (len === 2) {
    // 双字词要求至少 1 个音节同音/模糊同音，另一音节至少近音（如 现场↔信产 0.86、参数↔产数 0.92）
    if (avg < 0.85 || fuzzyExactCount < 1) return 0;
    return avg;
  }
  // 3 字及以上要求至少 len-1 个音节同音/模糊同音，避免跨词随机碰撞（如「以直接」误撞「一体机」）
  if (avg < 0.84 || fuzzyExactCount < len - 1) return 0;
  return avg;
}

/**
 * 扫描一组转写段落，找出与热词列表读音或拼写高度相近的疑似误听片段。
 * @param {Array<{id?: string, text?: string}>} segments
 * @param {string[]} hotwords
 * @param {{ maxMatches?: number, maxPerSpan?: number }} [options]
 * @returns {Array<{ span: string, canonical: string, score: number, segmentIds: string[], matchType: "phonetic" | "latin" }>}
 */
export function findPhoneticHotwordMatches(segments = [], hotwords = [], {
  maxMatches = 28,
  maxPerSpan = 2
} = {}) {
  if (!Array.isArray(segments) || !segments.length || !Array.isArray(hotwords) || !hotwords.length) {
    return [];
  }

  const phoneticSpecsByLen = new Map();
  const latinHotwords = [];
  const seenHotwords = new Set();

  hotwords.forEach((raw, priorityIndex) => {
    const term = String(raw ?? "").trim();
    if (!term) return;
    const key = term.toLowerCase();
    if (seenHotwords.has(key)) return;
    seenHotwords.add(key);

    const spec = buildPhoneticTermSpec(term);
    if (spec) {
      spec.priorityIndex = priorityIndex;
      const bucket = phoneticSpecsByLen.get(spec.length) ?? [];
      bucket.push(spec);
      phoneticSpecsByLen.set(spec.length, bucket);
    }
    if (isPureLatinHotword(term)) {
      latinHotwords.push({ term, lower: key, length: term.length, priorityIndex });
    }
  });

  const hits = new Map();
  const recordHit = (span, canonical, score, segmentId, matchType, priorityIndex) => {
    const key = `${span.toLowerCase()}=>${canonical.toLowerCase()}`;
    const existing = hits.get(key);
    if (!existing) {
      hits.set(key, {
        span,
        canonical,
        score,
        segmentIds: segmentId ? [segmentId] : [],
        matchType,
        priorityIndex
      });
      return;
    }
    if (score > existing.score) existing.score = score;
    if (segmentId && !existing.segmentIds.includes(segmentId)) {
      existing.segmentIds.push(segmentId);
    }
  };

  for (const segment of segments) {
    const text = String(segment?.text ?? "");
    if (!text.trim()) continue;
    const segmentId = typeof segment?.id === "string" ? segment.id : "";

    // 1. 中文 & 数字字母混合短词的拼音/模糊音滑窗扫描
    if (phoneticSpecsByLen.size > 0) {
      for (const match of text.matchAll(PHONETIC_RUN_PATTERN)) {
        const run = match[0];
        if (run.length < 2) continue;
        const runTokens = tokenizePhoneticRun(run);
        if (runTokens.length < 2) continue;

        for (const [len, specs] of phoneticSpecsByLen.entries()) {
          if (runTokens.length < len) continue;
          for (let start = 0; start <= runTokens.length - len; start += 1) {
            let span = "";
            for (let k = 0; k < len; k += 1) span += runTokens[start + k].ch;
            if (len === 2 && COMMON_STOP_BIGRAMS.has(span)) continue;
            const spanLower = span.toLowerCase();

            for (const spec of specs) {
              if (spanLower === spec.lower) continue;
              const score = scorePhoneticWindow(runTokens, start, spec);
              if (score > 0) {
                recordHit(span, spec.term, score, segmentId, "phonetic", spec.priorityIndex);
              }
            }
          }
        }
      }
    }

    // 2. 英文/缩写词大小写与近拼写匹配（如 deepseek→DeepSeek、Wisper→Whisper）
    if (latinHotwords.length > 0) {
      for (const match of text.matchAll(LATIN_WORD_PATTERN)) {
        const word = match[0];
        if (word.length < 3) continue;
        const wordLower = word.toLowerCase();
        for (const hw of latinHotwords) {
          if (word === hw.term) continue;
          if (wordLower === hw.lower) {
            // 仅大小写不同（例如 deepseek vs DeepSeek、api vs API）
            recordHit(word, hw.term, 0.96, segmentId, "latin", hw.priorityIndex);
            continue;
          }
          if (Math.abs(word.length - hw.length) > 2) continue;
          const maxDist = hw.length >= 7 ? 2 : hw.length >= 4 ? 1 : 0;
          if (!maxDist) continue;
          const dist = levenshteinDistance(wordLower, hw.lower);
          if (dist > 0 && dist <= maxDist) {
            const score = 1 - dist / Math.max(word.length, hw.length);
            if (score >= 0.72) {
              recordHit(word, hw.term, score, segmentId, "latin", hw.priorityIndex);
            }
          }
        }
      }
    }
  }

  const ranked = [...hits.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.segmentIds.length !== a.segmentIds.length) return b.segmentIds.length - a.segmentIds.length;
    return a.priorityIndex - b.priorityIndex;
  });

  const result = [];
  const perSpanCount = new Map();
  for (const item of ranked) {
    const spanKey = item.span.toLowerCase();
    const used = perSpanCount.get(spanKey) ?? 0;
    if (used >= maxPerSpan) continue;
    perSpanCount.set(spanKey, used + 1);
    result.push({
      span: item.span,
      canonical: item.canonical,
      score: Number(item.score.toFixed(3)),
      segmentIds: item.segmentIds,
      matchType: item.matchType
    });
    if (result.length >= maxMatches) break;
  }
  return result;
}
