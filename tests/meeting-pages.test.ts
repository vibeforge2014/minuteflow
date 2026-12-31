import { describe, expect, it } from "vitest";
import {
  buildPageLines, locateOnPage, normalizePageReading, numberPages, pageAtTime, pageEvidenceId, pageFullText,
  pageIdFromEvidence, screenTerms, suggestsImageReading, verifiedPageText
} from "../shared/meeting-pages.mjs";
import type { MeetingPage } from "../src/types";

const page = (id: string, startMs: number, patch: Partial<MeetingPage> = {}): MeetingPage => ({
  id, meetingId: "m", source: "screen", startMs, spans: [{ startMs, endMs: startMs + 60_000 }], width: 1920, height: 1080,
  text: "", boxes: [], url: "", createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z", ...patch
});
const box = (text: string, x: number, y: number, w = 0.2, h = 0.04) => ({ text, x, y, w, h });

describe("编号与时间", () => {
  it("按出现先后编号，证据 id 带前缀", () => {
    expect(numberPages([page("b", 60_000), page("a", 0)]).map((item) => [item.label, item.page.id])).toEqual([["P1", "a"], ["P2", "b"]]);
    expect(pageIdFromEvidence(pageEvidenceId("a"))).toBe("a");
    expect(pageIdFromEvidence("segment-1")).toBeNull();
  });

  it("翻回旧页时，那段时间显示的是旧页；照片不参与", () => {
    const pages = [
      page("a", 0, { spans: [{ startMs: 0, endMs: 10_000 }, { startMs: 30_000, endMs: 40_000 }] }),
      page("b", 10_000, { spans: [{ startMs: 10_000, endMs: 30_000 }] }),
      page("p", 35_000, { source: "photo" })
    ];
    expect([5_000, 20_000, 36_000, 50_000].map((ms) => pageAtTime(pages, ms)?.id)).toEqual(["a", "b", "a", undefined]);
  });
});

describe("读图结果核对", () => {
  const text = "三季度续约率\n华东 91%\n华南 74%";
  it("本机文字里没有的数字标为未核对", () => {
    const reading = normalizePageReading({ kind: "chart", title: "续约率", facts: ["华东续约率 91%，高于华南", "华北续约率 88%"] }, text);
    expect(reading.facts).toEqual([{ text: "华东续约率 91%，高于华南" }, { text: "华北续约率 88%", unverified: true }]);
    expect(verifiedPageText({ text, reading })).not.toContain("88%");
    expect(pageFullText({ text, reading })).toContain("88%");
  });

  it("手写白板本机认不出来，全部算未核对", () => {
    const reading = normalizePageReading({ kind: "whiteboard", title: "上线步骤", facts: ["先灰度一个大区", "周五前全量"] }, "");
    expect(reading.facts.every((fact) => fact.unverified)).toBe(true);
  });

  it("表格里有一格对不上，整张表标为未核对；列数不够的表丢掉", () => {
    const table = { columns: ["大区", "续约率"], rows: [["华东", "91%"], ["华南", "47%"]] };
    expect(normalizePageReading({ facts: [], table }, text).table?.unverified).toBe(true);
    expect(normalizePageReading({ facts: [], table: { columns: ["大区", "续约率"], rows: [["华东", "91%"], ["华南", "74%"]] } }, text).table?.unverified).toBeUndefined();
    expect(normalizePageReading({ facts: [], table: { columns: ["大区"], rows: [["华东"]] } }, text).table).toBeUndefined();
  });

  it("照片和短标签很多的图值得看图，成段文字不需要", () => {
    expect(suggestsImageReading(page("p", 0, { source: "photo" }))).toBe(true);
    expect(suggestsImageReading(page("c", 0, { boxes: ["Q1", "Q2", "Q3", "Q4", "0", "50", "100", "华东", "华南"].map((label, index) => box(label, 0.1, index * 0.1)) }))).toBe(true);
    expect(suggestsImageReading(page("t", 0, { boxes: ["三季度整体续约率为百分之八十二", "主要流失原因是价格调整", "竞品在华南大区低价替换", "下季度目标恢复到八十五"].map((label, index) => box(label, 0.1, index * 0.1)) }))).toBe(false);
    // 数字表格也全是短字，但每一格都认得出来。
    const cells = [["区域", "目标", "实际"], ["华东", "400", "320"], ["华南", "300", "280"], ["西北", "120", "58"]];
    expect(suggestsImageReading(page("g", 0, { boxes: cells.flatMap((row, line) => row.map((cell, column) => box(cell, 0.1 + column * 0.3, 0.2 + line * 0.1))) }))).toBe(false);
    // 柱状图：数值在柱顶高低不一，只有底部的名称排成一行。
    const bars = [["华东", 0.4], ["华南", 0.5], ["西北", 0.2], ["海外", 0.65]] as const;
    expect(suggestsImageReading(page("b", 0, { boxes: [box("新增客户", 0.05, 0.05), ...bars.flatMap(([name, top], column) => [box(String(column * 7 + 11), 0.1 + column * 0.2, top), box(name, 0.1 + column * 0.2, 0.9)])] }))).toBe(true);
    expect(suggestsImageReading(page("p", 0, { source: "photo", reading: { kind: "whiteboard", title: "", facts: [] } }))).toBe(false);
  });
});

describe("写进提示词", () => {
  it("一页一行，没有文字的页跳过", () => {
    const lines = buildPageLines([page("a", 65_000, { text: "续约率\n华东 | 91%" }), page("b", 90_000)]);
    expect(lines.map((line) => line.text)).toEqual(["[P1 01:05] 画面：续约率 ⏎ 华东 | 91%"]);
    expect(lines[0].id).toBe("page:a");
  });

  it("超出预算时缩短，仍放不下先舍去一闪而过的页，保留照片，编号不变", () => {
    const long = "内容".repeat(400);
    const pages = [
      page("a", 0, { text: long }), page("b", 60_000, { text: long, spans: [{ startMs: 60_000, endMs: 62_000 }] }),
      page("c", 90_000, { text: long, source: "photo", spans: [{ startMs: 90_000, endMs: 90_000 }] })
    ];
    const lines = buildPageLines(pages, { maxChars: 420 });
    expect(lines.map((line) => line.label)).toEqual(["P1", "P3"]);
    expect(lines.reduce((sum, line) => sum + line.text.length, 0)).toBeLessThanOrEqual(480);
  });
});

describe("屏幕上的专名", () => {
  it("只收像专名的词，不收整句、两字词和普通英文", () => {
    const terms = screenTerms([{ boxes: [box("续约率（华东）", 0, 0), box("MinuteFlow Contact", 0, 0.1), box("CONTACT GMV", 0, 0.2), box("本季度我们需要重点关注的问题", 0, 0.3), box("SKU17", 0, 0.4)] }]);
    expect(terms.sort()).toEqual(["GMV", "MinuteFlow", "SKU17", "续约率"].sort());
  });
});

describe("在图上圈出来", () => {
  const boxes = [box("华东续约率", 0.1, 0.2), box("91%", 0.5, 0.2), box("华南续约率", 0.1, 0.3), box("74%", 0.5, 0.3), box("目标 91%", 0.1, 0.6)];
  it("同一个数出现两处时，圈旁边的字对得上的那处", () => {
    const [rect] = locateOnPage(boxes, "华东续约率达到 91%");
    expect(rect.x).toBeCloseTo(0.5);
    expect(rect.y).toBeCloseTo(0.2);
  });
  it("没有数字时圈相同的文字，都对不上就不圈", () => {
    expect(locateOnPage(boxes, "华南续约率最低")[0]).toMatchObject({ y: 0.3 });
    expect(locateOnPage(boxes, "下周再议")).toEqual([]);
  });
});
