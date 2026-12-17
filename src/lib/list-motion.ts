/**
 * 会议库列表动效的纯计算：橡皮筋阻尼、触控板横扫的判定、FLIP 位移解析与分组折叠的持久化。
 *
 * 所属层：渲染层纯工具函数（供 hooks/useLibraryMotion 与单元测试使用），不读写 DOM。
 */

/** 与 UIScrollView 相同的阻尼曲线：越拉阻力越大，永远拉不到 limit。 */
export function rubberBand(offset: number, limit: number) {
  if (limit <= 0) return 0;
  const sign = Math.sign(offset);
  const distance = Math.abs(offset);
  return sign * (1 - 1 / ((distance * 0.55) / limit + 1)) * limit;
}

/** 横扫可自由跟手的距离占行宽的比例；超出后进入橡皮筋阻尼。 */
export const SWIPE_FREE_RATIO = 0.62;
/** 松手时位移超过行宽的这个比例才执行动作，否则弹回。 */
export const SWIPE_COMMIT_RATIO = 0.36;

/** 原始累计位移 → 屏幕上的位移：自由区间内一比一跟手，越界后橡皮筋。 */
export function swipeDisplay(raw: number, width: number) {
  const free = width * SWIPE_FREE_RATIO;
  const distance = Math.abs(raw);
  if (distance <= free) return raw;
  return Math.sign(raw) * (free + rubberBand(distance - free, width * 0.18));
}

export type SwipeAction = "favorite" | "delete";

/** 向右扫是收藏（左侧露出星标），向左扫是移到最近删除（右侧露出垃圾桶）。 */
export function resolveSwipe(display: number, width: number): SwipeAction | null {
  if (width <= 0 || Math.abs(display) < width * SWIPE_COMMIT_RATIO) return null;
  return display > 0 ? "favorite" : "delete";
}

/** 解析 getComputedStyle(el).translate（"none" / "12px" / "12px -4px"）为像素位移。 */
export function parseTranslate(value: string | null | undefined) {
  if (!value || value === "none") return { x: 0, y: 0 };
  const [x = "0", y = "0"] = value.trim().split(/\s+/);
  const read = (part: string) => {
    const number = Number.parseFloat(part);
    return Number.isFinite(number) ? number : 0;
  };
  return { x: read(x), y: read(y) };
}

/** 换范围（切主题 / 搜索）时新出现的行依次显现的延迟：前几行错开，之后封顶，长列表不会拖尾。 */
export function staggerDelay(index: number, step = 22, cap = 9) {
  return Math.min(Math.max(index, 0), cap) * step;
}

const GROUP_KEYS = new Set(["favorites", "today", "week", "earlier"]);
export const COLLAPSED_GROUPS_KEY = "minuteflow:library:collapsed-groups";

/** 读取持久化的折叠分组；损坏或未知的值一律忽略。 */
export function parseCollapsedGroups(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return new Set();
    return new Set(value.filter((key): key is string => typeof key === "string" && GROUP_KEYS.has(key)));
  } catch {
    return new Set();
  }
}
