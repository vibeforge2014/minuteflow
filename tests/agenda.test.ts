import { afterEach, describe, expect, it, vi } from "vitest";
import { agendaLines, agendaProgress, mergeAgenda, renameAgendaItem, splitAgenda, toggleAgendaItem } from "../shared/agenda.mjs";
import { agendaToCheck, resolveAgenda } from "../electron/services/agenda.mjs";
import { buildSummaryPrompt, summarizeWithOpenAICompatible } from "../electron/services/providers.mjs";
import { mergeSummaryRevision } from "../src/lib/summary";
import type { MeetingSummary, ModelProfile } from "../src/types";

const lines = (...texts: string[]) => texts.map((raw, index) => ({ id: `seg-${index + 1}`, label: `S${index + 1}`, raw, text: raw, timeMs: index * 1_000 }));
const answer = (index: number, evidenceSegmentId: string, status: string) => ({ index, evidenceSegmentId, status });
const statuses = (items: string[], answers: unknown, source: ReturnType<typeof lines>, options = {}) =>
  resolveAgenda(items, answers, source, options).map((entry) => entry.status);

afterEach(() => { vi.restoreAllMocks(); });

describe("粘贴一段文字自动分条", () => {
  it("去掉项目符号、编号、勾选框和「议程：」标题", () => {
    expect(splitAgenda("会议议程：\n1. 定发布时间\n2、定价\n（3）推广预算\n- [ ] 客服排班\n• 复盘\n第五，其他")).toEqual(
      ["定发布时间", "定价", "推广预算", "客服排班", "复盘", "其他"]);
    expect(splitAgenda("一、进度\n二、风险")).toEqual(["进度", "风险"]);
  });

  it("一行里的编号和分号也能分开；普通一句话不拆", () => {
    expect(splitAgenda("1. 定发布时间 2. 定价 3. 预算")).toEqual(["定发布时间", "定价", "预算"]);
    expect(splitAgenda("定发布时间；定价；")).toEqual(["定发布时间", "定价"]);
    expect(splitAgenda("对齐本周进展、风险、决策和行动项")).toEqual(["对齐本周进展、风险、决策和行动项"]);
  });

  it("版本号、日期不会被当成编号；重复的只留一条", () => {
    expect(splitAgenda("2.0 版发布时间\n3.5 版要不要做\n10 月排期\n10 月排期")).toEqual(["2.0 版发布时间", "3.5 版要不要做", "10 月排期"]);
    expect(splitAgenda("  \n ")).toEqual([]);
  });
});

describe("进展要有本场原话", () => {
  const items = ["发布时间", "定价", "推广预算"];

  it("没有证据、编号对不上、引用画面的，一律没谈到", () => {
    const source = [...lines("发布就定三月十号。", "价格先按一百九十九。"), { id: "page:1", label: "P1", pageId: "1", raw: "推广预算 50 万", text: "", timeMs: 0 }];
    expect(statuses(items, [answer(1, "S1", "settled"), answer(2, "", "settled"), answer(3, "P1", "discussed")], source)).toEqual(["settled", "pending", "pending"]);
    expect(statuses(items, [answer(1, "S99", "settled")], source)).toEqual(["pending", "pending", "pending"]);
    expect(statuses(items, undefined, source)).toEqual(["pending", "pending", "pending"]);
    expect(resolveAgenda(["发布时间"], [answer(1, "[S1]", "settled")], source)[0]).toEqual({ text: "发布时间", status: "settled", evidenceSegmentId: "seg-1", atMs: 0 });
  });

  it("开场念议程不算谈过", () => {
    const source = lines("人齐了，今天把工牌的发布时间、定价和推广预算都过一遍，争取一个小时结束。", "先说时间，原计划三月十号发布，大家有没有问题？");
    expect(statuses(items, [answer(1, "S2", "discussed"), answer(2, "S1", "discussed"), answer(3, "S1", "discussed")], source)).toEqual(["discussed", "pending", "pending"]);
    expect(statuses(items, [answer(2, "S1", "discussed")], source)[1]).toBe("pending");
    // 没有「过一遍」这类字眼，但一句话被当成两条的依据。
    expect(statuses(items, [answer(2, "S1", "discussed"), answer(3, "S1", "discussed")], lines("今天主要聊定价还有推广预算。")).slice(1)).toEqual(["pending", "pending"]);
  });

  it("只说「等会儿再聊」不算谈过；同一句里已经谈了别的条目，那一条照算", () => {
    const source = lines("定价等会儿再说，先把时间定了。", "发布时间就定三月十号，定价一会儿我们再聊。");
    expect(statuses(items, [answer(2, "S1", "discussed")], source)[1]).toBe("pending");
    expect(statuses(items, [answer(1, "S2", "settled"), answer(2, "S2", "discussed")], source).slice(0, 2)).toEqual(["settled", "pending"]);
  });

  it("说好以后再定，只算谈过", () => {
    for (const text of ["定价今天先不定，等成本出来。", "推广预算下次再说吧。", "价格这块还没定下来。", "定价再想想。"]) {
      expect(statuses(["定价"], [answer(1, "S1", "settled")], lines(text))).toEqual(["discussed"]);
    }
  });

  it("收尾时一句话确认几件事，可以同时作为依据", () => {
    const source = lines("我总结一下：发布时间三月十号，定价一百九十九，推广预算五十万。");
    expect(statuses(items, [1, 2, 3].map((index) => answer(index, "S1", "settled")), source)).toEqual(["settled", "settled", "settled"]);
  });

  it("读得到整场时以最新判断为准；只读到一部分时只进不退", () => {
    const previous = [{ text: "发布时间", status: "settled" as const, evidenceSegmentId: "seg-old", atMs: 5 }];
    expect(statuses(["发布时间"], [], lines("聊点别的。"), { previous })).toEqual(["pending"]);
    expect(resolveAgenda(["发布时间"], [], lines("聊点别的。"), { previous, partial: true })).toEqual(previous);
    expect(statuses(["发布时间"], [answer(1, "S1", "settled")], lines("发布就改到三月十二号。"), { previous: [{ text: "发布时间", status: "discussed" }], partial: true })).toEqual(["settled"]);
  });
});

describe("用户亲手定的", () => {
  it("不再问模型，也不被新一版覆盖；自己勾上的再点一次交还给自动判断", () => {
    const manual = toggleAgendaItem([{ text: "定价", status: "discussed", evidenceSegmentId: "s1" }], "定价");
    expect(manual).toEqual([{ text: "定价", status: "settled", evidenceSegmentId: "s1", manual: true }]);
    expect(agendaToCheck(["发布时间", "定价", " "], manual)).toEqual(["发布时间"]);
    expect(mergeAgenda({ agenda: manual }, { agenda: [{ text: "定价", status: "pending" }, { text: "发布时间", status: "discussed" }] }).agenda)
      .toEqual([manual[0], { text: "发布时间", status: "discussed" }]);
    expect(toggleAgendaItem(manual, "定价")).toEqual([]);
    expect(toggleAgendaItem([{ text: "定价", status: "settled" }], "定价")).toEqual([{ text: "定价", status: "pending", manual: true }]);
  });

  it("改写法时进展跟着走；终稿没有这个字段时沿用", () => {
    const agenda = renameAgendaItem([{ text: "定价", status: "settled" }], "定价", "零售价");
    expect(agendaProgress(["零售价", "预算"], agenda).map((entry) => entry.status)).toEqual(["settled", "pending"]);
    const empty: MeetingSummary = { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] };
    expect(mergeSummaryRevision({ ...empty, agenda }, { ...empty, keyPoints: ["定了"] }).agenda).toEqual(agenda);
    expect(mergeSummaryRevision(empty, empty)).not.toHaveProperty("agenda");
  });

  it("导出只写谈到了哪一步，不点名没谈到的", () => {
    expect(agendaLines(["定价", "预算"], [{ text: "定价", status: "settled" }])).toEqual(["定价｜有结论", "预算"]);
  });
});

describe("跟着滚动纪要一起问", () => {
  const input = (overrides = {}) => ({
    title: "评审", participants: [], goals: ["发布时间", "定价"], notes: [], agenda: ["发布时间", "定价"], previousSummary: {},
    transcript: ["发布就定三月十号，大家同意吧。", "同意。"].map((text, index) => ({
      id: `seg-${index}`, startMs: index * 6_000, endMs: index * 6_000 + 5_000, speakerId: "a", speakerName: "林悦", text, status: "final"
    })),
    ...overrides
  });
  const profile = { id: "p", name: "p", kind: "llm", transport: "openai-chat", baseUrl: "https://example.test", model: "m", options: {}, enabled: true, isDefault: true } as unknown as ModelProfile;

  it("议程放在转写之后；没有议程的会和会后终稿，提示词里没有这一段", () => {
    const prompt = buildSummaryPrompt(input());
    expect(prompt.indexOf("议程核对")).toBeGreaterThan(prompt.indexOf("[S1 00:00]"));
    expect(prompt).toContain("1. 发布时间\n2. 定价");
    expect(buildSummaryPrompt(input({ agenda: [] }))).not.toContain("议程核对");
    expect(buildSummaryPrompt(input(), true)).not.toContain("议程核对");
  });

  it("一次请求同时带回纪要和进展，编号换成段落", async () => {
    const reply = JSON.stringify({
      topics: [], keyPoints: ["定了"], decisions: [], actionItems: [], openQuestions: [{ text: "谁来写公告？", evidenceSegmentId: "S2" }], risks: [], nextSteps: [],
      agenda: [answer(1, "S1", "settled"), answer(2, "", "discussed")]
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } }
    ));
    const summary = await summarizeWithOpenAICompatible(profile, "k", input()) as unknown as MeetingSummary;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summary.agenda).toEqual([{ text: "发布时间", status: "settled", evidenceSegmentId: "seg-0", atMs: 0 }, { text: "定价", status: "pending" }]);
    expect(summary.openQuestions).toEqual(["谁来写公告？"]);
    expect(summary.questionEvidence).toEqual([{ text: "谁来写公告？", segmentId: "seg-1" }]);
  });
});
