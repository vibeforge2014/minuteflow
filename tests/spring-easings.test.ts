import { describe, expect, it } from "vitest";
import { SPRINGS, solveSpring, springTokens, toLinearEasing } from "../scripts/design/generate-spring-easings.mjs";

describe("弹簧缓动生成", () => {
  it("临界阻尼不过冲、欠阻尼有过冲，且都收敛到 1", () => {
    const critical = solveSpring(SPRINGS.smooth).trace;
    const bouncy = solveSpring(SPRINGS.bouncy).trace;
    expect(Math.max(...critical)).toBeLessThanOrEqual(1.0001);
    expect(Math.max(...bouncy)).toBeGreaterThan(1.02);
    expect(critical.at(-1)).toBeCloseTo(1, 2);
    expect(bouncy.at(-1)).toBeCloseTo(1, 2);
  });

  it("response 越大自然时长越长", () => {
    const fast = solveSpring({ response: 0.25, damping: 0.9 }).durationMs;
    const slow = solveSpring({ response: 0.6, damping: 0.9 }).durationMs;
    expect(slow).toBeGreaterThan(fast);
  });

  it("输出合法的 linear() 并以 0 开始、1 结束", () => {
    for (const { easing } of springTokens()) {
      expect(easing).toMatch(/^linear\(0, .+, 1\)$/);
    }
    expect(toLinearEasing([0, 0.8, 1], 2)).toBe("linear(0, 0.8 50%, 1)");
    // 共线的中间点被省略
    expect(toLinearEasing([0, 0.5, 1], 2)).toBe("linear(0, 1)");
  });
});
