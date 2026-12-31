/**
 * 逐字时间：每个字是什么时候说的，用来把一段转写按说话人切开。
 *
 * 本机识别器会给出每个字的时间，以前没有留下来，一段十几秒的转写只能整段归给一个人，
 * 「谁来改？」「我来。」就都算在问的人头上。这里把时间留下，再按谁在说话切开。
 * 全是纯函数；时间一律是毫秒，timing = { text, at }，at[i] 是第 i 个字开始的时刻。
 */

const VISIBLE = /[\p{L}\p{N}]/u;
/** 相邻两个字的起点隔这么久，中间就算停顿（一个字本身约 0.2 秒）。 */
const PAUSE_MS = 420;
/** 最后一个字按这么长算。 */
const LAST_CHARACTER_MS = 240;
/** 字的时间和说话的起止对不齐时，允许差这么多。 */
const EDGE_MS = 300;

const visible = (text) => [...String(text ?? "").toLowerCase()].filter((char) => VISIBLE.test(char));

/** 识别结果里的 token 与时间（秒）→ 逐字时间；没有时间时返回 null。 */
export function timingFromTokens(tokens, timestamps, offsetMs = 0) {
  if (!Array.isArray(tokens) || !Array.isArray(timestamps) || !tokens.length || tokens.length !== timestamps.length) return null;
  let text = "";
  const at = [];
  tokens.forEach((token, index) => {
    for (const char of visible(String(token).replace(/@@$/, ""))) {
      text += char;
      at.push(Math.round(offsetMs + Number(timestamps[index]) * 1_000));
    }
  });
  return text ? { text, at } : null;
}

/**
 * 一次识别的结果 → 逐字时间。sherpa 给每个字的时间，Apple 给每个词的时间。
 * Whisper 只给一句话的起止，句子里的字按长短估，标成 loose：这样的一小句只整句归人，不从中间切。
 */
export function timingFromResult(result, offsetMs = 0) {
  const exact = timingFromTokens(result?.tokens, result?.timestamps, offsetMs);
  if (exact) return exact;
  let text = "";
  const at = [];
  const unit = [];
  let units = 0;
  for (const segment of result?.segments ?? []) {
    const startMs = Number(segment.startMs);
    const endMs = Number(segment.endMs);
    if (!(endMs > startMs)) continue;
    const step = (endMs - startMs) / Math.max(1, visible(segment.text).length);
    let index = 0;
    for (const clause of String(segment.text).split(/(?<=[，,；;。！？!?…])/)) {
      const chars = visible(clause);
      for (const char of chars) {
        text += char;
        at.push(Math.round(offsetMs + startMs + step * index));
        unit.push(units);
        index += 1;
      }
      if (chars.length) units += 1;
    }
  }
  return text ? { text, at, unit } : null;
}

/** 逐字对齐，返回 left 的每个字对应 right 里的第几个字（没对上为 -1）。 */
export function alignCharacters(left, right) {
  const width = right.length + 1;
  const cost = new Uint16Array((left.length + 1) * width);
  for (let column = 0; column < width; column += 1) cost[column] = column;
  for (let row = 1; row <= left.length; row += 1) {
    cost[row * width] = row;
    for (let column = 1; column < width; column += 1) {
      const swap = cost[(row - 1) * width + column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1);
      cost[row * width + column] = Math.min(swap, cost[(row - 1) * width + column] + 1, cost[row * width + column - 1] + 1);
    }
  }
  const matched = new Array(left.length).fill(-1);
  let row = left.length;
  let column = right.length;
  while (row > 0 && column > 0) {
    const same = left[row - 1] === right[column - 1];
    if (cost[row * width + column] === cost[(row - 1) * width + column - 1] + (same ? 0 : 1)) {
      if (same) matched[row - 1] = column - 1;
      row -= 1;
      column -= 1;
    } else if (cost[row * width + column] === cost[(row - 1) * width + column] + 1) row -= 1;
    else column -= 1;
  }
  return matched;
}

/** 从停顿处断开的说话区间。times 是逐字的开始时刻。 */
export function speechSpans(times) {
  const spans = [];
  times.forEach((startMs, index) => {
    const next = times[index + 1] ?? Infinity;
    const endMs = Math.min(next, startMs + LAST_CHARACTER_MS);
    const last = spans.at(-1);
    if (last && index > 0 && startMs - times[index - 1] < PAUSE_MS) last.endMs = endMs;
    else spans.push({ startMs, endMs });
  });
  return spans.map((span) => ({ startMs: Math.round(span.startMs), endMs: Math.round(Math.max(span.endMs, span.startMs + 1)) }));
}

/**
 * 段落里每个可见字的时间。文字可能已被改过错字、换过术语，对不上的字按前后两个对上的字估。
 * 对上的不到一半时返回 null，说明时间不是这段话的。
 * @returns {{at: number[], unit: Array<string|null>}|null} unit 相同的字必须归同一个人
 */
export function placeCharacters(segment, timings) {
  const chars = visible(segment.text);
  if (!chars.length) return null;
  const pool = [];
  for (const timing of timings) {
    if (timing.at[0] > segment.endMs + EDGE_MS || timing.at.at(-1) < segment.startMs - EDGE_MS) continue;
    [...timing.text].forEach((char, index) => {
      const at = timing.at[index];
      if (at < segment.startMs - EDGE_MS || at > segment.endMs + EDGE_MS) return;
      pool.push({ char, at, unit: timing.unit ? `${timing.at[0]}:${timing.unit[index]}` : null });
    });
  }
  const matched = alignCharacters(chars, pool.map((item) => item.char));
  const anchors = matched.flatMap((index, position) => (index < 0 ? [] : [{ position, at: pool[index].at }]));
  if (anchors.length * 2 < chars.length) return null;
  let next = 0;
  const at = chars.map((_, position) => {
    while (next < anchors.length && anchors[next].position < position) next += 1;
    const after = anchors[next];
    if (after?.position === position) return after.at;
    const before = anchors[next - 1];
    if (!before) return after.at;
    if (!after) return before.at + (position - before.position) * LAST_CHARACTER_MS;
    return Math.round(before.at + ((after.at - before.at) * (position - before.position)) / (after.position - before.position));
  });
  return { at, unit: matched.map((index) => pool[index]?.unit ?? null) };
}

/** 一条音轨上哪些时候有人在说话：有逐字时间的按停顿断开，没有的用整段的起止。 */
export function transcriptSpans(segments, timings) {
  return segments.flatMap((segment) => {
    const placed = timings.length ? placeCharacters(segment, timings) : null;
    return placed ? speechSpans(placed.at) : [{ startMs: segment.startMs, endMs: segment.endMs }];
  });
}

function speakerAt(time, turns, current) {
  let nearest = null;
  let gap = EDGE_MS;
  let active = null;
  for (const turn of turns) {
    if (turn.startMs > time + EDGE_MS) break;
    if (turn.startMs <= time && turn.endMs > time) {
      if (turn.speakerId === current?.speakerId) return turn;
      active = turn;
    } else {
      const distance = turn.startMs > time ? turn.startMs - time : time - turn.endMs;
      if (distance >= 0 && distance < gap) {
        gap = distance;
        nearest = turn;
      }
    }
  }
  return active ?? nearest;
}

/** 只知道整句起止的那些字：一小句里谁占得多就都归谁。 */
function settleUnits(picks, unit, keyOf) {
  for (let from = 0; from < picks.length;) {
    let to = from + 1;
    while (to < picks.length && unit[to] === unit[from]) to += 1;
    if (unit[from] !== null && to - from > 1) {
      const counts = new Map();
      for (const turn of picks.slice(from, to)) counts.set(keyOf(turn), { turn, count: (counts.get(keyOf(turn))?.count ?? 0) + 1 });
      const { turn } = [...counts.values()].sort((left, right) => right.count - left.count)[0];
      picks.fill(turn, from, to);
    }
    from = to;
  }
}

/**
 * 按谁在说话把一段转写切开。
 * @param {object} segment 转写段落
 * @param {{at: number[], unit: Array<string|null>}} placed placeCharacters 的结果
 * @param {Array<{startMs: number, endMs: number, speakerId: string}>} turns 按开始时间排序
 * @returns {Array<{text: string, startMs: number, endMs: number, turn: object|null}>} turn 为 null 表示这几个字没有人的声音对得上
 */
export function splitBySpeaker(segment, { at: times, unit }, turns) {
  const near = turns.filter((turn) => turn.endMs >= segment.startMs - EDGE_MS && turn.startMs <= segment.endMs + EDGE_MS);
  const picks = [];
  times.forEach((time, index) => {
    const middle = time + Math.min(LAST_CHARACTER_MS, Math.max(1, (times[index + 1] ?? Infinity) - time)) / 2;
    picks.push(speakerAt(middle, near, picks.at(-1)));
  });
  const keyOf = (turn) => turn?.speakerId ?? "";
  settleUnits(picks, unit, keyOf);
  // 换人的位置挪到附近最长的停顿上：字的时间和声音的起止常差一两个字。
  for (let index = 1; index < picks.length; index += 1) {
    if (keyOf(picks[index]) === keyOf(picks[index - 1])) continue;
    const gapBefore = (position) => times[position] - times[position - 1];
    let best = index;
    for (const candidate of [index - 1, index + 1, index - 2, index + 2]) {
      if (candidate < 1 || candidate >= picks.length) continue;
      const [from, to] = candidate < index ? [candidate, index] : [index, candidate];
      const moved = picks.slice(from, to);
      // 只挪边界，不能吞掉夹在中间的另一句。
      if (!moved.every((turn) => keyOf(turn) === keyOf(moved[0]))) continue;
      if (candidate > index && candidate < picks.length && keyOf(picks[candidate]) !== keyOf(picks[index])) continue;
      if (candidate < index && candidate - 1 >= 0 && keyOf(picks[candidate - 1]) !== keyOf(picks[index - 1])) continue;
      if (gapBefore(candidate) >= PAUSE_MS && gapBefore(candidate) > gapBefore(best)) best = candidate;
    }
    if (best < index) for (let position = best; position < index; position += 1) picks[position] = picks[index];
    if (best > index) {
      for (let position = index; position < best; position += 1) picks[position] = picks[index - 1];
      index = best;
    }
  }
  const pieces = [];
  let position = 0;
  let prefix = "";
  for (const char of segment.text) {
    const last = pieces.at(-1);
    if (!VISIBLE.test(char)) {
      if (last) last.text += char;
      else prefix += char;
      continue;
    }
    // toLowerCase 可能让个别字符变长，按上限取。
    const index = Math.min(position, picks.length - 1);
    const turn = picks[index];
    if (last && keyOf(last.turn) === keyOf(turn)) {
      last.text += char;
      last.lastMs = times[index];
    } else {
      pieces.push({ text: prefix + char, startMs: times[index], lastMs: times[index], turn });
      prefix = "";
    }
    position += 1;
  }
  return pieces.map((piece, index) => ({
    text: piece.text.trim(),
    startMs: index === 0 ? segment.startMs : piece.startMs,
    endMs: index === pieces.length - 1 ? segment.endMs : Math.max(piece.startMs + 1, Math.min(piece.lastMs + LAST_CHARACTER_MS, pieces[index + 1].startMs)),
    turn: piece.turn
  }));
}
