import { describe, expect, it } from "vitest";
import { demoMeetings } from "../src/data/demo";
import { mergeSectionResult, mergeTranscriptResult } from "../src/lib/meeting-merge";
import type { Meeting } from "../src/types";

const base = (): Meeting => structuredClone(demoMeetings.find((meeting) => meeting.transcript.length >= 2)!);

describe("长耗时 AI 请求的结果合并", () => {
  it("校对结果只改动未被用户编辑的段落，请求期间的笔记与其它编辑保留", () => {
    const before = base();
    const [first, second] = before.transcript;
    // 主进程返回：两段都被 AI 校对，但笔记仍是请求发起时的旧值。
    const result: Meeting = {
      ...before,
      transcript: before.transcript.map((segment) =>
        segment.id === first.id || segment.id === second.id
          ? { ...segment, rawText: segment.text, text: `${segment.text}（AI）`, corrected: true }
          : segment)
    };
    // 等待期间：用户改了第二段，并写了新笔记。
    const current: Meeting = {
      ...before,
      notesMarkdown: "请求期间新写的笔记",
      transcript: before.transcript.map((segment) =>
        segment.id === second.id ? { ...segment, text: "用户手改" } : segment)
    };

    const merged = mergeTranscriptResult(current, before, result);
    expect(merged.notesMarkdown).toBe("请求期间新写的笔记");
    expect(merged.transcript.find((segment) => segment.id === first.id)?.text).toBe(`${first.text}（AI）`);
    expect(merged.transcript.find((segment) => segment.id === second.id)?.text).toBe("用户手改");
    expect(merged.summary.stale).toBe(true);
  });

  it("结果没有实际改动时返回当前对象，不制造一次多余保存", () => {
    const before = base();
    const current = { ...before, notesMarkdown: "新笔记" };
    expect(mergeTranscriptResult(current, before, before)).toBe(current);
  });

  it("章节重生成只替换目标章节，其它纪要字段取当前值", () => {
    const before = base();
    const sections = [
      { title: "议题一", points: ["旧"] },
      { title: "议题二", points: ["旧"] }
    ] as unknown as NonNullable<Meeting["summary"]["discussionSections"]>;
    const current: Meeting = {
      ...before,
      summary: { ...before.summary, discussionSections: sections, overview: "用户刚改的概览" }
    };
    const result: Meeting = {
      ...before,
      summary: {
        ...before.summary,
        overview: "请求开始时的旧概览",
        discussionSections: [sections[0], { ...sections[1], title: "议题二（重生成）" }]
      }
    };

    const merged = mergeSectionResult(current, result, 1);
    expect(merged.summary.overview).toBe("用户刚改的概览");
    expect(merged.summary.discussionSections?.[1].title).toBe("议题二（重生成）");
    expect(merged.summary.discussionSections?.[0]).toBe(sections[0]);
  });
});
