/**
 * 转写准确度评测指标（纯函数，无 Electron 依赖，供 scripts/asr-eval 与 vitest 共用）。
 *
 * 三个指标都先做同一份文本归一，再比较：
 *   1. 混合错误率 MER：中文按字、英文按词、数字按整数/小数/百分比计一个单元，
 *      用编辑距离算 (替换 + 删除 + 插入) / 参考单元数。中英混说会议用字错误率（CER）
 *      会把一个英文词拆成多个字母、放大误差，所以用业界常用的 MER 口径。
 *   2. 专名 F1：参考稿里出现的术语（人名、产品名、缩写）有没有被认对。
 *      会议纪要最怕的不是虚词错，而是「DeepSeek」被听成「迪普西克」。
 *   3. 数字召回：金额、比例、日期等数值单元有没有保真。
 *
 * 归一规则：简繁统一、全角转半角、英文小写、去标点空白，中文数字转阿拉伯数字
 * （「百分之三十」=「30%」、「三点五」=「3.5」），避免把写法差异算成识别错误。
 */
import { simplifyChinese } from "./chinese.mjs";
import { normalizeChineseNumber } from "./transcript-correction.mjs";

const CN_NUMERAL_CHARS = "零〇一二两三四五六七八九十百千万亿";
const CN_DIGIT_CHARS = "零〇一二两三四五六七八九";
const CN_NUMBER_RUN = new RegExp(`[${CN_NUMERAL_CHARS}]+(?:点[${CN_DIGIT_CHARS}]+)?`, "g");
const CN_PERCENT = new RegExp(`百分之([${CN_NUMERAL_CHARS}]+(?:点[${CN_DIGIT_CHARS}]+)?|\\d+(?:\\.\\d+)?)`, "g");
const TOKEN_PATTERN = /\d+(?:\.\d+)?%?|[a-z]+(?:'[a-z]+)?|\p{Script=Han}/gu;

/** 中文数字串（可带「点」小数）转阿拉伯数字；不像数字的串原样返回。 */
function chineseRunToArabic(run) {
  const [integer, fraction] = run.split("点");
  // 数量只能以基本数字或「十」开头：「万一」「千万」「百万」这类串原样保留。
  if (!new RegExp(`^[${CN_DIGIT_CHARS}十]`).test(integer)) return run;
  const whole = normalizeChineseNumber(integer);
  if (!/^\d+$/.test(whole)) return run;
  if (fraction === undefined) return whole;
  const digits = [...fraction].map((char) => CN_DIGIT_CHARS.indexOf(char) >= 0 ? normalizeChineseNumber(char) : "").join("");
  return digits ? `${whole}.${digits}` : whole;
}

/** 评测用文本归一（见文件头规则）。 */
export function normalizeForEval(text) {
  let value = simplifyChinese(String(text ?? "")).normalize("NFKC").toLowerCase();
  value = value.replace(/[’‘`]/g, "'").replace(/(\d),(?=\d{3}\b)/g, "$1");
  value = value.replace(CN_PERCENT, (_, amount) => `${/^\d/.test(amount) ? amount : chineseRunToArabic(amount)}%`);
  value = value.replace(CN_NUMBER_RUN, (run) => {
    // 单独的「一」多是「一起 / 一下 / 一个」里的量词或副词，两边写法通常一致，不转。
    if (run === "一") return run;
    return chineseRunToArabic(run);
  });
  // 「1万」「3.5亿」与「10000」「350000000」视为同一个数。
  value = value.replace(/(\d+(?:\.\d+)?)([万亿])/g, (_, amount, unit) => {
    const scaled = Number(amount) * (unit === "万" ? 10_000 : 100_000_000);
    return Number.isFinite(scaled) ? String(Math.round(scaled * 1e6) / 1e6) : `${amount}${unit}`;
  });
  return value;
}

/** 归一后切成评测单元：汉字逐字，英文逐词，数字整体。 */
export function tokenizeForEval(text) {
  return normalizeForEval(text).match(TOKEN_PATTERN) ?? [];
}

const isLatin = (token) => /^[a-z]/.test(token) || /^\d/.test(token);

/** 把单元拼回可读文本：汉字直接相连，英文/数字之间留空格。 */
export function joinTokens(tokens) {
  let output = "";
  tokens.forEach((token, index) => {
    if (index > 0 && isLatin(token) && isLatin(tokens[index - 1])) output += " ";
    output += token;
  });
  return output;
}

const OP_MATCH = 0;
const OP_SUB = 1;
const OP_DEL = 2;
const OP_INS = 3;

/**
 * 带状编辑距离对齐。短文本（带宽覆盖全部）时与完整 DP 等价；
 * 一小时会议的上万字参考稿只在对角线附近 ±bandWidth 内搜索，内存保持在几十 MB。
 * @returns {Array<{op: "match"|"sub"|"del"|"ins", ref?: string, hyp?: string}>}
 */
export function alignTokens(ref, hyp, { bandWidth = 1500 } = {}) {
  const n = ref.length;
  const m = hyp.length;
  if (!n) return hyp.map((token) => ({ op: "ins", hyp: token }));
  if (!m) return ref.map((token) => ({ op: "del", ref: token }));
  const width = Math.max(bandWidth, Math.abs(n - m) + 50);
  const span = 2 * width + 1;
  const lowFor = (i) => Math.max(0, Math.round((i * m) / n) - width);
  const highFor = (i) => Math.min(m, Math.round((i * m) / n) + width);
  const ops = new Uint8Array((n + 1) * span);
  const INF = Number.MAX_SAFE_INTEGER;
  let previous = new Float64Array(span).fill(INF);
  let current = new Float64Array(span).fill(INF);
  const low0 = lowFor(0);
  for (let j = low0; j <= highFor(0); j += 1) {
    previous[j - low0] = j;
    ops[j - low0] = OP_INS;
  }
  for (let i = 1; i <= n; i += 1) {
    current.fill(INF);
    const low = lowFor(i);
    const high = highFor(i);
    const prevLow = lowFor(i - 1);
    const prevHigh = highFor(i - 1);
    const prevAt = (j) => (j >= prevLow && j <= prevHigh ? previous[j - prevLow] : INF);
    for (let j = low; j <= high; j += 1) {
      let best = INF;
      let op = OP_DEL;
      if (j > 0) {
        const diagonal = prevAt(j - 1);
        if (diagonal < INF) {
          const cost = diagonal + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
          if (cost < best) {
            best = cost;
            op = ref[i - 1] === hyp[j - 1] ? OP_MATCH : OP_SUB;
          }
        }
      }
      const up = prevAt(j);
      if (up < INF && up + 1 < best) {
        best = up + 1;
        op = OP_DEL;
      }
      if (j > low) {
        const left = current[j - 1 - low];
        if (left < INF && left + 1 < best) {
          best = left + 1;
          op = OP_INS;
        }
      }
      current[j - low] = best;
      ops[i * span + (j - low)] = op;
    }
    [previous, current] = [current, previous];
  }
  const path = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const op = i === 0 ? OP_INS : ops[i * span + (j - lowFor(i))];
    if (op === OP_MATCH || op === OP_SUB) {
      path.push({ op: op === OP_MATCH ? "match" : "sub", ref: ref[i - 1], hyp: hyp[j - 1] });
      i -= 1;
      j -= 1;
    } else if (op === OP_DEL) {
      path.push({ op: "del", ref: ref[i - 1] });
      i -= 1;
    } else {
      path.push({ op: "ins", hyp: hyp[j - 1] });
      j -= 1;
    }
  }
  return path.reverse();
}

/** 把连续的非匹配操作合成「参考 → 识别」错误片段，便于看出系统性误听。 */
export function errorSpans(alignment) {
  const spans = [];
  let open = null;
  for (const step of alignment) {
    if (step.op === "match") {
      if (open) spans.push(open);
      open = null;
      continue;
    }
    open ??= { ref: [], hyp: [] };
    if (step.ref !== undefined) open.ref.push(step.ref);
    if (step.hyp !== undefined) open.hyp.push(step.hyp);
  }
  if (open) spans.push(open);
  return spans.map((span) => ({ ref: joinTokens(span.ref), hyp: joinTokens(span.hyp) }));
}

/** 在单元序列中按单元边界统计术语出现次数（不重叠）。 */
function countTermOccurrences(tokens, termTokens) {
  if (!termTokens.length || termTokens.length > tokens.length) return 0;
  let count = 0;
  for (let index = 0; index <= tokens.length - termTokens.length;) {
    let matched = true;
    for (let offset = 0; offset < termTokens.length; offset += 1) {
      if (tokens[index + offset] !== termTokens[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      count += 1;
      index += termTokens.length;
    } else {
      index += 1;
    }
  }
  return count;
}

function multiset(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/**
 * 给一条用例打分。
 * @param {string} reference 人工核对过的参考稿
 * @param {string} hypothesis 识别结果
 * @param {{terms?: string[]}} [options]
 */
export function scoreTranscript(reference, hypothesis, { terms = [] } = {}) {
  const ref = tokenizeForEval(reference);
  const hyp = tokenizeForEval(hypothesis);
  const alignment = alignTokens(ref, hyp);
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  for (const step of alignment) {
    if (step.op === "sub") substitutions += 1;
    else if (step.op === "del") deletions += 1;
    else if (step.op === "ins") insertions += 1;
  }
  const errors = substitutions + deletions + insertions;

  const termResults = [];
  const seen = new Set();
  for (const term of terms) {
    const termTokens = tokenizeForEval(term);
    const key = termTokens.join(" ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const inRef = countTermOccurrences(ref, termTokens);
    const inHyp = countTermOccurrences(hyp, termTokens);
    if (!inRef && !inHyp) continue;
    termResults.push({ term, inRef, inHyp, hits: Math.min(inRef, inHyp) });
  }

  const refNumbers = multiset(ref.filter((token) => /^\d/.test(token)));
  const hypNumbers = multiset(hyp.filter((token) => /^\d/.test(token)));
  let numberHits = 0;
  let numberTotal = 0;
  let numberExtra = 0;
  for (const [value, count] of refNumbers) {
    numberTotal += count;
    numberHits += Math.min(count, hypNumbers.get(value) ?? 0);
  }
  for (const [value, count] of hypNumbers) numberExtra += Math.max(0, count - (refNumbers.get(value) ?? 0));

  return {
    refUnits: ref.length,
    hypUnits: hyp.length,
    substitutions,
    deletions,
    insertions,
    errors,
    mer: ref.length ? errors / ref.length : (hyp.length ? 1 : 0),
    terms: termResults,
    numbers: { total: numberTotal, hits: numberHits, extra: numberExtra },
    spans: errorSpans(alignment)
  };
}

const ratio = (numerator, denominator) => (denominator ? numerator / denominator : null);

/** 汇总多条用例（按单元数加权的微平均，长用例权重更大）。 */
export function aggregateScores(scores) {
  const sum = (pick) => scores.reduce((total, score) => total + pick(score), 0);
  const refUnits = sum((score) => score.refUnits);
  const errors = sum((score) => score.errors);
  const termRef = sum((score) => score.terms.reduce((total, term) => total + term.inRef, 0));
  const termHyp = sum((score) => score.terms.reduce((total, term) => total + term.inHyp, 0));
  const termHits = sum((score) => score.terms.reduce((total, term) => total + term.hits, 0));
  const precision = ratio(termHits, termHyp);
  const recall = ratio(termHits, termRef);
  const numberTotal = sum((score) => score.numbers.total);
  const numberHits = sum((score) => score.numbers.hits);
  return {
    cases: scores.length,
    refUnits,
    errors,
    substitutions: sum((score) => score.substitutions),
    deletions: sum((score) => score.deletions),
    insertions: sum((score) => score.insertions),
    mer: ratio(errors, refUnits),
    termRecall: recall,
    termPrecision: precision,
    termF1: precision === null || recall === null || precision + recall === 0
      ? (recall === null ? null : 0)
      : (2 * precision * recall) / (precision + recall),
    numberRecall: ratio(numberHits, numberTotal),
    numberExtra: sum((score) => score.numbers.extra)
  };
}

/** 统计出现最多的错误片段（系统性误听），供热词别名与纠错规则参考。 */
export function topConfusions(scores, limit = 15) {
  const counts = new Map();
  for (const score of scores) {
    for (const span of score.spans) {
      const key = `${span.ref || "∅"} → ${span.hyp || "∅"}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([pair, count]) => ({ pair, count }));
}

/** 漏认最多的术语。 */
export function missedTerms(scores, limit = 15) {
  const counts = new Map();
  for (const score of scores) {
    for (const term of score.terms) {
      const missed = term.inRef - term.hits;
      if (missed > 0) counts.set(term.term, (counts.get(term.term) ?? 0) + missed);
    }
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([term, count]) => ({ term, count }));
}
