import { describe, expect, it, vi } from "vitest";
import { carriedOverLines, mergeCarriedOver, openItemsOf } from "../shared/carried-over.mjs";
import { mergeSummaryRevision } from "../src/lib/summary";
import type { CarriedOverItem, MeetingSummary } from "../src/types";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp", isPackaged: false }, safeStorage: {} }));

// @ts-expect-error 主进程模块没有类型声明
const { checkCarriedOver, contradictsCompletion } = await import("../electron/services/carried-over.mjs");
// @ts-expect-error 主进程模块没有类型声明
const { runSummaryPipeline } = await import("../electron/services/summary-pipeline.mjs");

const profile = { transport: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", options: {} };
const empty: MeetingSummary = { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] };
const previous = {
  id: "m1", title: "周会一", scheduledAt: "2026-03-01T02:00:00.000Z",
  summary: {
    ...empty,
    actionItems: [
      { id: "a1", title: "提交接口文档", owner: "张伟", dueDate: "周五", status: "todo", done: false },
      { id: "a2", title: "约场地", owner: "李娜", dueDate: "", status: "in_progress", done: false },
      { id: "a3", title: "发会议邀请", owner: "", dueDate: "", status: "done", done: true }
    ],
    openQuestions: ["预算上限是多少"]
  }
};
const say = (...texts: string[]) => texts.map((text, index) => ({
  id: `seg-${index + 1}`, startMs: index * 5000, endMs: index * 5000 + 4000, speakerId: "a", speakerName: "张伟", text, status: "final"
}));
const answer = (...items: Array<[number, string, string]>) => vi.fn(async () => ({
  items: items.map(([index, evidenceSegmentId, status]) => ({ index, evidenceSegmentId, status }))
}));
const statuses = (result: { carriedOver: CarriedOverItem[] }) => result.carriedOver.map((item) => [item.id, item.status, item.evidenceSegmentId]);

describe("上次遗留的核对", () => {
  it("只带未完成的行动项和未决问题", () => {
    expect(openItemsOf(previous).map((item: CarriedOverItem) => item.id)).toEqual(["a1", "a2", "question:预算上限是多少"]);
    expect(openItemsOf({ summary: {} })).toEqual([]);
  });

  it.each([
    "接口文档还没写完。", "还没有上线，等审批。", "这个没做完。", "尚未确认。", "我下周交付。", "正在改，差不多了。",
    "计划月底前完成。", "快好了，明天发。", "第一版做完了，第二版还没完成。", "争取周五之前提交。"
  ])("「%s」不能当作已完成的证据", (text) => {
    expect(contradictsCompletion(text)).toBe(true);
  });

  it.each([
    "接口文档昨天已经提交了。", "搞定了。", "已经上线了，下周看数据。", "没问题，已经发了。", "预算定了，五十万。", "交了。"
  ])("「%s」可以作为已完成的证据", (text) => {
    expect(contradictsCompletion(text)).toBe(false);
  });

  it("没有本场证据或编号不存在的，一律算「这次没提到」", async () => {
    const requestJson = answer([1, "", "done"], [2, "S99", "done"]);
    const result = await checkCarriedOver(profile, "key", { title: "周会二", transcript: say("大家好。") }, previous, { requestJson });
    expect(statuses(result)).toEqual([["a1", "not_mentioned", undefined], ["a2", "not_mentioned", undefined], ["question:预算上限是多少", "not_mentioned", undefined]]);
  });

  it("证据说还没做完时，「已完成」降为「仍在进行」", async () => {
    const requestJson = answer([1, "S1", "done"], [2, "S2", "done"], [3, "S3", "in_progress"]);
    const meeting = { title: "周会二", transcript: say("接口文档还没写完，下周给。", "场地已经约好了。", "预算上限财务还在算。") };
    const result = await checkCarriedOver(profile, "key", meeting, previous, { requestJson });
    expect(statuses(result)).toEqual([["a1", "in_progress", "seg-1"], ["a2", "done", "seg-2"], ["question:预算上限是多少", "in_progress", "seg-3"]]);
    expect(result.carriedOverFrom).toEqual({ id: "m1", title: "周会一", scheduledAt: previous.scheduledAt });
  });

  it("没有上一场就清空，也不发请求；没有遗留事项时同样不发", async () => {
    const requestJson = answer();
    expect(await checkCarriedOver(profile, "key", { transcript: say("你好。") }, null, { requestJson })).toEqual({ carriedOver: [], requested: false });
    const done = { ...previous, summary: empty };
    expect((await checkCarriedOver(profile, "key", { transcript: say("你好。") }, done, { requestJson })).carriedOver).toEqual([]);
    expect(requestJson).not.toHaveBeenCalled();
  });

  it("用户标过完成的条目重新生成后仍在，不再去问模型", async () => {
    const requestJson = answer();
    const previousSummary = { carriedOverFrom: { id: "m1" }, carriedOver: [{ id: "a1", kind: "action", text: "提交接口文档", status: "in_progress", resolved: true }] };
    const result = await checkCarriedOver(profile, "key", { transcript: say("你好。"), previousSummary }, previous, { requestJson });
    expect(result.carriedOver.map((item: CarriedOverItem) => [item.id, Boolean(item.resolved)])).toEqual([["a2", false], ["question:预算上限是多少", false], ["a1", true]]);
    expect((requestJson.mock.calls as unknown as Array<[unknown, unknown, { userPrompt: string }]>)[0][2].userPrompt).not.toContain("提交接口文档");
  });
});

describe("上次遗留与纪要流水线", () => {
  const input = { title: "周会二", participants: [], goals: [], notes: [], transcript: say("场地已经约好了。"), previousSummary: {} };
  const summarizeSingleStage = async () => ({ ...empty, keyPoints: ["场地已约好"] });

  it("终稿带上这一节；核对失败时纪要照常返回，不写这个字段", async () => {
    const good = await runSummaryPipeline(profile, "key", input, { final: true, previousMeeting: previous, summarizeSingleStage, requestJson: answer([2, "S1", "done"]) });
    expect(good.carriedOver).toHaveLength(3);
    expect(good.pipelineStats.stages).toContain("carried_over");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = await runSummaryPipeline(profile, "key", input, { final: true, previousMeeting: previous, summarizeSingleStage, requestJson: vi.fn(async () => { throw new Error("超时"); }) });
    expect(failed.keyPoints).toEqual(["场地已约好"]);
    expect(failed).not.toHaveProperty("carriedOver");
    warn.mockRestore();
  });

  it("滚动纪要不核对；纪要失败时停掉核对请求", async () => {
    const requestJson = answer();
    const rolling = await runSummaryPipeline(profile, "key", input, { final: false, previousMeeting: previous, summarizeSingleStage, requestJson });
    expect(rolling).not.toHaveProperty("carriedOver");
    expect(requestJson).not.toHaveBeenCalled();
    let stopped: AbortSignal | undefined;
    await expect(runSummaryPipeline(profile, "key", input, {
      final: true,
      previousMeeting: previous,
      summarizeSingleStage: async () => { throw new Error("模型不可用"); },
      requestJson: vi.fn((_profile: unknown, _key: unknown, options: { signal: AbortSignal }) => { stopped = options.signal; return new Promise(() => {}); })
    })).rejects.toThrow("模型不可用");
    expect(stopped?.aborted).toBe(true);
  });
});

describe("上次遗留的合并与导出", () => {
  const item: CarriedOverItem = { id: "a1", kind: "action", text: "提交接口文档", owner: "张伟", status: "in_progress", evidenceSegmentId: "seg-1" };
  const from = { id: "m1", title: "周会一", scheduledAt: previous.scheduledAt };

  it("滚动纪要没有这一节时沿用；新终稿覆盖，但不丢用户标的完成", () => {
    const current = { ...empty, carriedOver: [{ ...item, resolved: true }], carriedOverFrom: from };
    expect(mergeSummaryRevision(current, empty).carriedOver).toEqual(current.carriedOver);
    expect(mergeSummaryRevision(current, { ...empty, carriedOver: [item], carriedOverFrom: from }).carriedOver).toEqual([{ ...item, resolved: true }]);
    expect(mergeSummaryRevision(current, { ...empty, carriedOver: [] }).carriedOver).toEqual([]);
    expect(mergeSummaryRevision(empty, empty)).not.toHaveProperty("carriedOver");
    expect(mergeCarriedOver(current, { carriedOver: [item], carriedOverFrom: { ...from, id: "m0" } }).carriedOver).toEqual([item]);
  });

  it("导出写明状态，用户标过完成的按已完成写", () => {
    expect(carriedOverLines({ carriedOver: [item, { ...item, id: "a2", text: "约场地", owner: undefined, resolved: true }] }))
      .toEqual(["提交接口文档｜仍在进行｜张伟", "约场地｜已完成"]);
    expect(carriedOverLines(undefined)).toEqual([]);
  });
});
