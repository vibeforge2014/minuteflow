import { describe, expect, it, vi } from "vitest";
import type { MeetingSummary, TranscriptSegment } from "../src/types";
import { applySummaryEdits, instructionNames, isSafeEdit, normalizeSummaryEdits, numberSummaryItems } from "../shared/summary-edits.mjs";
import { missingNumbers } from "../shared/minutes-structure.mjs";
import { editSummaryWithLLM } from "../electron/services/summary-edit.mjs";

const segment = (id: string, startMs: number, speakerName: string, text: string): TranscriptSegment => ({
  id, startMs, endMs: startMs + 4_000, speakerId: speakerName, speakerName, text, status: "final"
} as TranscriptSegment);

const transcript = [
  segment("s1", 0, "林岚", "首批先发三千二百台，华东仓先到。"),
  segment("s2", 10_000, "周岩", "包装的样品我周四给出来。"),
  segment("s3", 20_000, "林岚", "预算就按四十五万走，不再加了。"),
  segment("s4", 30_000, "陈默", "客服那边还缺两个人。"),
  segment("s5", 90_000, "陈默", "好，散会。")
];
const summary: MeetingSummary = {
  overview: "讨论了首批发货和包装。",
  topics: [],
  keyPoints: ["首批发 3200 台，华东仓先到", "预算按 45 万执行，不再增加", "客服还缺两个人"],
  keyPointTimes: [0, 20_000, 30_000],
  keyPointHeadlines: ["首批数量", null, null],
  decisions: ["预算 45 万", "先发华东仓"],
  decisionEvidence: [{ text: "预算 45 万", segmentId: "s3" }, { text: "先发华东仓", segmentId: "s1" }],
  actionItems: [{ id: "a1", title: "提交包装样品", owner: "周岩", dueDate: "周四", status: "todo", done: false, evidenceSegmentIds: ["s2"] }],
  openQuestions: [], risks: [], nextSteps: [],
  discussionSections: [{ title: "发货", points: [{ text: "华东仓先到货", evidenceSegmentId: "s1" }, { text: "其余仓库随后" }] }],
  manualLocks: ["keyPoints:1"],
  stale: false
};
const sources = transcript.map((item, index) => ({ id: item.id, label: `S${index + 1}`, startMs: item.startMs, rawText: item.text, speakerName: item.speakerName }));
const edit = (patch: Record<string, unknown>) => ({ action: "rewrite", target: "", mergeWith: [], headline: "", text: "", owner: "", dueDate: "", evidence: "", ...patch });
const run = (edits: unknown[], instruction = "改一下") => normalizeSummaryEdits(summary, { edits, note: "" }, { instruction, sources });

describe("按要求修改纪要", () => {
  it("条目编号稳定，锁定状态随条目给出", () => {
    expect(numberSummaryItems(summary).map((item) => `${item.ref}${item.locked ? "*" : ""}`)).toEqual([
      "O", "K1", "K2*", "K3", "D1", "D2", "A1", "T1", "T1.1", "T1.2"
    ]);
  });

  it("没点到的条目一字不动，下标、时间、标题和锁跟着内容走", () => {
    const { edits } = run([edit({ action: "delete", target: "K1" })]);
    const result = applySummaryEdits(summary, edits);
    expect(result.summary.keyPoints).toEqual(summary.keyPoints.slice(1));
    expect(result.summary.keyPointTimes).toEqual([20_000, 30_000]);
    expect(result.summary.keyPointHeadlines).toEqual([null, null]);
    expect(result.summary.manualLocks).toEqual(["keyPoints:0"]);
    expect({ ...result.summary, keyPoints: 0, keyPointTimes: 0, keyPointHeadlines: 0, manualLocks: 0 })
      .toEqual({ ...summary, keyPoints: 0, keyPointTimes: 0, keyPointHeadlines: 0, manualLocks: 0 });
  });

  it("换了负责人就不再跟着原来那个人改名；只改期限时照旧跟着", () => {
    const claimed = { ...summary, actionItems: [{ ...summary.actionItems[0], ownerSpeakerId: "voice-2" }] };
    const apply = (patch: Record<string, unknown>) => applySummaryEdits(claimed,
      normalizeSummaryEdits(claimed, { edits: [edit({ target: "A1", text: "提交包装样品", owner: "周岩", dueDate: "周四", ...patch })], note: "" }, { instruction: "改一下", sources }).edits).summary.actionItems[0];
    expect(apply({ owner: "林岚" })).toMatchObject({ owner: "林岚", ownerSpeakerId: undefined });
    expect(apply({ dueDate: "周五" })).toMatchObject({ dueDate: "周五", ownerSpeakerId: "voice-2" });
  });

  it("锁定的条目只有点名才改", () => {
    const change = [edit({ target: "K2", text: "预算 45 万，不增加" })];
    expect(run(change, "把结论写短一点")).toMatchObject({ edits: [], keptLocked: 1 });
    expect(run(change, "把预算那条写短一点").edits).toHaveLength(1);
    expect(run(change, "第二条结论写短一点").edits[0]).toMatchObject({ locked: true });
    expect(instructionNames("第二条决策写短一点", { field: "keyPoints", index: 1, text: "甲乙丙丁" })).toBe(false);
  });

  it("新数字要在原文里找得到，找不到就标出来", () => {
    expect(missingNumbers("首批 3200 台，预算 52 万元", "三千二百台")).toEqual(["52 万元"]);
    const grounded = run([edit({ target: "K3", text: "客服还缺 2 人，预算 45 万", evidence: "S4" })]).edits[0];
    expect(grounded).toMatchObject({ source: { kind: "transcript", id: "s4", ms: 30_000 }, unverified: [] });
    const invented = run([edit({ target: "K3", text: "客服还缺 5 人", evidence: "S4" })]).edits[0];
    expect(invented.unverified).toEqual(["5"]);
    expect(isSafeEdit(invented)).toBe(false);
  });

  it("用户自己说的内容标为手动，接受后锁定", () => {
    const { edits } = run([edit({ target: "A1", owner: "赵敏", dueDate: "1 月 8 日", evidence: "用户" })], "包装样品改成赵敏负责，1 月 8 日前");
    expect(edits[0]).toMatchObject({ source: { kind: "manual" }, unverified: [], after: { text: "提交包装样品", owner: "赵敏", dueDate: "1 月 8 日" } });
    const next = applySummaryEdits(summary, edits).summary;
    expect(next.actionItems[0]).toMatchObject({ id: "a1", owner: "赵敏", evidenceSegmentIds: ["s2"] });
    expect(next.manualLocks).toContain("action:a1");
  });

  it("用户和原文都没有的负责人标为未核对", () => {
    expect(run([edit({ target: "A1", owner: "王总" })], "补上负责人").edits[0].unverified).toEqual(["王总"]);
  });

  it("新增条目没有出处时不能随全部接受进纪要", () => {
    expect(run([edit({ action: "add", target: "R", text: "供应商可能涨价" })], "补充风险").edits[0]).toMatchObject({ source: { kind: "none" }, unverified: ["没有出处"] });
    expect(run([edit({ action: "add", target: "R", text: "客服人手不足", evidence: "S4" })], "补充风险").edits[0]).toMatchObject({ source: { kind: "transcript" }, unverified: [] });
  });

  it("合并留在第一条的位置，决策的出处换到新文字上", () => {
    const { edits } = run([edit({ action: "merge", target: "D1", mergeWith: ["D2", "K1"], text: "预算 45 万，先发华东仓" })]);
    expect(edits[0].before).toHaveLength(2);
    const next = applySummaryEdits(summary, edits).summary;
    expect(next.decisions).toEqual(["预算 45 万，先发华东仓"]);
    expect(next.decisionEvidence).toEqual([{ text: "预算 45 万，先发华东仓", segmentId: "s3" }]);
  });

  it("议题可以改要点、加要点、改标题和新开", () => {
    const { edits } = run([
      edit({ target: "T1.2", text: "其余仓库随后到货" }),
      edit({ action: "add", target: "T1", text: "首批 3200 台", evidence: "S1" }),
      edit({ action: "add", target: "T", headline: "人手", text: "客服还缺两个人", evidence: "S4" })
    ]);
    const next = applySummaryEdits(summary, edits).summary;
    expect(next.discussionSections).toEqual([
      { title: "发货", points: [{ text: "华东仓先到货", evidenceSegmentId: "s1" }, { text: "其余仓库随后到货" }, { text: "首批 3200 台", evidenceSegmentId: "s1" }] },
      { title: "人手", points: [{ text: "客服还缺两个人", evidenceSegmentId: "s4" }] }
    ]);
  });

  it("请求期间被用户改过的条目跳过，不会改错行", () => {
    const { edits } = run([edit({ target: "K3", text: "客服缺两个人" })]);
    const changed = { ...summary, keyPoints: ["客服人手够了", ...summary.keyPoints.slice(0, 2)] };
    expect(applySummaryEdits(changed, edits)).toEqual({ summary: changed, applied: [], missed: ["edit-1"] });
  });

  it("不认识的编号、重复改同一条和没有变化的改写都丢掉", () => {
    expect(run([
      edit({ target: "K9", text: "不存在" }),
      edit({ target: "K3", text: "客服还缺两个人" }),
      edit({ target: "D1", text: "预算定为 45 万" }),
      edit({ action: "delete", target: "D1" })
    ]).edits.map((item) => item.after?.text)).toEqual(["预算定为 45 万"]);
  });

  it("请求里原文在前、纪要和要求在后，编号与转写一致", async () => {
    const requestJson = vi.fn().mockResolvedValue({ edits: [edit({ target: "K3", text: "客服缺两人", evidence: "S4" })], note: "" });
    const result = await editSummaryWithLLM({ model: "gpt-6-astra" }, "", { summary, transcript, instruction: "客服那条写短", requestJson });
    const prompt = requestJson.mock.calls[0][2].userPrompt as string;
    expect(prompt.indexOf("[S4 00:30] 陈默")).toBeLessThan(prompt.indexOf("[K3]"));
    expect(prompt.indexOf("[K3]")).toBeLessThan(prompt.indexOf("用户的要求：客服那条写短"));
    expect(prompt).toContain("[K2 已锁定]");
    expect(result.edits[0]).toMatchObject({ source: { kind: "transcript", id: "s4" }, unverified: [] });
    await expect(editSummaryWithLLM({}, "", { summary: {}, transcript, instruction: "改", requestJson })).rejects.toThrow("还没有纪要");
  });
});
