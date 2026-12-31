/**
 * 实时总结的条目身份（纯函数）：每次滚动更新后，认出哪条还是原来那条、哪条是新的、
 * 哪条改了口。模型每次都重写整份纪要，条目没有编号，只能靠文字相似度和证据时间来认。
 *
 * 「已更正」只留给事实变了的条目：数字、日期、人名、方案代号被换掉，或肯定变否定。
 * 换个说法、补充细节不算更正，否则满屏都是「已更正」，真正的改口反而看不出来。
 */
import { textSimilarity } from "../../shared/locked-items.mjs";

export { textSimilarity };

export interface LiveSource {
  text: string;
  /** 证据时间（毫秒）；同一处证据的两句话更可能是同一条。 */
  ms?: number | null;
  /** 随条目显示的负责人、期限等；变了也算改口。 */
  detail?: string;
}

export interface LiveItem extends LiveSource {
  id: string;
  change: "none" | "added" | "revised";
  /** 每次变化加一，动效据此只播一次。 */
  revision: number;
  changedAt: number;
  /** 这次改写前的句子；只有负责人、期限变了时为空。 */
  replaced?: string;
  /** 被推翻的旧说法，新的在前。 */
  corrections: string[];
}

/** 两句话认作同一条的最低相似度。 */
const SAME_ITEM = 0.42;
const SAME_ITEM_WITH_EVIDENCE = 0.2;

const DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const LARGE_UNITS: Record<string, number> = { 万: 10_000, 亿: 100_000_000 };

function parseChineseNumber(text: string) {
  if (![...text].some((char) => char in UNITS || char in LARGE_UNITS)) {
    return Number([...text].map((char) => DIGITS[char]).join(""));
  }
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of text) {
    if (char in DIGITS) digit = DIGITS[char];
    else if (char in UNITS) {
      section += (digit || (section ? 0 : 1)) * UNITS[char];
      digit = 0;
    } else {
      total += (section + digit || 1) * LARGE_UNITS[char];
      section = 0;
      digit = 0;
    }
  }
  return total + section + digit;
}

/** 句中的数值，中文和阿拉伯数字写法统一：「五十万」=「50 万」。「一下」「一些」这类虚数不算。 */
export function numbersIn(text: string) {
  const values = new Set<number>();
  for (const [, arabic, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([千万亿])?/g)) {
    values.add(Number(arabic) * (unit ? UNITS[unit] ?? LARGE_UNITS[unit] : 1));
  }
  const chinese = text.replace(/\d+(?:\.\d+)?\s*[千万亿]?/g, " ").replace(/一(?=[下些样起直定旦致般边并])|(?<=[统唯万])一/g, " ");
  for (const [word] of chinese.matchAll(/[零〇一二两三四五六七八九十百千万亿]+/g)) {
    const before = chinese[chinese.indexOf(word) - 1];
    // 「周三」「星期五」按星期比较，不当数字。
    if (/[周期拜]/.test(before ?? "") || /^[百千万亿]+$/.test(word)) continue;
    values.add(parseChineseNumber(word));
  }
  return values;
}

const matches = (text: string, pattern: RegExp) => new Set([...text.matchAll(pattern)].map((match) => match[0].toLowerCase()));

/** 旧句里有、新句里没有，而新句又给出了别的：这一类事实被换掉了。 */
function replaced<T>(before: Set<T>, after: Set<T>) {
  return [...before].some((value) => !after.has(value)) && [...after].some((value) => !before.has(value));
}

const NEGATION = /不(?!错|仅|但|只|过|同)|没有|没能|暂缓|取消|放弃|停止|否决|撤回|推迟/;

/** 两句说的是同一件事时，新说法是否推翻了旧说法。 */
export function isCorrection(before: string, after: string, names: readonly string[] = []) {
  if (replaced(numbersIn(before), numbersIn(after))) return true;
  if (NEGATION.test(before) !== NEGATION.test(after)) return true;
  const weekday = /(?:周|星期|礼拜)[一二三四五六日天]|本周|这周|下周|本月|下个?月|今天|明天|后天|月底|年底/g;
  if (replaced(matches(before, weekday), matches(after, weekday))) return true;
  if (replaced(matches(before, /[a-z][a-z0-9.+-]*/gi), matches(after, /[a-z][a-z0-9.+-]*/gi))) return true;
  const mentioned = (text: string) => new Set(names.filter((name) => name.length > 1 && text.includes(name)));
  return replaced(mentioned(before), mentioned(after));
}

const full = (item: LiveSource) => (item.detail ? `${item.text}（${item.detail}）` : item.text);

let sequence = 0;

/**
 * 由上一版条目推出新一版。previous 为 null 表示首次显示，全部静止。
 * 新旧内容完全一致时原样返回，重复渲染不会丢掉正在播放的变化。
 */
export function advanceLiveItems(
  previous: readonly LiveItem[] | null,
  next: readonly LiveSource[],
  { names = [], now = Date.now() }: { names?: readonly string[]; now?: number } = {}
): readonly LiveItem[] {
  if (previous && previous.length === next.length
    && previous.every((item, index) => item.text === next[index].text && item.detail === next[index].detail && item.ms === next[index].ms)) {
    return previous;
  }
  const create = (source: LiveSource): LiveItem => ({
    ...source, id: `live-${sequence += 1}`, change: previous ? "added" : "none", revision: 0, changedAt: now, corrections: []
  });
  if (!previous) return next.map(create);

  const pairs = previous.flatMap((item, from) => next.map((source, to) => {
    const similarity = textSimilarity(item.text, source.text, names);
    const sameEvidence = item.ms != null && item.ms === source.ms;
    const score = similarity + (sameEvidence ? 0.3 : 0) + (item.text === source.text ? 1 : 0);
    return { from, to, score, matched: similarity >= (sameEvidence ? SAME_ITEM_WITH_EVIDENCE : SAME_ITEM) };
  })).filter((pair) => pair.matched).sort((left, right) => right.score - left.score || left.from - right.from || left.to - right.to);
  const assigned = new Map<number, LiveItem>();
  const used = new Set<number>();
  for (const { from, to } of pairs) {
    if (used.has(from) || assigned.has(to)) continue;
    used.add(from);
    assigned.set(to, previous[from]);
  }
  return next.map((source, index) => {
    const item = assigned.get(index);
    if (!item) return create(source);
    const before = full(item);
    const after = full(source);
    // 只有证据时间变了，读的人看不出区别，保持静止。
    if (before === after) return { ...item, ...source };
    const corrected = isCorrection(before, after, names);
    return {
      ...source,
      id: item.id,
      change: "revised",
      revision: item.revision + 1,
      changedAt: now,
      replaced: item.text === source.text ? undefined : item.text,
      corrections: corrected ? [before, ...item.corrections.filter((text) => text !== before && text !== after)] : item.corrections
    };
  });
}

/** 用户手动编辑：按位置跟上文字，不算模型改口。 */
export function syncLiveItems(previous: readonly LiveItem[], next: readonly LiveSource[], now = Date.now()): readonly LiveItem[] {
  return next.map((source, index) => (previous[index]
    ? { ...previous[index], ...source }
    : { ...source, id: `live-${sequence += 1}`, change: "none", revision: 0, changedAt: now, corrections: [] }));
}
