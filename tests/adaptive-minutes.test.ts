import { describe, expect, it } from "vitest";
import { buildKeyPointsPrompt, buildSummaryPrompt, validateOnlineSummary } from "../electron/services/providers.mjs";

const baseInput = {
  title: "周会",
  participants: ["我", "发言人 2"],
  goals: ["对齐进度"],
  notes: [],
  transcript: [
    { startMs: 0, endMs: 4_000, speakerName: "我", text: "先同步一下本周进展。" },
    { startMs: 4_000, endMs: 9_000, speakerName: "发言人 2", text: "接口联调还差风控白名单。" }
  ],
  previousSummary: {}
};

describe("按会议材料组织纪要", () => {
  it("旧模板和类型提示不影响滚动、终稿和局部提炼", () => {
    const legacy = { ...baseInput, template: "retro", meetingTypeGuidance: "只写复盘", detectedMeetingType: "项目复盘" };
    for (const final of [false, true]) {
      const prompt = buildSummaryPrompt(legacy, final);
      expect(prompt).toBe(buildSummaryPrompt(baseInput, final));
      expect(prompt).toContain("自行决定正文的分组");
      expect(prompt).not.toMatch(/纪要模板|会议类型聚焦|优先写 3–6/);
    }
    expect(buildKeyPointsPrompt(legacy)).toBe(buildKeyPointsPrompt(baseInput));
  });

  it("一句话通知不强制补充结论、章节和任务", () => {
    const summary = validateOnlineSummary({ overview: "明天闭馆。" }, []);
    expect(summary.overview).toBe("明天闭馆。");
    expect(summary.keyPoints).toEqual([]);
    expect(summary.actionItems).toEqual([]);
    expect(summary.discussionSections).toBeUndefined();
    expect(buildSummaryPrompt({ ...baseInput, previousSummary: summary })).toContain("明天闭馆。");
  });

  it("混合讨论保留自拟标题、顺序、原文与纯表格，忽略坏章节", () => {
    const summary = validateOnlineSummary({ discussionSections: [
      { title: "用户为什么放弃", points: [{ text: "注册页面太长。", evidenceSegmentId: "S1" }] },
      null, { title: "无内容", points: [] },
      { title: "两版完成率", table: { columns: ["版本", "完成率"], rows: [["甲", "20%"], ["乙", "40%"]] } }
    ] }, [{ label: "S1", id: "original" }]);
    expect(summary.discussionSections.map((s: { title: string }) => s.title)).toEqual(["用户为什么放弃", "两版完成率"]);
    expect(summary.discussionSections[0].points[0].evidenceSegmentId).toBe("original");
    expect(summary.discussionSections[1].table.rows).toHaveLength(2);
    expect(buildSummaryPrompt({ ...baseInput, previousSummary: summary })).toContain("用户为什么放弃");
  });
});
