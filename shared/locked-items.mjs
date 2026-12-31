/**
 * 用户处理过的条目与新一版纪要怎么对上（纯函数，渲染层合并纪要与导入队列共用）。
 *
 * 模型每次都重写整份纪要，条目没有编号，只能按文字和证据来认。
 */

const NUMBER = /\d+(?:\.\d+)?\s*[千万亿]?|[零〇一二两三四五六七八九十百千万亿]+/g;

/** 「先按」「改为」这类词正是改口时会换的，和虚词一样不参与比较。 */
const FILLER = /改[为成到]?|定[为在于成到]|暂定|确定|决定|先按|先|调整?[为到成]|换[为成到]|[按为是到在的了将把从由]/g;

/** 比较前遮掉数字：改口改的往往就是数字，不能因此认成两条。 */
const normalize = (text) => text.toLowerCase()
  .replace(/百分之/g, "%").replace(NUMBER, "#").replace(/%#/g, "#%").replace(/#日/g, "#号").replace(FILLER, "")
  .replace(/[\s，。、；：！？,.;:!?「」“”"'（）()·\-—]/g, "");

function bigrams(text) {
  const value = normalize(text);
  const grams = new Map();
  for (let index = 0; index < value.length - 1; index += 1) {
    const gram = value.slice(index, index + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** 两句话的二元组重合度（Dice 系数，0–1）。人名与数字一样先遮掉：换负责人也是同一件事。 */
export function textSimilarity(before, after, names = []) {
  const mask = (text) => names.reduce((value, name) => (name.length > 1 ? value.replaceAll(name, "@") : value), text);
  const left = mask(before);
  const right = mask(after);
  if (normalize(left) === normalize(right)) return 1;
  const a = bigrams(left);
  const b = bigrams(right);
  let size = 0;
  let shared = 0;
  for (const count of a.values()) size += count;
  for (const [gram, count] of b) {
    size += count;
    shared += Math.min(count, a.get(gram) ?? 0);
  }
  return size ? (2 * shared) / size : 0;
}

/** 列表里锁定的一条，与新一版的说法认作同一条：用户锁定的写法优先于模型改过的说法。 */
const SAME_LINE = 0.42;
/**
 * 行动项、标为不需要的条目：「联系模具厂」和「联系印刷厂」只差一个词，却是两件事。
 * 认错会丢掉一条真内容，认不出只是多一条重复，所以门槛更高。
 */
const SAME_ITEM = 0.75;
/** 引用了同一段原话时，说法可以差得多一些。 */
const SAME_ITEM_WITH_EVIDENCE = 0.42;

/** score 最高且过线的位置；score 返回负数表示不参与。 */
function best(items, score) {
  let found = -1;
  let top = 0;
  items.forEach((item, index) => {
    const value = score(item);
    if (value > top) {
      found = index;
      top = value;
    }
  });
  return found;
}

const over = (similarity, threshold) => (similarity >= threshold ? similarity : -1);
const compare = (a, b) => (a === b ? 2 : textSimilarity(a, b));

/**
 * 把锁定的条目放回新一版：AI 换了说法的同一条由用户版本顶替；AI 没写到的插回原位，不挤掉别的新内容。
 * 返回新列表和各条锁定后的位置。
 */
export function placeLocked(current, incoming, isLocked) {
  const next = incoming.map((text) => ({ text, locked: false }));
  current.forEach((text, index) => {
    if (!isLocked(index)) return;
    const at = best(next, (item) => (item.locked ? -1 : over(compare(text, item.text), SAME_LINE)));
    next.splice(at < 0 ? Math.min(index, next.length) : at, at < 0 ? 0 : 1, { text, locked: true });
  });
  return { items: next.map((item) => item.text), locked: next.flatMap((item, index) => (item.locked ? [index] : [])) };
}

/**
 * 行动项合并：新一版的顺序保留，锁定的用用户版本原位替换。模型每次给的 id 都不同，对不上时
 * 再看说的是不是同一件事，否则用户补过负责人的那条会出现两遍；新一版没写到的补回末尾。
 */
export function placeLockedActions(current, incoming, isLocked) {
  const next = [...incoming];
  const waiting = current.filter(isLocked).filter((item) => {
    const at = next.findIndex((other) => other.id === item.id);
    if (at >= 0) next[at] = item;
    return at < 0;
  });
  for (const item of waiting) {
    const evidence = new Set(item.evidenceSegmentIds ?? []);
    const at = best(next, (other) => (isLocked(other) ? -1
      : over(compare(item.title, other.title), other.evidenceSegmentIds?.some((id) => evidence.has(id)) ? SAME_ITEM_WITH_EVIDENCE : SAME_ITEM)));
    if (at >= 0) next[at] = item;
    else next.push(item);
  }
  return next;
}

/** 这一条是不是用户在「还差几项」里处理过的。 */
export function isHandled(handled, kind, text) {
  return (handled ?? []).some((item) => item.kind === kind && compare(item.text, text) >= SAME_ITEM);
}

/** 已经当场回答的问题，模型在下一版里又列出来时去掉。 */
export function dropAnswered(questions, handled) {
  const answered = (handled ?? []).filter((item) => item.answered);
  return questions.filter((text) => !isHandled(answered, "question", text));
}
