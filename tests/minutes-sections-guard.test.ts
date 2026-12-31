import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { MinutesSections } from "../src/components/MinutesSections";
import type { TranscriptSegment } from "../src/types";

// 真实 TranscriptPanel 链到 api.ts，模块顶层读取 window（Electron 桥）；这里只需要它的时间格式化。
vi.mock("../src/components/TranscriptPanel", () => ({
  formatTranscriptTime: (ms: number) => `${String(Math.floor(ms / 60_000)).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`
}));

vi.mock("../src/lib/api", () => ({ api: {} }));

describe("MinutesSections guards model output", () => {
  it("skips null chapters, null points and broken tables instead of crashing the page", () => {
    const transcript = [{ id: "s1", startMs: 61_000, endMs: 62_000, speakerName: "甲", text: "x", status: "final" }] as TranscriptSegment[];
    const sections = [
      null,
      { title: "仅表格", table: { columns: ["区域", 3], rows: [["华东", null], null] } },
      { title: "坏要点", points: [null, { text: 12 }, { heading: "保留", text: "这条", evidenceSegmentId: "s1" }, { text: { nested: true } }] },
      { title: "坏表格", table: { columns: "x" }, points: "y" }
    ];
    const html = renderToStaticMarkup(createElement(MinutesSections, { sections: sections as never, transcript, onJump: () => undefined }));
    expect(html).toContain("<h3>仅表格</h3>");
    expect(html).toContain('<th scope="col">3</th>');
    expect(html).toContain("<td>—</td>");
    expect(html).toContain("<p>12</p>");
    expect(html).toContain("<strong>保留</strong><p>这条</p>");
    expect(html).not.toContain("nested");
    expect(html).toContain("<h3>坏表格</h3>");
  });
});
