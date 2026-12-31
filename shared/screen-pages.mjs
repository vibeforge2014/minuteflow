/**
 * 画面分页（纯逻辑，渲染层与主进程共用）：什么时候该看一眼窗口，看到的是新的一页还是老的一页。
 *
 * 分两步，因为像素和文字各有一半看不清：
 * 1. 渲染层每 2 秒把窗口缩成 96×54 的灰度网格，只用来判断「画面停住了没有」。一直在动的
 *    区域（摄像头、进度条）先遮掉。小字里的一个数变了，网格看不出来，所以静止时每 10 秒也认一次字。
 * 2. 主进程认完字，按「旧页的字还有多少留在原来的位置」判断是同一页、翻回旧页还是新的一页。
 *    只比文字不比位置会把滚动过的长文档并成一页，前面的内容就丢了。
 */
export const SCREEN_GRID = Object.freeze({ width: 96, height: 54 });
export const SCREEN_SAMPLE_MS = 2_000;
export const SCREEN_RECHECK_MS = 10_000;
/** 一场会议自动收录的页数上限，防止不停变化的画面把磁盘写满。 */
export const SCREEN_PAGE_LIMIT = 200;

const CELLS = SCREEN_GRID.width * SCREEN_GRID.height;
const CELL_DELTA = 12;
const HISTORY = 8;
const ACTIVE_TIMES = 3;
const STILL_SHARE = 0.006;
const MASK_LIMIT = 0.4;
const STILL_FRAMES = 2;

/** RGBA 像素（96×54）→ 灰度网格。 */
export function grayGrid(rgba) {
  const grid = new Uint8Array(CELLS);
  for (let cell = 0; cell < CELLS; cell += 1) {
    const at = cell * 4;
    grid[cell] = (rgba[at] * 77 + rgba[at + 1] * 150 + rgba[at + 2] * 29) >> 8;
  }
  return grid;
}

/** 最近几帧里反复变化的格子，连同四周一圈。 */
function activeMask(history) {
  const times = new Uint8Array(CELLS);
  for (const changed of history) for (let cell = 0; cell < CELLS; cell += 1) times[cell] += changed[cell];
  const mask = new Uint8Array(CELLS);
  const { width, height } = SCREEN_GRID;
  for (let cell = 0; cell < CELLS; cell += 1) {
    if (times[cell] < ACTIVE_TIMES) continue;
    const column = cell % width;
    const row = (cell - column) / width;
    for (let y = Math.max(0, row - 1); y <= Math.min(height - 1, row + 1); y += 1) {
      for (let x = Math.max(0, column - 1); x <= Math.min(width - 1, column + 1); x += 1) mask[y * width + x] = 1;
    }
  }
  return mask;
}

function changedShare(left, right, mask) {
  let changed = 0;
  let counted = 0;
  for (let cell = 0; cell < CELLS; cell += 1) {
    if (mask[cell]) continue;
    counted += 1;
    if (Math.abs(left[cell] - right[cell]) > CELL_DELTA) changed += 1;
  }
  return counted ? changed / counted : 1;
}

/**
 * 逐帧喂入灰度网格，返回该不该截一张图：
 * - settled：画面变过、现在停住了，sinceMs 是开始变化的时刻，也就是这一页出现的时刻；
 * - recheck：画面没动，只是到了该再认一次字的时间。
 */
export function createPageDetector({ recheckMs = SCREEN_RECHECK_MS } = {}) {
  let previous = null;
  let captured = null;
  let capturedAt = 0;
  let movedAt = null;
  let still = 0;
  const history = [];
  return {
    push(grid, atMs) {
      if (!previous) {
        previous = grid;
        movedAt = atMs;
        return null;
      }
      const changed = new Uint8Array(CELLS);
      for (let cell = 0; cell < CELLS; cell += 1) changed[cell] = Math.abs(previous[cell] - grid[cell]) > CELL_DELTA ? 1 : 0;
      history.push(changed);
      if (history.length > HISTORY) history.shift();
      const mask = activeMask(history);
      const masked = mask.reduce((sum, value) => sum + value, 0) / CELLS;
      const moving = masked > MASK_LIMIT || changedShare(previous, grid, mask) >= STILL_SHARE;
      previous = grid;
      if (moving) {
        still = 0;
        movedAt ??= atMs;
        return null;
      }
      still += 1;
      if (still < STILL_FRAMES) return null;
      if (!captured || changedShare(captured, grid, mask) >= STILL_SHARE) {
        const sinceMs = movedAt ?? atMs;
        captured = grid;
        capturedAt = atMs;
        movedAt = null;
        return { reason: "settled", sinceMs };
      }
      movedAt = null;
      if (atMs - capturedAt < recheckMs) return null;
      capturedAt = atMs;
      return { reason: "recheck", sinceMs: atMs };
    }
  };
}

const WORD = /[\p{Script=Han}]{2,}|[a-z_]{2,}|[0-9][0-9,.%]*/gu;
const NUMBER = /^[0-9]/;
/** 旧页的字留在原位的比例：到这个数算同一页。实测同页改三个数是 80%，同模板的另一页是 28%。 */
const SAME_PAGE = 0.6;
/** 字很少的页（封面、章节页）页眉页脚占比高，门槛要更严。 */
const SPARSE_WORDS = 8;
const SPARSE_SAME_PAGE = 0.85;
const MIN_WORDS = 3;
const PLACE_TOLERANCE = 0.03;

function pageWords(boxes) {
  const words = new Map();
  let title = null;
  for (const box of boxes ?? []) {
    const text = String(box?.text ?? "").normalize("NFKC").toLowerCase();
    const place = { x: box.x, y: box.y + box.h / 2 };
    for (const word of text.match(WORD) ?? []) {
      const places = words.get(word);
      if (places) places.push(place);
      else words.set(word, [place]);
    }
    if (!title || box.h > title.h * 1.05) title = { text: text.replace(/\s+/g, ""), h: box.h };
  }
  return { words, title: title?.text ?? "" };
}

const near = (left, right) => Math.abs(left.x - right.x) <= PLACE_TOLERANCE && Math.abs(left.y - right.y) <= PLACE_TOLERANCE;

/** from 的字里，有多少还在 to 的同一位置。only 可以只看字或只看数。 */
function stayShare(from, to, only) {
  let total = 0;
  let stayed = 0;
  for (const [word, places] of from.words) {
    if (only && !only(word)) continue;
    total += 1;
    const there = to.words.get(word);
    if (there && places.some((place) => there.some((other) => near(place, other)))) stayed += 1;
  }
  return total ? stayed / total : 0;
}

function sharedWords(from, to) {
  let shared = 0;
  for (const word of from.words.keys()) if (to.words.has(word)) shared += 1;
  return from.words.size ? shared / from.words.size : 0;
}

const sameNumbers = (left, right) => {
  const numbers = (page) => [...page.words.keys()].filter((word) => NUMBER.test(word)).sort().join(" ");
  return numbers(left) === numbers(right);
};

/**
 * 判断刚认完字的画面属于哪一页。
 * @param {Array<{id: string, boxes: Array}>} pages 这场会议已收录的画面，按时间先后
 * @param {{id: string, boxes: Array} | null | undefined} current 正在展示的那一页
 * @returns {{outcome: "empty"|"same"|"continued"|"back"|"new", pageId?: string}}
 *   continued 要换成新图（内容补全或数字更新）；same 与 back 只记时间。
 */
export function matchScreenPage(pages, current, boxes) {
  const next = pageWords(boxes);
  if (next.words.size < MIN_WORDS) return { outcome: "empty" };
  if (current) {
    const now = pageWords(current.boxes);
    const stay = stayShare(now, next);
    const isLabel = (word) => !NUMBER.test(word);
    // 看板刷新：数字可能全变，但标题和所有字段名都在原处。
    const refreshed = now.title === next.title && stayShare(now, next, isLabel) >= 0.9 && stayShare(next, now, isLabel) >= 0.9;
    if (refreshed || stay >= (now.words.size < SPARSE_WORDS ? SPARSE_SAME_PAGE : SAME_PAGE)) {
      if (sharedWords(next, now) === 1 && sameNumbers(now, next)) return { outcome: "same", pageId: current.id };
      // 字变少了多半是被弹窗盖住或正在退场，留着更全的那张。
      if (next.words.size < now.words.size * 0.9) return { outcome: "same", pageId: current.id };
      return { outcome: "continued", pageId: current.id };
    }
    // 位置挪了但几乎没有新字：轻微滚动。继续滚下去，新字够多时才另起一页。
    if (sharedWords(next, now) >= 0.85 && sameNumbers(now, next)) return { outcome: "same", pageId: current.id };
  }
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    const page = pages[index];
    if (page.id === current?.id) continue;
    const old = pageWords(page.boxes);
    if (old.words.size >= MIN_WORDS && stayShare(old, next) >= 0.85 && stayShare(next, old) >= 0.85) return { outcome: "back", pageId: page.id };
  }
  return { outcome: "new" };
}

/**
 * 把逐行文字框拼成可读的文字。系统识别会把表格按列吐出来，这里按纵向位置重新归成行，
 * 同一行里离得远的两段用竖线隔开，表格的列关系才不会丢。
 */
export function layoutPageText(boxes) {
  const sorted = (boxes ?? []).filter((box) => String(box?.text ?? "").trim())
    .sort((left, right) => (left.y + left.h / 2) - (right.y + right.h / 2));
  const rows = [];
  for (const box of sorted) {
    const row = rows.at(-1);
    const middle = box.y + box.h / 2;
    if (row && middle >= row.top && middle <= row.bottom && box.h <= row.height * 2 && box.h >= row.height / 2) row.boxes.push(box);
    else rows.push({ top: box.y, bottom: box.y + box.h, height: box.h, boxes: [box] });
  }
  return rows.map((row) => {
    const line = row.boxes.sort((left, right) => left.x - right.x);
    return line.map((box, index) => {
      const text = String(box.text).replace(/\s+/g, " ").trim();
      if (!index) return text;
      const previous = line[index - 1];
      return (box.x - (previous.x + previous.w) > box.h * 0.6 ? " | " : " ") + text;
    }).join("");
  }).join("\n");
}

/** 记下一页又被展示了一段时间；紧挨着的两段并成一段。 */
export function extendPageSpans(spans, startMs, endMs) {
  const next = (spans ?? []).map((span) => ({ startMs: span.startMs, endMs: span.endMs }));
  const last = next.at(-1);
  const end = Math.max(startMs, endMs);
  if (last && startMs <= last.endMs + SCREEN_RECHECK_MS + SCREEN_SAMPLE_MS && startMs >= last.startMs) last.endMs = Math.max(last.endMs, end);
  else next.push({ startMs, endMs: end });
  return next;
}
