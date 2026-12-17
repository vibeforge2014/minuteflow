import { describe, expect, it } from "vitest";
import {
  parseCollapsedGroups,
  parseTranslate,
  resolveSwipe,
  rubberBand,
  staggerDelay,
  swipeDisplay,
  SWIPE_COMMIT_RATIO,
  SWIPE_FREE_RATIO
} from "../src/lib/list-motion";

describe("会议库横扫手势", () => {
  it("自由区间内一比一跟手，越界后橡皮筋且永远到不了极限", () => {
    const width = 200;
    expect(swipeDisplay(40, width)).toBe(40);
    expect(swipeDisplay(-40, width)).toBe(-40);
    const free = width * SWIPE_FREE_RATIO;
    const far = swipeDisplay(free + 1_000, width);
    expect(far).toBeGreaterThan(free);
    expect(far).toBeLessThan(free + width * 0.18);
    expect(swipeDisplay(-(free + 1_000), width)).toBeCloseTo(-far);
  });

  it("橡皮筋单调递增、保留方向", () => {
    expect(rubberBand(0, 80)).toBe(0);
    expect(rubberBand(10, 80)).toBeLessThan(rubberBand(20, 80));
    expect(rubberBand(-30, 80)).toBeLessThan(0);
    expect(rubberBand(10, 0)).toBe(0);
  });

  it("越过阈值才执行：向右收藏，向左移到最近删除", () => {
    const width = 200;
    const threshold = width * SWIPE_COMMIT_RATIO;
    expect(resolveSwipe(threshold - 1, width)).toBeNull();
    expect(resolveSwipe(threshold + 1, width)).toBe("favorite");
    expect(resolveSwipe(-(threshold + 1), width)).toBe("delete");
    expect(resolveSwipe(100, 0)).toBeNull();
  });
});

describe("列表动效工具", () => {
  it("解析计算样式里的 translate", () => {
    expect(parseTranslate("none")).toEqual({ x: 0, y: 0 });
    expect(parseTranslate("")).toEqual({ x: 0, y: 0 });
    expect(parseTranslate("12px")).toEqual({ x: 12, y: 0 });
    expect(parseTranslate("-3.5px 40px")).toEqual({ x: -3.5, y: 40 });
  });

  it("换范围时的依次显现延迟有上限", () => {
    expect(staggerDelay(0)).toBe(0);
    expect(staggerDelay(2)).toBe(44);
    expect(staggerDelay(100)).toBe(staggerDelay(9));
    expect(staggerDelay(-3)).toBe(0);
  });

  it("折叠分组的持久化只接受已知分组", () => {
    expect(parseCollapsedGroups(null)).toEqual(new Set());
    expect(parseCollapsedGroups("not json")).toEqual(new Set());
    expect(parseCollapsedGroups("{}")).toEqual(new Set());
    expect(parseCollapsedGroups(JSON.stringify(["favorites", "earlier", "bogus", 3]))).toEqual(new Set(["favorites", "earlier"]));
  });
});
