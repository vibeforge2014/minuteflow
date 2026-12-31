import { describe, expect, it } from "vitest";
import { describeRevision, revisionToKeep, summaryFingerprint } from "../shared/summary-revisions.mjs";
import type { MeetingSummary } from "../src/types";

const summary = (patch: Partial<MeetingSummary> = {}): MeetingSummary => ({
  topics: [], keyPoints: ["预算批了 80 万。"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [],
  updatedAt: "2026-12-23T02:00:00.000Z", ...patch
});
const later = "2026-12-23T03:00:00.000Z";

describe("纪要版本", () => {
  it("整体改写前留下旧的那份，并记下是什么动作", () => {
    const kept = revisionToKeep({ summary: summary() }, { summary: summary({ keyPoints: ["预算批了 60 万。"], updatedAt: later, changedBy: "edit" }) });
    expect(kept).toMatchObject({ reason: "edit", summary: { keyPoints: ["预算批了 80 万。"] } });
  });

  it("手动编辑不改更新时间，不产生版本", () => {
    expect(revisionToKeep({ summary: summary() }, { summary: summary({ keyPoints: ["改了一个字"] }) })).toBeNull();
  });

  it("内容没变、旧快照迟到、原来就是空的，都不留", () => {
    expect(revisionToKeep({ summary: summary() }, { summary: summary({ updatedAt: later, stale: true }) })).toBeNull();
    expect(revisionToKeep({ summary: summary({ updatedAt: later }) }, { summary: summary({ keyPoints: ["旧"] }) })).toBeNull();
    expect(revisionToKeep({ summary: summary({ keyPoints: [] }) }, { summary: summary({ updatedAt: later }) })).toBeNull();
  });

  it("滚动稿换滚动稿不留；终稿换滚动稿、续录换终稿都留", () => {
    const next = (changedBy: MeetingSummary["changedBy"]) => ({ summary: summary({ keyPoints: ["新"], updatedAt: later, changedBy }) });
    expect(revisionToKeep({ summary: summary({ changedBy: "rolling" }) }, next("rolling"))).toBeNull();
    expect(revisionToKeep({ summary: summary({ changedBy: "rolling" }) }, next("generate"))?.reason).toBe("generate");
    expect(revisionToKeep({ summary: summary({ changedBy: "generate" }) }, next("rolling"))?.reason).toBe("rolling");
  });

  it("指纹不受字段顺序影响，说明只列有内容的部分", () => {
    expect(summaryFingerprint({ keyPoints: ["a"], decisions: ["b"] })).toBe(summaryFingerprint({ decisions: ["b"], keyPoints: ["a"] }));
    expect(describeRevision(summary({ decisions: ["定了"] }))).toBe("1 条结论 · 1 条决策");
  });
});
