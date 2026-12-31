/**
 * 纪要结构化元素（渲染层与主进程共用的纯函数）。
 *
 * 两类来源：
 * 1. 模型多产出的少量可选字段——metrics（会中提到的数字）与 decisionEvidence（决策证据）。
 *    模型给的数值一律不信任：normalizeSummaryMetrics 只保留原文片段，数值与单位由
 *    parseMetricValue 按规则解析；解析不出唯一数字就不画图，只进表格。
 * 2. 从既有纪要字段按规则推出的视图——议题脑图、议题时间线、发言占比、待办看板分组。
 *
 * 所有函数对缺字段、错类型的输入都返回空结果或 null，调用方据此「画不出来就不画」，
 * 而不是抛错白屏。导出（Markdown / Word）复用同一套推导，保证预览和文件一致。
 *
 * 主要导出：parseMetricValue、normalizeSummaryMetrics、normalizeDecisionEvidence、
 * decisionEvidenceFor、deriveMetricViews、deriveMindMap、deriveTopicTimeline、
 * deriveSpeakerShare、groupActionsByOwner、formatClock、METRIC_KIND_LABELS。
 */

import { isUnsureSpeaker } from "./speakers.mjs";

export const METRIC_KINDS = ["actual", "target", "forecast", "baseline"];
export const METRIC_KIND_LABELS = { actual: "实际", target: "目标", forecast: "预计", baseline: "基线" };

const MAX_METRICS = 24;
const UNPARSABLE = Object.freeze({});

// 日期、季度、时刻、序号里的数字不是指标值：解析前先抹掉，避免「Q3 营收 1.2 亿」被判成两个数。
const NON_VALUE_NUMBERS = [
  /\d{4}\s*[-/.年]\s*\d{1,2}(?:\s*[-/.月]\s*\d{1,2}\s*[日号]?)?/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g,
  /\d{4}\s*年/g,
  /\d{1,2}\s*月(?:份|底|初|中)?/g,
  /[Qq]\s*[1-4]/g,
  /\d{1,2}:\d{2}(?::\d{2})?/g,
  /第\s*\d+/g,
  /[A-Za-z]+\d+[A-Za-z\d]*/g
];
const NUMBER_PATTERN = /[-+−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;
// 长单位排在前面，保证「万元」不会被截成「万」。
const UNITS = [
  "个百分点", "百分点", "万亿", "亿元", "万元", "千元", "百万", "个月", "小时", "分钟",
  "%", "‰", "pp", "元", "亿", "万", "千", "ms", "秒", "天", "周", "月", "年", "次", "个", "项",
  "人", "家", "台", "件", "单", "笔", "条", "倍", "GB", "MB", "TB", "QPS", "TPS", "w", "W", "k", "K"
];
const UNIT_ALIASES = { w: "万", W: "万", k: "千", K: "千", "百分点": "个百分点" };
const APPROX_PATTERN = /约|大约|左右|近|超过|多|上下|~|≈|以上|以内/;

const text = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

function pickString(item, keys, max = 80) {
  for (const key of keys) {
    const value = item?.[key];
    if (typeof value === "string" && value.trim()) return text(value, max);
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

/**
 * 从「数值与口径」原文里解析唯一的数值和单位。
 * 出现 0 个或多于 1 个数字（区间、对比、多口径）时返回空对象：宁可只进表格，也不画错图。
 * @param {unknown} raw
 * @returns {{ value?: number, unit?: string, approx?: boolean }}
 */
export function parseMetricValue(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return UNPARSABLE;
  let source = String(raw);
  for (const pattern of NON_VALUE_NUMBERS) source = source.replace(pattern, " ");
  const matches = [...source.matchAll(NUMBER_PATTERN)];
  if (matches.length !== 1) return UNPARSABLE;
  const [match] = matches;
  const value = Number(match[0].replace(/,/g, "").replace("−", "-"));
  if (!Number.isFinite(value)) return UNPARSABLE;
  const after = source.slice((match.index ?? 0) + match[0].length).trimStart();
  const unit = UNITS.find((candidate) => after.startsWith(candidate)
    // 英文单位后面紧跟字母时是别的词（如 "kg"、"Wh"），不当单位。
    && !(/^[A-Za-z]/.test(candidate) && /^[A-Za-z]/.test(after.slice(candidate.length))));
  return {
    value,
    unit: unit ? (UNIT_ALIASES[unit] ?? unit) : "",
    ...(APPROX_PATTERN.test(String(raw)) ? { approx: true } : {})
  };
}

function normalizeKind(value) {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  if (METRIC_KINDS.includes(lowered)) return lowered;
  if (/^(实际|现值|完成|当前|actual|current)/.test(lowered)) return "actual";
  if (/^(目标|计划|target|goal|plan)/.test(lowered)) return "target";
  if (/^(预计|预测|预估|预期|forecast|estimate|projected)/.test(lowered)) return "forecast";
  if (/^(基线|基准|上期|去年|baseline|previous)/.test(lowered)) return "baseline";
  return undefined;
}

/** 模型没给 kind 时按措辞推断；默认视为实际值。 */
export function inferMetricKind(context) {
  const source = String(context ?? "");
  if (/目标|计划|要求达到|考核线|指标要求/.test(source)) return "target";
  if (/预计|预测|预估|预期|估计|有望/.test(source)) return "forecast";
  if (/基线|基准|去年|上期|上月|上周|同期|此前|原来/.test(source)) return "baseline";
  return "actual";
}

/**
 * 宽松归一模型返回的 metrics：别名字段、数字/字符串混用、缺单位都能接住；
 * 对象与指标名都缺、或没有原文数值的条目直接丢弃。最多保留 24 条。
 * @param {unknown} value
 */
export function normalizeSummaryMetrics(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const metrics = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entity = pickString(item, ["entity", "object", "subject", "对象", "name"], 40);
    const metric = pickString(item, ["metric", "indicator", "label", "指标", "title"], 40);
    // 已归一过的条目带 raw（原文）和解析出的数字 value：必须先取 raw，否则再次归一会丢掉单位与口径。
    let raw = pickString(item, ["raw", "value", "数值", "amount", "text"], 80);
    const modelUnit = pickString(item, ["unit", "单位"], 12);
    if (raw && modelUnit && !raw.includes(modelUnit) && /\d$/.test(raw)) raw = `${raw}${modelUnit}`;
    if (!raw || (!entity && !metric)) continue;
    const key = `${entity}|${metric}|${raw}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseMetricValue(raw);
    const evidence = pickString(item, ["evidenceSegmentId", "evidence", "segmentId", "source"], 64)
      || (Array.isArray(item.evidenceSegmentIds) ? pickString({ id: item.evidenceSegmentIds[0] }, ["id"], 64) : "");
    metrics.push({
      entity,
      metric,
      raw,
      kind: normalizeKind(item.kind ?? item.type) ?? inferMetricKind(`${metric} ${raw}`),
      ...(typeof parsed.value === "number" ? { value: parsed.value, unit: parsed.unit ?? "" } : {}),
      ...(parsed.approx ? { approx: true } : {}),
      ...(evidence ? { evidenceSegmentId: evidence } : {}),
      ...(item.unverified === true ? { unverified: true } : {})
    });
    if (metrics.length >= MAX_METRICS) break;
  }
  return metrics;
}

/* ---------------- 数字落地校验 ---------------- */

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 幺: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_SMALL_UNITS = { 十: 10, 百: 100, 千: 1000 };
const CN_NUMERAL_RUN = /[零〇一幺二两三四五六七八九十百千万亿]+(?:点[零〇一幺二两三四五六七八九]+[万亿]*)?/g;
const UNIT_SCALE = { 万: 1e4, 万元: 1e4, 亿: 1e8, 亿元: 1e8, 万亿: 1e12, 千: 1e3, 千元: 1e3, 百万: 1e6, k: 1e3, K: 1e3, w: 1e4, W: 1e4 };

/** 中文整数：支持「三百二十万」「三亿五千万」「一千二」（口语省略）与逐位读法「三二零」。 */
function parseChineseInteger(source) {
  if (!source) return null;
  if (![...source].some((char) => char in CN_SMALL_UNITS || char === "万" || char === "亿")) {
    const digits = [...source].map((char) => CN_DIGITS[char]);
    return digits.every((digit) => digit !== undefined) ? Number(digits.join("")) : null;
  }
  let total = 0;
  let section = 0;
  let number = 0;
  let lastUnit = 1;
  // 「一千零五」里的「零」表示跳位，此时末位数字就是个位，不能按口语省略放大。
  let skipped = false;
  for (const char of source) {
    if (char in CN_DIGITS) {
      number = CN_DIGITS[char];
      if (number === 0) skipped = true;
    } else if (char in CN_SMALL_UNITS) {
      section += (number || 1) * CN_SMALL_UNITS[char];
      lastUnit = CN_SMALL_UNITS[char];
      number = 0;
      skipped = false;
    } else if (char === "万") {
      total += (section + number) * 1e4;
      section = 0;
      number = 0;
      lastUnit = 1e4;
      skipped = false;
    } else if (char === "亿") {
      total = (total + section + number) * 1e8;
      section = 0;
      number = 0;
      lastUnit = 1e8;
      skipped = false;
    } else {
      return null;
    }
  }
  // 口语省略：「一千二」= 1200、「三万五」= 35000（末位数字按上一级单位的十分之一计）。
  if (number && lastUnit >= 100 && !skipped) number *= lastUnit / 10;
  return total + section + number;
}

/**
 * 抽出一段文字里所有可比较的数字：阿拉伯数字（含千分位、小数、百分号）与中文数字。
 * 每个数字同时给出「写出来的值」与「乘上万/亿等量级后的值」，便于和「320 万元」「3200000」互相比对。
 * @returns {number[]}
 */
export function extractComparableNumbers(textValue) {
  const source = String(textValue ?? "");
  const values = [];
  for (const match of source.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(万亿|亿|百万|万|千|[kKwW](?![A-Za-z]))?/g)) {
    const base = Number(`${match[1].replace(/,/g, "")}${match[2] ? `.${match[2]}` : ""}`);
    if (!Number.isFinite(base)) continue;
    values.push(base);
    if (match[3]) values.push(base * UNIT_SCALE[match[3]]);
  }
  for (const match of source.matchAll(CN_NUMERAL_RUN)) {
    const run = match[0];
    const decimal = run.match(/^(.*?)点([零〇一幺二两三四五六七八九]+)([万亿]*)$/);
    if (decimal) {
      const integer = decimal[1] ? parseChineseInteger(decimal[1]) : 0;
      const fraction = Number(`0.${[...decimal[2]].map((char) => CN_DIGITS[char]).join("")}`);
      if (integer === null || !Number.isFinite(fraction)) continue;
      const base = integer + fraction;
      values.push(base);
      const scale = [...decimal[3]].reduce((product, char) => product * (char === "万" ? 1e4 : 1e8), 1);
      if (scale !== 1) values.push(base * scale);
      continue;
    }
    // 单个「十」「百」等纯量级字在口语里常不是数字（「十分」「百分之」），只认带数字的串。
    if (!/[零〇一幺二两三四五六七八九]/.test(run)) continue;
    const full = parseChineseInteger(run);
    if (full === null) continue;
    values.push(full);
    // 去掉末尾的万/亿量级，得到「三百二十万」里的 320，与「320 万」对齐。
    const trailing = run.match(/[万亿]+$/)?.[0];
    // 只剥「三百二十万」这种单一量级；「三亿五千万」剥掉万会得到无意义的数。
    if (trailing && !/[万亿]/.test(run.slice(0, -trailing.length))) {
      const base = parseChineseInteger(run.slice(0, -trailing.length));
      if (base !== null) values.push(base);
    }
  }
  return values;
}

const sameNumber = (a, b) => Math.abs(Math.abs(a) - Math.abs(b)) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

const NUMBER_TOKEN = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:万亿|亿元?|万元?|千元?|%|‰)?/g;

/** 一段文字里的数字，哪些在参照文字中找不到（返回原写法，去重）。 */
export function missingNumbers(value, reference) {
  const known = extractComparableNumbers(reference);
  return [...new Set([...String(value ?? "").matchAll(NUMBER_TOKEN)].map(([token]) => token.trim()))].filter((token) => {
    const candidates = extractComparableNumbers(token);
    return candidates.length > 0 && !candidates.some((candidate) => known.some((number) => sameNumber(candidate, number)));
  });
}

/** 指标原文里需要核对的数字（抹掉日期、季度等非指标数字）。 */
function metricNumbers(metric) {
  let source = String(metric.raw ?? "");
  for (const pattern of NON_VALUE_NUMBERS) source = source.replace(pattern, " ");
  const numbers = [...source.matchAll(NUMBER_PATTERN)].map((match) => Number(match[0].replace(/,/g, "").replace("−", "-")))
    .filter(Number.isFinite);
  const scale = UNIT_SCALE[metric.unit ?? ""];
  return numbers.map((value) => (scale ? [value, value * scale] : [value]));
}

function numbersGrounded(metric, sourceValues) {
  const required = metricNumbers(metric);
  return required.every((candidates) => candidates.some((candidate) => sourceValues.some((value) => sameNumber(candidate, value))));
}

/**
 * 数字落地校验：模型写下的每个数字都必须能在转写原文里找到（阿拉伯或中文数字、带不带万/亿量级都算）。
 * - 先查证据段落前后 ±3 段；找到则保留证据。
 * - 证据处找不到、但全文能找到：数字保留，证据改指向唯一出现处（多处出现则去掉证据，错链比没链更误导）。
 * - 全文都找不到：标记 unverified，只进表格并提示待核实，绝不画成图表。
 * 没有可用转写（如只有手写笔记）时原样返回。
 * @param {Array<{ id: string, text: string }>} [pages] 会上展示的画面文字，与转写同样算出处；每页只看自己，不看前后
 */
export function groundSummaryMetrics(metrics, transcript, pages = []) {
  const list = normalizeSummaryMetrics(metrics);
  const spoken = finalSegments(transcript);
  const segments = [...spoken, ...pages];
  if (!list.length || !segments.length) return list;
  const numbersBySegment = segments.map((segment) => extractComparableNumbers(segment.text));
  const indexById = new Map(segments.map((segment, index) => [segment.id, index]));
  return list.map((metric) => {
    const { unverified: _previous, ...base } = metric;
    if (!metricNumbers(base).length) return base;
    const evidenceIndex = indexById.get(base.evidenceSegmentId);
    if (evidenceIndex !== undefined) {
      const window = evidenceIndex < spoken.length
        ? numbersBySegment.slice(Math.max(0, evidenceIndex - 3), Math.min(spoken.length, evidenceIndex + 4)).flat()
        : numbersBySegment[evidenceIndex];
      if (numbersGrounded(base, window)) return base;
    }
    const hits = numbersBySegment.flatMap((values, index) => (numbersGrounded(base, values) ? [index] : []));
    const { evidenceSegmentId: _wrong, ...withoutEvidence } = base;
    if (hits.length === 1 && segments[hits[0]].id) return { ...withoutEvidence, evidenceSegmentId: segments[hits[0]].id };
    if (hits.length > 1 || numbersGrounded(base, numbersBySegment.flat())) return withoutEvidence;
    return { ...withoutEvidence, unverified: true };
  });
}

/**
 * 从模型返回的 decisions 里取出「决策文本 → 证据编号」。decisions 本身仍按字符串归一，
 * 这里只读对象形态条目上的证据字段；按文本寻址，用户改写、删除、重排决策都不会错位。
 * @param {unknown} decisions
 * @returns {{ text: string, segmentId: string }[]}
 */
export function normalizeDecisionEvidence(decisions) {
  if (!Array.isArray(decisions)) return [];
  const pairs = [];
  const seen = new Set();
  for (const item of decisions) {
    if (!item || typeof item !== "object") continue;
    const decision = pickString(item, ["text", "content", "title", "summary", "description", "item"], 1000);
    const segmentId = pickString(item, ["evidenceSegmentId", "evidence", "segmentId", "source"], 64)
      || (Array.isArray(item.evidenceSegmentIds) ? pickString({ id: item.evidenceSegmentIds[0] }, ["id"], 64) : "");
    if (!decision || !segmentId || seen.has(decision)) continue;
    seen.add(decision);
    pairs.push({ text: decision, segmentId });
  }
  return pairs;
}

function mergeEvidencePairs(current, incoming, items) {
  const currentPairs = Array.isArray(current) ? current : [];
  const incomingPairs = Array.isArray(incoming) ? incoming : [];
  if (!currentPairs.length && !incomingPairs.length) return undefined;
  const present = new Set((Array.isArray(items) ? items : []).map((item) => text(item, 1000)));
  const merged = [];
  const seen = new Set();
  for (const pair of [...incomingPairs, ...currentPairs]) {
    const key = text(pair?.text, 1000);
    if (!key || seen.has(key) || !present.has(key) || typeof pair?.segmentId !== "string") continue;
    seen.add(key);
    merged.push({ text: pair.text, segmentId: pair.segmentId });
  }
  return merged.length ? merged : undefined;
}

/**
 * 合并纪要时重建决策与未决问题的证据：以新版为主，用户锁定而保留下来的旧条目沿用旧证据；
 * 只保留仍在合并后列表里的条目。没有证据的字段不返回。
 * @returns {{ decisionEvidence?: object[], questionEvidence?: object[] }}
 */
export function mergeItemEvidence(current, incoming, merged) {
  const decisionEvidence = mergeEvidencePairs(current?.decisionEvidence, incoming?.decisionEvidence, merged.decisions);
  const questionEvidence = mergeEvidencePairs(current?.questionEvidence, incoming?.questionEvidence, merged.openQuestions);
  return { ...(decisionEvidence ? { decisionEvidence } : {}), ...(questionEvidence ? { questionEvidence } : {}) };
}

/** 按条目文字查证据段落 id（空白差异不影响匹配）。 */
function evidenceFor(pairs, item) {
  const target = text(item, 1000);
  if (!target || !Array.isArray(pairs)) return undefined;
  const found = pairs.find((pair) => text(pair?.text, 1000) === target);
  return typeof found?.segmentId === "string" && found.segmentId ? found.segmentId : undefined;
}

export const decisionEvidenceFor = (summary, decision) => evidenceFor(summary?.decisionEvidence, decision);
export const questionEvidenceFor = (summary, question) => evidenceFor(summary?.questionEvidence, question);

// 越低越好的指标：达成度按「目标 ÷ 实际」计算，否则 1.8 秒对 1.2 秒的目标会被画成 150% 完成。
const LOWER_IS_BETTER = /耗时|延迟|时延|时长|响应时间|加载时间|成本|费用|开支|支出|失败率|错误率|报错|故障|缺陷|bug|投诉|流失|退货率|退款率|跳出率|卡顿|崩溃|工单量|逾期|库存周转天数|latency|cost|error/i;
const LOWER_IS_BETTER_UNITS = new Set(["ms", "秒", "分钟", "小时", "天"]);

/** 指标是否越低越好（按指标名与时间类单位判断）。 */
export function isLowerBetterMetric(metric) {
  return LOWER_IS_BETTER.test(`${metric?.metric ?? ""} ${metric?.entity ?? ""}`)
    || LOWER_IS_BETTER_UNITS.has(metric?.unit ?? "");
}

const normalizeLabel = (value) => String(value ?? "").replace(/\s+/g, "").toLowerCase();
const metricLabel = (metric) => metric.entity || metric.metric;

/**
 * 把 metrics 编排成可画的视图：
 * - progress：同一对象同一指标同时有目标值和实际/预计值 → 完成度条；
 * - bars：同一指标、同单位、同类型的两个以上不同对象 → 横向条形图（负数不画）；
 * - stats：其余能解析出数值的单个数字 → 数字卡（最多 6 张）；
 * - table：解析不出唯一数值或超出上限的条目 → 表格兜底。
 * 每条 metric 只出现在一种视图里。
 */
export function deriveMetricViews(metrics) {
  const list = normalizeSummaryMetrics(metrics);
  const used = new Set();
  const progress = [];
  const bars = [];
  const groups = new Map();
  list.forEach((metric, index) => {
    // 原文里找不到的数字只进表格（带「待核实」），不画图。
    if (typeof metric.value !== "number" || metric.unverified) return;
    const key = `${normalizeLabel(metric.metric || metric.entity)}|${metric.unit ?? ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(index);
  });

  for (const indices of groups.values()) {
    const first = list[indices[0]];
    // 完成度：同一对象的目标值 + 实际（缺实际时用预计）。
    const byEntity = new Map();
    for (const index of indices) {
      const entityKey = normalizeLabel(list[index].entity);
      if (!byEntity.has(entityKey)) byEntity.set(entityKey, []);
      byEntity.get(entityKey).push(index);
    }
    const rows = [];
    for (const entityIndices of byEntity.values()) {
      const target = entityIndices.find((index) => list[index].kind === "target" && list[index].value > 0);
      const current = entityIndices.find((index) => list[index].kind === "actual")
        ?? entityIndices.find((index) => list[index].kind === "forecast");
      if (target === undefined || current === undefined || list[current].value < 0) continue;
      used.add(target);
      used.add(current);
      const lowerIsBetter = isLowerBetterMetric(list[current]);
      rows.push({
        label: metricLabel(list[current]),
        current: list[current],
        target: list[target],
        lowerIsBetter,
        // 越低越好：实际值降到 0 视为已达成。
        ratio: lowerIsBetter
          ? (list[current].value > 0 ? list[target].value / list[current].value : 1)
          : list[current].value / list[target].value
      });
    }
    if (rows.length) progress.push({ metric: first.metric || first.entity, unit: first.unit ?? "", rows });

    // 条形图：剩余同类型数值按对象并列，对象名必须互不相同，否则是同一对象的冲突口径。
    const byKind = new Map();
    for (const index of indices) {
      if (used.has(index)) continue;
      const kind = list[index].kind;
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(index);
    }
    for (const [kind, kindIndices] of byKind) {
      const picked = kindIndices.slice(0, 8);
      const labels = new Set(picked.map((index) => normalizeLabel(metricLabel(list[index]))));
      if (picked.length < 2 || labels.size !== picked.length || picked.some((index) => list[index].value < 0)) continue;
      picked.forEach((index) => used.add(index));
      const max = Math.max(...picked.map((index) => list[index].value));
      bars.push({
        metric: first.metric || first.entity,
        unit: first.unit ?? "",
        kind,
        items: picked.map((index) => list[index]),
        // 百分比按 0–100% 的满刻度画，避免把 78% 与 92% 的差距放大成「差一截」。
        max: first.unit === "%" && max <= 100 ? 100 : max
      });
    }
  }

  const stats = [];
  const table = [];
  list.forEach((metric, index) => {
    if (used.has(index)) return;
    if (typeof metric.value === "number" && !metric.unverified && stats.length < 6) stats.push(metric);
    else table.push(metric);
  });
  return { progress, bars, stats, table, total: list.length };
}

const clip = (value, max) => {
  const source = text(value, 400);
  return source.length > max ? `${source.slice(0, max - 1)}…` : source;
};

/**
 * 议题脑图：会议标题 → 议题 → 小结标题；没有分议题章节时退化为「关键结论标题 / 主题」一层树。
 * 决策、待办、未决、风险作为带数量的分支挂在根上。内容分支少于 2 个（且唯一分支没有展开小结）时返回 null。
 */
export function deriveMindMap(summary, title) {
  if (!summary || typeof summary !== "object") return null;
  const branches = [];
  const sections = Array.isArray(summary.discussionSections) ? summary.discussionSections : [];
  sections.slice(0, 8).forEach((section, sectionIndex) => {
    if (typeof section?.title !== "string" || !section.title.trim()) return;
    const points = Array.isArray(section.points) ? section.points.filter((point) => typeof point?.text === "string") : [];
    const children = points.slice(0, 4).map((point) => ({
      label: clip(point.heading || point.text, 16),
      ...(typeof point.evidenceSegmentId === "string" && point.evidenceSegmentId ? { evidenceSegmentId: point.evidenceSegmentId } : {})
    }));
    if (points.length > 4) children.push({ label: `另 ${points.length - 4} 条`, more: true });
    branches.push({ kind: "section", label: clip(section.title, 16), sectionIndex, children });
  });
  if (!branches.length) {
    const keyPoints = Array.isArray(summary.keyPoints) ? summary.keyPoints : [];
    const headlines = Array.isArray(summary.keyPointHeadlines) ? summary.keyPointHeadlines : [];
    const fromHeadlines = keyPoints.slice(0, 8).flatMap((_, index) => {
      const headline = headlines[index];
      return typeof headline === "string" && headline.trim() ? [{ kind: "keyPoint", label: clip(headline, 16), keyPointIndex: index, children: [] }] : [];
    });
    const fromTopics = (Array.isArray(summary.topics) ? summary.topics : [])
      .filter((topic) => typeof topic === "string" && topic.trim())
      .slice(0, 8)
      .map((topic) => ({ kind: "topic", label: clip(topic, 16), children: [] }));
    branches.push(...(fromHeadlines.length >= 2 ? fromHeadlines : fromTopics));
  }
  // 只有一个主题、没有展开内容时，脑图不比一行文字更清楚：不画。
  const contentful = branches.length >= 2 || (branches.length === 1 && branches[0].children.length >= 2);
  if (!contentful) return null;
  const counts = [
    ["decisions", "决策", summary.decisions],
    ["actions", "待办", summary.actionItems],
    ["openQuestions", "未决", summary.openQuestions],
    ["risks", "风险", summary.risks]
  ];
  for (const [kind, label, items] of counts) {
    const count = Array.isArray(items) ? items.length : 0;
    if (count > 0) branches.push({ kind, label, count, children: [] });
  }
  return { root: clip(title || "会议", 18), branches };
}

function finalSegments(transcript) {
  return (Array.isArray(transcript) ? transcript : []).filter((segment) => segment
    && segment.status !== "provisional"
    && typeof segment.text === "string" && segment.text.trim()
    && Number.isFinite(segment.startMs));
}

/**
 * 议题时间线：用每个议题引用的转写段落推出它在会上占的时段；关键结论按证据时间打点。
 * 有时段的议题少于 2 个且打点少于 2 个时返回 null。
 */
export function deriveTopicTimeline(summary, transcript) {
  const segments = finalSegments(transcript);
  const byId = new Map(segments.filter((segment) => segment.id).map((segment) => [segment.id, segment]));
  const durationMs = segments.reduce((maximum, segment) => Math.max(maximum, Number(segment.endMs) || segment.startMs), 0);
  if (!summary || durationMs <= 0) return null;
  const topics = (Array.isArray(summary.discussionSections) ? summary.discussionSections : []).flatMap((section, sectionIndex) => {
    if (typeof section?.title !== "string" || !Array.isArray(section.points)) return [];
    const sources = section.points.map((point) => byId.get(point?.evidenceSegmentId)).filter(Boolean);
    if (!sources.length) return [];
    const startMs = Math.min(...sources.map((segment) => segment.startMs));
    const endMs = Math.max(...sources.map((segment) => Number(segment.endMs) || segment.startMs));
    return [{ label: clip(section.title, 20), sectionIndex, startMs, endMs: Math.max(endMs, startMs) }];
  });
  const keyPoints = Array.isArray(summary.keyPoints) ? summary.keyPoints : [];
  const markers = keyPoints.flatMap((point, index) => {
    const timeMs = summary.keyPointTimes?.[index];
    if (typeof timeMs !== "number" || !Number.isFinite(timeMs) || timeMs < 0 || timeMs > durationMs) return [];
    const headline = summary.keyPointHeadlines?.[index];
    return [{ index, timeMs, label: clip(typeof headline === "string" && headline.trim() ? headline : point, 24) }];
  });
  if (topics.length < 2 && markers.length < 2) return null;
  return { durationMs, topics: topics.length >= 2 ? topics : [], markers };
}

/** 发言占比：按定稿转写时长累加，前 5 位之外合并为「其他」；少于 2 位发言人时返回 null。 */
export function deriveSpeakerShare(transcript) {
  const totals = new Map();
  for (const segment of finalSegments(transcript)) {
    const duration = Math.max(0, (Number(segment.endMs) || segment.startMs) - segment.startMs);
    if (!duration || isUnsureSpeaker(segment)) continue;
    const name = typeof segment.speakerName === "string" && segment.speakerName.trim() ? segment.speakerName.trim() : "发言人";
    totals.set(name, (totals.get(name) ?? 0) + duration);
  }
  const total = [...totals.values()].reduce((sum, value) => sum + value, 0);
  if (totals.size < 2 || total <= 0) return null;
  const sorted = [...totals].sort((a, b) => b[1] - a[1]);
  const head = sorted.slice(0, 5).map(([name, ms]) => ({ name, ms, share: ms / total }));
  const restMs = sorted.slice(5).reduce((sum, [, ms]) => sum + ms, 0);
  if (restMs > 0) head.push({ name: "其他", ms: restMs, share: restMs / total, other: true });
  return { totalMs: total, speakers: head };
}

const PENDING_OWNER = "待确认";

/** 待办看板：按负责人分组，条目多的在前，「待确认」固定在最后。 */
export function groupActionsByOwner(actionItems) {
  const groups = new Map();
  for (const item of Array.isArray(actionItems) ? actionItems : []) {
    if (!item || typeof item.title !== "string") continue;
    const owner = typeof item.owner === "string" && item.owner.trim() ? item.owner.trim() : PENDING_OWNER;
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(item);
  }
  return [...groups]
    .map(([owner, items]) => ({ owner, pending: owner === PENDING_OWNER, items }))
    .sort((a, b) => Number(a.pending) - Number(b.pending) || b.items.length - a.items.length);
}

/** mm:ss / h:mm:ss。 */
export function formatClock(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** 数值的紧凑展示：保留原有小数位，千分位分隔。 */
export function formatMetricNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}
