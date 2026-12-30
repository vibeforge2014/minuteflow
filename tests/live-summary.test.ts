import { describe, expect, it } from "vitest";
import { readyForLiveSummary, supersededRollingSummary } from "../src/lib/live-summary";
import { applyVerificationPatch, buildIndexedTranscriptLines, runSummaryPipeline } from "../electron/services/summary-pipeline.mjs";
import { validateOnlineSummary } from "../electron/services/providers.mjs";
import { FINAL_SUMMARY_SCHEMA } from "../electron/services/summary-schemas.mjs";
import { markdown, structuredExport } from "../shared/export-formatters.mjs";
import type { MeetingSummary, TranscriptSegment } from "../src/types";

const line = (n: number, text = "同步进展。"): TranscriptSegment => ({
  id: `seg-${n}`, startMs: n * 8000, endMs: (n + 1) * 8000,
  text, status: "final", speakerName: "刘婷", speakerId: "liu", track: "microphone"
});
const draft: MeetingSummary = {
  generationMode: "online", changedBy: "rolling", updatedAt: "first", sourceThroughMs: 32000,
  topics: [], keyPoints: ["周三发布"], keyPointTimes: [0], decisions: [], openQuestions: [],
  actionItems: [], risks: [], nextSteps: []
};

describe("录音中的纪要更新", () => {
  it("首版看定稿和有效发言，不把静音和并行音轨重复计时", () => {
    expect(readyForLiveSummary([{ ...line(1, "试".repeat(90)), status: "provisional" }, line(100, "嗯")])).toBe(false);
    expect(readyForLiveSummary([line(0), line(20), line(20)])).toBe(false);
    expect(readyForLiveSummary([line(0), line(1), line(2), line(3)])).toBe(true);
    expect(readyForLiveSummary([line(0, "新进展。".repeat(20))])).toBe(true);
    expect(readyForLiveSummary([{ ...line(0), endMs: 30000 }])).toBe(true);
  });

  it("首次更新后的一句改口也要收录，同进度和空白不再发请求", () => {
    expect(readyForLiveSummary([line(3), line(4, "  ")], 32000)).toBe(false);
    expect(readyForLiveSummary([line(3), line(4, "改周五。")], 32000)).toBe(true);
  });

  it("同进度可手动重算，在途的旧稿不能盖掉新内容或终稿", () => {
    expect(supersededRollingSummary(draft, draft, 32000)).toBe(false);
    expect(supersededRollingSummary(draft, { ...draft, sourceThroughMs: 40000 }, 32000)).toBe(true);
    expect(supersededRollingSummary(draft, { ...draft, updatedAt: "second", changedBy: "generate" }, 32000)).toBe(true);
  });
});

describe("会后纪要的事实核验与分享", () => {
  const transcript = [line(0, "周三发布。"), line(1, "更正，周五发布，我负责出发布清单。"), line(2, "灰度范围是多少？")];
  const sources = buildIndexedTranscriptLines(transcript);
  const input = { title: "发布评审", participants: [], goals: [], notes: [], transcript };

  it("终稿保留未决问题的出处，导出时可以核对关键结论、待办和问题", () => {
    expect(FINAL_SUMMARY_SCHEMA.properties.openQuestions.items.required).toContain("evidenceSegmentId");
    const summary = validateOnlineSummary({
      keyPoints: [{ text: "排期｜周五发布", evidenceTime: "00:08" }],
      actionItems: [{ title: "出发布清单", evidenceSegmentIds: ["S2"] }],
      openQuestions: [{ text: "灰度范围是多少？", evidenceSegmentId: "S3" }]
    }, sources);
    expect(summary.questionEvidence).toEqual([{ text: "灰度范围是多少？", segmentId: "seg-2" }]);
    const meeting = { ...input, summary, scheduledAt: "", durationSeconds: 24 };
    const result = structuredExport(meeting);
    expect(result.keyPoints).toEqual(["排期：周五发布（00:08）"]);
    expect(result.actionItems[0]).toContain("（00:08）");
    expect(markdown(meeting, { scope: "summary" })).toContain("灰度范围是多少？（00:16）");
  });

  it("改派后更新引用和人名，清理失效的风险、数字及待确认问题", () => {
    const { summary } = applyVerificationPatch({
      ...draft, actionItems: [{ title: "出发布清单", owner: "周哲", ownerSpeakerId: "zhou", evidenceSegmentIds: ["seg-0"] }],
      discussionSections: [{ title: "排期", points: [{ text: "周三发布", evidenceSegmentId: "seg-0" }] }],
      openQuestions: ["哪天发布？"], questionEvidence: [{ text: "哪天发布？", segmentId: "seg-0" }],
      metrics: [{ raw: "5%" }], risks: ["来不及"], nextSteps: ["等排期"]
    }, { patch: {
      keyPointFixes: [{ index: 0, text: "排期｜周五发布", evidenceSegmentId: "S2" }],
      sectionPointFixes: [{ section: 0, point: 0, text: "周五发布", evidenceSegmentId: "S2" }],
      actionItemFixes: [{ index: 0, owner: "刘婷", evidenceSegmentIds: ["S2"] }],
      removeOpenQuestionIndices: [0], addOpenQuestions: [{ text: "灰度范围是多少？", evidenceSegmentId: "S3" }],
      removeMetricIndices: [0], removeNextStepIndices: [0], removeRiskIndices: [0],
      addDecisions: [{ text: "周五发布", evidenceSegmentId: "S2" }, { text: "错误引用", evidenceSegmentId: "S99" },
        { text: "灰度 80%", evidenceSegmentId: "S3" }],
      addActionItems: [{ title: "无来源", evidenceSegmentIds: [] }]
    } }, sources);
    expect(summary).toMatchObject({
      keyPoints: ["周五发布"], keyPointHeadlines: ["排期"], keyPointTimes: [8000],
      decisions: ["周五发布"], decisionEvidence: [{ text: "周五发布", segmentId: "seg-1" }],
      questionEvidence: [{ text: "灰度范围是多少？", segmentId: "seg-2" }],
      actionItems: [{ owner: "刘婷", evidenceSegmentIds: ["seg-1"] }],
      risks: [], nextSteps: [], metrics: []
    });
    expect(summary.actionItems[0]).not.toHaveProperty("ownerSpeakerId");
    expect(summary.discussionSections[0].points[0].evidenceSegmentId).toBe("seg-1");
  });

  it("小窗口核验保留收尾、改口和引用，拒绝摘录之外的新增证据", async () => {
    const long = Array.from({ length: 130 }, (_, n) => line(n, n === 64 ? "取消原计划，改为周五" : `进展${n}，${"同步结果".repeat(18)}`));
    let prompt = "";
    const result = await runSummaryPipeline({ model: "gpt-4o" }, "", { ...input, transcript: long }, {
      final: true, qualityMode: "high", reviewProfile: { options: { contextTokens: 8000 } },
      summarizeSingleStage: async () => draft,
      requestJson: async (_p: unknown, _k: unknown, opts: { userPrompt: string }) => {
        prompt = opts.userPrompt;
        return { patch: { addDecisions: [{ text: "无效引用", evidenceSegmentId: "S6" }] } };
      }
    });
    expect(prompt).toContain("原始转写摘录");
    expect(prompt).toContain("取消原计划");
    expect(prompt).toContain("进展129，");
    expect(prompt).toContain("进展0，");
    expect(prompt).not.toContain("[S6 ");
    expect(result.verification).toMatchObject({ verified: true, partial: true });
    expect(result.decisions).toEqual([]);
    expect(result.verification.unverifiedNotes[0]).toContain("未采用");
  });

  it("核验返回无效格式时保留初稿，不能声称已核验", async () => {
    const result = await runSummaryPipeline({}, "", input, {
      final: true, qualityMode: "high", summarizeSingleStage: async () => draft, requestJson: async () => ({})
    });
    expect(result.verification?.verified).toBe(false);
    expect(result.keyPoints).toEqual(draft.keyPoints);
  });
});
