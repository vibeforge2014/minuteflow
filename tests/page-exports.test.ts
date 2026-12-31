import { describe, expect, it } from "vitest";
import { citedPages, markdown, printDocumentHtml, structuredExport } from "../shared/export-formatters.mjs";
import { citedPageIds, exportPages } from "../shared/meeting-pages.mjs";
import { placePages } from "../src/lib/page-placement";
import { storageCategories } from "../src/lib/storage-usage";
import type { MeetingPage, StorageReport, TranscriptSegment } from "../src/types";

const page = (id: string, startMs: number, text: string): MeetingPage => ({
  id, meetingId: "m", source: "screen", startMs, spans: [{ startMs, endMs: startMs + 5_000 }], width: 1920, height: 1080,
  text, boxes: [], url: "", createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z"
});
const pages = [page("b", 90_000, "灰度计划\n第一阶段 | 5%"), page("a", 30_000, "首屏加载\n1.7 秒"), page("c", 200_000, "没人引用")];
const segment = (id: string, startMs: number, endMs: number): TranscriptSegment => ({ id, startMs, endMs, text: id, speakerId: "s", speakerName: "我", track: "mixed", status: "final" }) as TranscriptSegment;
const meeting = {
  id: "m", title: "复盘", scheduledAt: "2026-12-23", participants: ["我"], durationSeconds: 300, goals: [], notes: [], transcript: [segment("s1", 0, 20_000)],
  pages: exportPages(pages),
  summary: {
    keyPoints: ["首屏降到 1.7 秒"], actionItems: [], decisions: ["先放 5%"],
    decisionEvidence: [{ text: "先放 5%", segmentId: "page:b" }], pageEvidence: [{ text: "首屏降到 1.7 秒", pageId: "page:a" }]
  }
};

describe("画面进导出", () => {
  it("从分散的证据字段里找出引用过的页", () => {
    expect([...citedPageIds(meeting.summary)].sort()).toEqual(["a", "b"]);
    expect(citedPages(meeting).map((item) => [item.label, item.id, item.file])).toEqual([["P1", "a", "P1.jpg"], ["P2", "b", "P2.jpg"]]);
  });

  it("只有勾选时才附画面，且不附没被引用的", () => {
    expect(markdown(meeting, { scope: "summary" })).not.toContain("引用的画面");
    const text = markdown(meeting, { scope: "summary", includePages: true });
    expect(text).toContain("![首屏加载（00:30）](<画面/P1.jpg>)");
    expect(text).toContain("![灰度计划（01:30）](<画面/P2.jpg>)");
    expect(text).not.toContain("没人引用");
    expect(markdown(meeting, { scope: "transcript", includePages: true })).not.toContain("引用的画面");
  });

  it("决策的出处是画面时写明是哪一刻的画面", () => {
    expect(structuredExport(meeting).decisions).toEqual(["先放 5%（画面 01:30）"]);
  });

  it("打印版转成图片，标题里的尖括号不会变成标签", () => {
    const risky = { ...meeting, pages: meeting.pages.map((item) => ({ ...item, title: "<script>x</script>" })) };
    const html = printDocumentHtml(risky, { scope: "summary", includePages: true, pageHref: (item) => item.file });
    expect(html).toContain('<img src="P1.jpg"');
    expect(html).not.toContain("<script>x");
  });
});

describe("画面插在转写的哪里", () => {
  const segments = [segment("s1", 0, 20_000), segment("s2", 20_000, 80_000), segment("s3", 100_000, 120_000)];
  it("排在它出现之后才说到一半的那段话之前，晚于全部段落的排在最后", () => {
    const slots = placePages([...pages].sort((left, right) => left.startMs - right.startMs), segments);
    expect(Object.fromEntries([...slots].map(([key, value]) => [key, value.map((item) => item.id)]))).toEqual({ s2: ["a"], s3: ["b"], "": ["c"] });
  });
  it("更早的段落没显示时，属于那部分的画面也不显示", () => {
    const slots = placePages([page("a", 30_000, ""), page("b", 110_500, "")], [segments[2]], true);
    expect([...slots.values()].flat().map((item) => item.id)).toEqual(["b"]);
  });
  it("没有转写时画面照样显示", () => {
    expect(placePages(pages, []).get("")).toHaveLength(3);
  });
});

it("存储空间把画面单列，已删除会议的画面算进最近删除", () => {
  const row = { title: "", scheduledAt: "2026-12-23", status: "complete", textBytes: 0, busy: false };
  const report = { databaseBytes: 1, models: [], ollama: [], cache: { parts: [], blockedReason: null }, generatedAt: "", totalBytes: 0, meetings: [
    { ...row, id: "a", audioBytes: 100, pageBytes: 30 }, { ...row, id: "b", audioBytes: 10, pageBytes: 5, deletedAt: "2026-12-23" }
  ] } as StorageReport;
  const bytes = Object.fromEntries(storageCategories(report).map((item) => [item.key, item.bytes]));
  expect(bytes).toMatchObject({ recordings: 100, screens: 30, deleted: 15 });
});
