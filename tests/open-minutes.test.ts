import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MinutesFlow, MinutesSections } from "../src/components/MinutesSections";
import { validateOnlineSummary, validateSummary } from "../electron/services/providers.mjs";
import { finalizeMinutes, applyCopyFixes, reviewableCopy } from "../electron/services/minutes-editor.mjs";
import { simplifySummary } from "../electron/services/chinese.mjs";
import { applyVerificationPatch } from "../electron/services/summary-pipeline.mjs";
import { applySummaryEdits, normalizeSummaryEdits } from "../shared/summary-edits.mjs";
import { exportBlocks, markdown } from "../shared/export-formatters.mjs";

vi.mock("../src/lib/api", () => ({ api: {} }));

const prose = (text: string) => ({ title: "", format: "prose", points: [{ text }] });
const draft = () => validateOnlineSummary({
  readingOrder: ["section", "decisions", "section"],
  discussionSections: [prose("有需要再申请。"), prose("发票必须归档。")],
  decisions: ["同意报销。"]
}, []);

describe("开放式纪要", () => {
  it("单句独立成文，不派生概览标题、目录或发言占比", () => {
    const summary = validateOnlineSummary({ overview: "演练取消。", readingOrder: ["overview"] }, []);
    expect(exportBlocks({ summary })).toEqual([{ title: "", paragraphs: ["演练取消。"] }]);
  });

  it("保留长段落和无标题正文，网页和导出都不加列表符号", () => {
    const text = "每笔费用要说明原因。".repeat(150);
    const summary = validateOnlineSummary({ overview: text, discussionSections: [prose(text)], readingOrder: ["section"] }, []);
    expect(summary.overview).toBe(text);
    const cleaned = finalizeMinutes(summary, []);
    expect(cleaned.overview).toBeUndefined();
    const html = renderToStaticMarkup(createElement(MinutesSections, { sections: cleaned.discussionSections, transcript: [], onJump() {} }));
    expect(html).toContain(text);
    expect(html).not.toMatch(/<h3|<li[ >]/);
    const md = markdown({ title: "费用", summary: cleaned, participants: [], goals: [], notes: [], transcript: [] }, { scope: "summary" });
    expect(md).toContain(text);
    expect(md).not.toContain("- 每笔费用");
  });

  it("允许段落穿插，重复与无效指令不吞掉未列出的内容", () => {
    const summary = draft();
    summary.readingOrder.push("decisions", "unknown");
    const html = renderToStaticMarkup(createElement(MinutesFlow, {
      summary,
      children: ["decisions", "section:0", "section:1", "manual"].map((key) => createElement("p", { key }, key))
    }));
    expect(html).toBe("<p>section:0</p><p>decisions</p><p>section:1</p><p>manual</p>");
    expect(exportBlocks({ summary }).map(b => b.title)).toEqual(["", "已确认决策", ""]);
  });

  it("改一下能找到无标题段落，删掉后下一段仍然在决策之后", () => {
    const summary = draft();
    const { edits } = normalizeSummaryEdits(summary, { edits: [{ target: "T1.1", action: "delete" }] });
    const result = applySummaryEdits(summary, edits);
    expect(result.applied).toHaveLength(1);
    expect(result.summary.readingOrder).toEqual(["decisions", "section"]);
    expect(result.summary.discussionSections).toEqual([prose("发票必须归档。")]);
  });

  it("核验移除失效的要点和表格行，不丢剩下的行，引用仍然对齐", () => {
    const table = { columns: ["区域", "值", "口径", "目标", "进展", "备注"], rows: [["甲", "1", "", "", "", ""], ["乙", "2", "", "", "", ""]] };
    const summary = validateSummary({ ...draft(), keyPoints: ["旧", "新"], keyPointTimes: [10, 20], keyPointHeadlines: ["甲", "乙"],
      discussionSections: [prose("已撤回"), { table }] });
    const result = applyVerificationPatch(summary, { patch: { removeSectionPoints: [{ section: 0, point: 0 }],
      removeKeyPointIndices: [0], removeTableRows: [{ section: 1, row: 0 }] } });
    const saved = simplifySummary(result.summary);
    expect(saved.readingOrder).toEqual(["decisions", "section"]);
    expect(saved.discussionSections[0].table.rows).toEqual([table.rows[1]]);
    expect(saved.keyPointTimes).toEqual([20]);
    expect(saved.keyPointHeadlines).toEqual(["乙"]);
  });

  it("区分待议和明确否决，追溯承接句里的实际阈值，期限必须有原话", () => {
    const lines = ["海外业务先放着。", "不再借调，直接社招。", "延迟超过100毫秒就回滚。", "就按这两条。", "发布前要有文档。"]
      .map((rawText, i) => ({ rawText, id: String(i) }));
    const decisions = ["海外业务下次再议", "不再借调", "延迟超过100毫秒回滚"];
    const result = finalizeMinutes({ decisions, decisionEvidence: ["0", "1", "3"].map((segmentId, i) => ({ segmentId, text: decisions[i] })),
      actionItems: [{ title: "发布前提交文档", evidenceSegmentIds: ["4"] }, { title: "交付前评估", evidenceSegmentIds: ["1"] }] }, lines);
    expect(result.decisions).toEqual(decisions.slice(1));
    expect(result.openQuestions).toEqual([decisions[0]]);
    expect(result.decisionEvidence[1].segmentId).toBe("2");
    expect(result.actionItems.map((a: { dueDate?: string }) => a.dueDate)).toEqual(["发布前", undefined]);
  });

  it("作废日期旁注去除后证据仍有效，不误删历史基线、未作废或仅有的说法", () => {
    const values = ["批准6月3日上线，原定5月20日作废。", "去年同期20%，今年30%。", "原计划5月20日未作废。", "原计划6月1日作废。"];
    const answer = finalizeMinutes({ decisions: values, decisionEvidence: [{ text: values[0], segmentId: "s" }] }, []);
    expect(answer.decisions).toEqual(["批准6月3日上线。", ...values.slice(1)]);
    expect(answer.decisionEvidence).toEqual([{ text: "批准6月3日上线。", segmentId: "s" }]);
  });

  it("确有改口才复读，拒收未知编号、无证据和引入新数字的修订", () => {
    const summary = draft();
    expect(reviewableCopy(summary)).toEqual([]);
    summary.discussionSections[0].points[0].text = "原提议8日，最终9日。";
    const result = applyCopyFixes(summary, reviewableCopy(summary), [
      { index: 0, text: "改为7日。", evidenceSegmentId: "S2" },
      { index: 1, text: "任意修改", evidenceSegmentId: "S8" },
      { index: 12, text: "无效", evidenceSegmentId: "S2" },
      { index: 0, text: "最终9日。", evidenceSegmentId: "S2" }
    ], [{ id: "settled", label: "S2", rawText: "就定9日。" }]);
    expect(result.count).toEqual(1);
    expect(result.summary.discussionSections[0].points[0]).toEqual({ text: "最终9日。", evidenceSegmentId: "settled" });
    expect(result.summary.discussionSections[1]).toBe(summary.discussionSections[1]);
  });
});
