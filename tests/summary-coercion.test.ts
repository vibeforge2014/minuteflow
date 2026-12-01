import { describe, expect, it } from "vitest";
import { coerceEvidenceIds, validateOnlineSummary, validateSummary } from "../electron/services/providers.mjs";

describe("模型纪要输出的宽容归一", () => {
  it("证据编号接受字符串、逗号分隔、数字与混合数组", () => {
    expect(coerceEvidenceIds("S3")).toEqual(["S3"]);
    expect(coerceEvidenceIds("S3, S7；S9")).toEqual(["S3", "S7", "S9"]);
    expect(coerceEvidenceIds(12)).toEqual(["12"]);
    expect(coerceEvidenceIds(["S1", 2, null, " S4 "])).toEqual(["S1", "2", "S4"]);
    expect(coerceEvidenceIds(undefined)).toEqual([]);
    expect(coerceEvidenceIds({ id: "S1" })).toEqual([]);
  });

  it("行动项的 evidenceSegmentIds 为字符串时不再让整份纪要被拒（导入时 AI 纪要一直空白的根因）", () => {
    const summary = validateSummary({
      keyPoints: ["接口联调完成"],
      actionItems: [
        { title: "提交验收清单", evidenceSegmentIds: "S1" },
        { title: "补充埋点", evidenceSegmentIds: "S2, S3", id: 7, done: "true" },
        { title: "同步法务", evidenceSegmentIds: ["S4"], done: false }
      ]
    });
    expect(summary.actionItems.map((item) => item.evidenceSegmentIds)).toEqual([["S1"], ["S2", "S3"], ["S4"]]);
    expect(summary.actionItems[1].id).toBe("7");
    expect(summary.actionItems[1].done).toBe(true);
    expect(summary.actionItems[2].done).toBe(false);
  });

  it("把数字和字符串引用解析为可回跳的实际转写段，并丢弃未知编号", () => {
    const summary = validateOnlineSummary({
      keyPoints: ["原型方案通过评审"],
      actionItems: [{ title: "提交对比报告", evidence: [1, "S1", "S2", "S999"] }]
    }, [
      { id: "segment-a", label: "S1", time: "00:10", timeMs: 10_000 },
      { id: "segment-b", label: "S2", time: "00:20", timeMs: 20_000 }
    ]);
    expect(summary.actionItems[0].evidenceSegmentIds).toEqual(["segment-a", "segment-b"]);
  });
});
