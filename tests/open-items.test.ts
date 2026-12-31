import { describe, expect, it } from "vitest";
import { isUnspecified, openItems } from "../shared/open-items.mjs";
import { concludeOpenItem, dismissOpenItem, fillActionItem, nameClaimant } from "../src/lib/open-items";
import { mergeSummaryRevision } from "../src/lib/summary";
import type { ActionItem, Meeting, MeetingSummary, TranscriptSegment } from "../src/types";

const action = (id: string, title: string, owner = "", dueDate = "", extra: Partial<ActionItem> = {}): ActionItem =>
  ({ id, title, owner, dueDate, status: "todo", done: false, ...extra });

const summary = (extra: Partial<MeetingSummary> = {}): MeetingSummary => ({
  topics: [], keyPoints: [], decisions: ["发布时间定为三月十二号"], risks: [], nextSteps: [],
  actionItems: [
    action("a1", "跟财务确认五十万推广预算", "待确认", "待确认", { evidenceSegmentIds: ["s6"] }),
    action("a2", "整理发布公告", "何俊", "待确认", { evidenceSegmentIds: ["s4"] }),
    action("a3", "预约摄影棚", "周宁", "周五")
  ],
  openQuestions: ["推广预算的上限是多少？"],
  questionEvidence: [{ text: "推广预算的上限是多少？", segmentId: "s5" }],
  agenda: [{ text: "发布时间", status: "settled", evidenceSegmentId: "s4" }, { text: "推广预算", status: "discussed", evidenceSegmentId: "s5" }],
  generationMode: "online", sourceThroughMs: 60_000,
  ...extra
} as MeetingSummary);

const goals = ["发布时间", "推广预算", "客服排班"];
const list = (value: MeetingSummary) => openItems({ goals, summary: value });
const find = (value: MeetingSummary, text: string) => list(value).find((item) => item.text === text)!;

describe("还差几项", () => {
  it("列出没谈到的议程、缺负责人或期限的行动项和没回答的问题", () => {
    expect(list(summary()).map(({ kind, text, missing }) => [kind, text, ...missing])).toEqual([
      ["agenda", "客服排班"],
      ["action", "跟财务确认五十万推广预算", "owner", "dueDate"],
      ["action", "整理发布公告", "dueDate"],
      ["question", "推广预算的上限是多少？"]
    ]);
    expect(find(summary(), "推广预算的上限是多少？").evidence).toBe("s5");
  });

  it("第一次滚动纪要到达之前不判断", () => {
    expect(list(summary({ sourceThroughMs: undefined }))).toEqual([]);
    expect(list(summary({ generationMode: "local" }))).toEqual([]);
  });

  it("做完的行动项不再追问，填充词不算写清楚", () => {
    expect(list(summary({ actionItems: [action("a1", "对账", "", "", { done: true, status: "done" })], openQuestions: [] })).map((item) => item.kind)).toEqual(["agenda"]);
    for (const value of ["", " ", undefined, "待确认", "未指定", "暂无", "TBD", "—", "需要确认"]) expect(isUnspecified(value)).toBe(true);
    for (const value of ["周宁", "周五", "三月十二号", "未来两周"]) expect(isUnspecified(value)).toBe(false);
  });

  it("补上负责人后锁定，下一版换了 id 和说法也不会出现两遍", () => {
    const item = find(summary(), "跟财务确认五十万推广预算");
    const filled = fillActionItem(summary(), item, "owner", " 周宁 ");
    expect(filled.manualLocks).toContain("action:a1");
    expect(find(filled, item.text).missing).toEqual(["dueDate"]);
    const merged = mergeSummaryRevision(filled, summary({
      actionItems: [action("b1", "与财务核对推广预算", "", "", { evidenceSegmentIds: ["s6"] }), action("b2", "联系模具厂确认交期")]
    }));
    expect(merged.actionItems.map((other) => [other.id, other.owner])).toEqual([["a1", "周宁"], ["b2", ""]]);
  });

  it("只差一个词的两件事不会被认作同一件", () => {
    const current = fillActionItem(summary({ actionItems: [action("a1", "联系模具厂确认交期")] }),
      { kind: "action", text: "联系模具厂确认交期", index: 0, missing: ["owner"] }, "owner", "周宁");
    const merged = mergeSummaryRevision(current, summary({ actionItems: [action("b1", "联系印刷厂确认交期")] }));
    expect(merged.actionItems.map((item) => item.title)).toEqual(["联系印刷厂确认交期", "联系模具厂确认交期"]);
  });

  it("当场写下的结论记成锁定的决策，下一版的其他决策一条不丢", () => {
    const answered = concludeOpenItem(summary(), find(summary(), "推广预算的上限是多少？"), "五十万封顶");
    expect(answered.decisions).toEqual(["发布时间定为三月十二号", "推广预算的上限是多少：五十万封顶"]);
    expect(answered.openQuestions).toEqual([]);
    expect(answered.manualLocks).toContain("decisions:1");
    const merged = mergeSummaryRevision(answered, summary({
      decisions: ["发布时间定为三月十二号", "公告由何俊统一对外发布", "首批只在官网卖"], openQuestions: ["推广预算上限定多少？", "客服谁来排班？"]
    }));
    expect(merged.decisions).toEqual(["发布时间定为三月十二号", "推广预算的上限是多少：五十万封顶", "公告由何俊统一对外发布", "首批只在官网卖"]);
    expect(merged.manualLocks).toEqual(["decisions:1"]);
    expect(merged.openQuestions).toEqual(["客服谁来排班？"]);
  });

  it("给没谈到的议程写结论，议程记为有结论且之后不被改回", () => {
    const decided = concludeOpenItem(summary(), find(summary(), "客服排班"), "周宁出排班表");
    expect(decided.agenda?.find((item) => item.text === "客服排班")).toMatchObject({ status: "settled", manual: true });
    const merged = mergeSummaryRevision(decided, summary());
    expect(list(merged).some((item) => item.text === "客服排班")).toBe(false);
    expect(merged.decisions).toContain("客服排班：周宁出排班表");
  });

  it("标为不需要后，换个说法也不再冒出来；相近的另一件事照常提醒", () => {
    const dismissed = dismissOpenItem(summary(), find(summary(), "推广预算的上限是多少？"));
    expect(dismissed.openQuestions).toHaveLength(1);
    const merged = mergeSummaryRevision(dismissed, summary({ openQuestions: ["推广预算上限定多少？", "推广预算什么时候批下来？"] }));
    expect(list(merged).filter((item) => item.kind === "question").map((item) => item.text)).toEqual(["推广预算什么时候批下来？"]);
    // 纪要正文仍保留模型列出的问题。
    expect(merged.openQuestions).toHaveLength(2);
  });

  it("纪要在填写期间更新了，旧位置对不上时不写错地方", () => {
    const item = find(summary(), "跟财务确认五十万推广预算");
    const newer = summary({ actionItems: [action("b1", "预约摄影棚")] });
    expect(fillActionItem(newer, item, "owner", "周宁")).toBe(newer);
  });
});

describe("有人答应了，还不知道叫什么", () => {
  const said = (id: string, speakerId: string, speakerName: string) =>
    ({ id, speakerId, speakerName, text: "公告我来写。", startMs: 0, endMs: 1_000, status: "final" }) as TranscriptSegment;
  const meeting = (speakerId: string, speakerName: string) => ({
    goals: [], transcript: [said("s1", speakerId, speakerName), said("s2", speakerId, speakerName), said("s3", "voice-1", "周宁")],
    summary: summary({ goals: [], openQuestions: [], agenda: [], actionItems: [action("a1", "写公告", "待确认", "周五", { ownerSpeakerId: speakerId, evidenceSegmentIds: ["s1"] })] } as Partial<MeetingSummary>)
  }) as unknown as Meeting;
  const claimed = (value: Meeting) => openItems(value).find((item) => item.claimedBy)!;

  it("写上名字，这个人的话和他答应的事一起改名，这一项随之消失", () => {
    const before = meeting("voice-2", "发言人2");
    expect(claimed(before)).toMatchObject({ claimedBy: "voice-2", missing: ["owner"] });
    const after = nameClaimant(before, claimed(before), " 陈涛 ");
    expect(after.transcript.map((segment) => segment.speakerName)).toEqual(["陈涛", "陈涛", "周宁"]);
    expect(after.summary.actionItems[0].owner).toBe("陈涛");
    expect(openItems(after)).toEqual([]);
  });

  it("没听出是谁的，只认定答应的那一段，别的「不确定」不动", () => {
    const before = meeting("unsure", "不确定");
    const after = nameClaimant(before, claimed(before), "周宁");
    expect(after.transcript.map(({ speakerId, speakerName }) => [speakerId, speakerName])).toEqual([["voice-1", "周宁"], ["unsure", "不确定"], ["voice-1", "周宁"]]);
    expect(after.summary.actionItems[0]).toMatchObject({ owner: "周宁", ownerSpeakerId: "voice-1" });
  });

  it("没写名字，或这一条已经变了，就不动", () => {
    const before = meeting("voice-2", "发言人2");
    expect(nameClaimant(before, claimed(before), "  ")).toBe(before);
    expect(nameClaimant(before, { ...claimed(before), text: "别的事" }, "陈涛")).toBe(before);
  });
});
