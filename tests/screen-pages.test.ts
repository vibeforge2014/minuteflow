import { describe, expect, it } from "vitest";
import {
  createPageDetector, extendPageSpans, grayGrid, layoutPageText, matchScreenPage, SCREEN_GRID
} from "../shared/screen-pages.mjs";
import type { PageBox } from "../shared/screen-pages.mjs";

const { width, height } = SCREEN_GRID;

/** 用一个数当种子画一页：不同的页，约三分之一的格子深浅不同。 */
function slide(seed: number, camera?: number) {
  const grid = new Uint8Array(width * height).fill(240);
  for (let cell = 0; cell < grid.length; cell += 1) if ((cell * 7 + seed * 13) % 3 === 0) grid[cell] = 60 + ((cell + seed * 31) % 90);
  if (camera !== undefined) for (let y = 0; y < 12; y += 1) for (let x = 0; x < 18; x += 1) grid[y * width + x] = (camera * 47 + x * 5 + y * 3) % 255;
  return grid;
}

function run(frames: Uint8Array[], stepMs = 2_000) {
  const detector = createPageDetector();
  return frames.flatMap((grid, index) => {
    const hit = detector.push(grid, index * stepMs);
    return hit ? [{ at: index * stepMs, ...hit }] : [];
  });
}

describe("画面停住了没有", () => {
  it("翻页后停住才截图，时间记在画面开始变化的那一刻", () => {
    const hits = run([slide(1), slide(1), slide(1), slide(1), slide(2), slide(2), slide(2), slide(2)]);
    expect(hits.map(({ at, reason, sinceMs }) => [at, reason, sinceMs])).toEqual([[4_000, "settled", 0], [12_000, "settled", 8_000]]);
  });

  it("角落里的摄像头一直在动，不妨碍认出翻页", () => {
    const frames = [...Array.from({ length: 8 }, (_, index) => slide(1, index)), ...Array.from({ length: 8 }, (_, index) => slide(2, index + 8))];
    const settled = run(frames).filter((hit) => hit.reason === "settled");
    expect(settled).toHaveLength(2);
    expect(settled[1].sinceMs).toBe(16_000);
  });

  it("整个画面都在动时不截图", () => {
    expect(run(Array.from({ length: 12 }, (_, index) => slide(index)))).toEqual([]);
  });

  it("静止时每 10 秒再认一次字", () => {
    const hits = run(Array.from({ length: 14 }, () => slide(1)));
    expect(hits.map((hit) => hit.reason)).toEqual(["settled", "recheck", "recheck"]);
  });

  it("灰度按亮度加权", () => {
    const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
    rgba[0] = 0; rgba[1] = 0; rgba[2] = 0;
    const grid = grayGrid(rgba);
    expect(grid[0]).toBe(0);
    expect(grid[1]).toBeGreaterThan(250);
  });
});

/** 一行一个文字框，从上到下排。 */
const page = (id: string, lines: string[], shift = 0): { id: string; boxes: PageBox[] } => ({
  id,
  boxes: lines.map((text, index) => ({ text, x: 0.08, y: 0.06 + index * 0.08 + shift, w: text.length * 0.02, h: index ? 0.03 : 0.06 }))
});

const renewal = ["三季度续约情况", "整体续约率 82%", "华东大区 91%", "华南大区 74%", "主要流失原因", "价格调整", "竞品替换", "负责人 周敏", "鼎信科技 内部资料"];

describe("这是哪一页", () => {
  const current = page("a", renewal);

  it("数字改了算同一页，换成新图", () => {
    const next = renewal.map((line) => line.replace("82%", "79%").replace("74%", "71%"));
    expect(matchScreenPage([current], current, page("x", next).boxes)).toEqual({ outcome: "continued", pageId: "a" });
  });

  it("一条一条出现的内容算同一页", () => {
    const start = page("a", renewal.slice(0, 4));
    expect(matchScreenPage([start], start, current.boxes)).toEqual({ outcome: "continued", pageId: "a" });
  });

  it("没有变化时只记时间", () => {
    expect(matchScreenPage([current], current, page("x", renewal).boxes).outcome).toBe("same");
  });

  it("同一个模板的另一页是新的一页", () => {
    const next = ["四季度重点项目", "客户成功平台", "数据迁移", "上线时间 11 月", "预算 120 万", "风险", "接口延期", "负责人 赵宇", "鼎信科技 内部资料"];
    expect(matchScreenPage([current], current, page("x", next).boxes).outcome).toBe("new");
  });

  it("字段相同、标题和数字不同的两张表不会并成一页", () => {
    const table = (region: string, numbers: string[]) => [`${region}销售情况`, `新签金额 ${numbers[0]}`, `续约金额 ${numbers[1]}`, `回款金额 ${numbers[2]}`, `客户数量 ${numbers[3]}`];
    const east = page("a", table("华东大区", ["320", "180", "410", "56"]));
    expect(matchScreenPage([east], east, page("x", table("华南大区", ["210", "95", "260", "31"])).boxes).outcome).toBe("new");
  });

  it("看板整屏数字刷新算同一页", () => {
    const board = (numbers: number[]) => ["实时看板", ...["在线人数", "订单数量", "支付金额", "退款笔数", "平均时延"].map((label, index) => `${label} ${numbers[index]}`)];
    const before = page("a", board([1203, 88, 40210, 3, 120]));
    expect(matchScreenPage([before], before, page("x", board([1377, 95, 43900, 4, 131])).boxes).outcome).toBe("continued");
  });

  it("封面的字挪到页脚后，下一页不会盖掉封面", () => {
    const cover = page("a", ["鼎信科技季度汇报", "二零二六年", "周敏"]);
    const next: PageBox[] = [...page("x", ["整体续约率", "华东大区 91%", "主要流失原因"]).boxes, { text: "鼎信科技季度汇报 二零二六年 周敏", x: 0.6, y: 0.95, w: 0.3, h: 0.02 }];
    expect(matchScreenPage([cover], cover, next).outcome).toBe("new");
  });

  it("翻回讲过的页只记时间", () => {
    const later = page("b", ["四季度重点项目", "客户成功平台", "数据迁移", "上线时间 11 月", "预算 120 万"]);
    expect(matchScreenPage([current, later], later, page("x", renewal).boxes)).toEqual({ outcome: "back", pageId: "a" });
  });

  it("长文档滚到下一屏时另起一页，前面的内容留着", () => {
    const paragraphs = Array.from({ length: 16 }, (_, index) => `第${"一二三四五六七八九十甲乙丙丁戊己"[index]}条约定内容${"天地玄黄宇宙洪荒日月盈昃辰宿列张"[index]}`);
    const top = page("a", paragraphs.slice(0, 10));
    expect(matchScreenPage([top], top, page("x", paragraphs.slice(6, 16)).boxes).outcome).toBe("new");
  });

  it("几乎没有文字的画面不自动收录", () => {
    expect(matchScreenPage([], null, page("x", ["周敏"]).boxes).outcome).toBe("empty");
  });
});

describe("文字排版与时间段", () => {
  it("按位置把表格重新拼成行", () => {
    const column = (x: number, texts: string[]) => texts.map((text, index) => ({ text, x, y: 0.2 + index * 0.1, w: 0.1, h: 0.04 }));
    expect(layoutPageText([...column(0.1, ["大区", "华东", "华南"]), ...column(0.5, ["续约率", "91%", "74%"])]))
      .toBe("大区 | 续约率\n华东 | 91%\n华南 | 74%");
  });

  it("持续展示并成一段，翻走再翻回来另记一段", () => {
    const spans = extendPageSpans(extendPageSpans([], 1_000, 5_000), 5_000, 15_000);
    expect(spans).toEqual([{ startMs: 1_000, endMs: 15_000 }]);
    expect(extendPageSpans(spans, 60_000, 62_000)).toHaveLength(2);
  });
});
