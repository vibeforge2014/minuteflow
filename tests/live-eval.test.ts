import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askRecent, measureCache, replayMeeting } from "../scripts/live-eval/replay.mjs";
import { aggregateLive, inventedNumbers, lowestCacheShare, meetsTargets, scoreRecent, scoreSnapshot } from "../scripts/live-eval/score.mjs";
import { hourTranscript, loadLiveSet } from "../scripts/live-eval/sets.mjs";
import { matchesGold } from "../electron/services/summary-eval.mjs";
import { buildChatLines, recentLines } from "../shared/meeting-chat.mjs";

const meetings = await loadLiveSet(path.resolve(__dirname, ".."));
const profile = { baseUrl: "https://gateway.example/v1", model: "fake", options: {} };
type Meeting = (typeof meetings)[number];
type Line = number | "any" | null;

const reply = (content: string, usage?: object) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
  { status: 200, headers: { "content-type": "text/event-stream" } }
);
const known = (line: Line, seen: number) => typeof line === "number" && line <= seen;

/** 假的总结服务：按标准答案作答（议程的依据随便指一句，本机检查可能降级，所以不比议程是否全对）；wrong 时把没谈过的议程也标成有结论，负责人都写成第一个人，期限都编一个。 */
function fakeModel(meeting: Meeting, wrong = false) {
  return async (_url: unknown, init?: RequestInit) => {
    const prompt = JSON.stringify(JSON.parse(String(init?.body)).messages);
    const seen = Math.max(...[...prompt.matchAll(/\[S(\d+) /g)].map((match) => Number(match[1])));
    const checkpoint = meeting.checkpoints.indexOf(seen);
    return reply(JSON.stringify({
      overview: "进行中。", topics: [], keyPoints: [{ text: "会议进行中，几件事已经谈过。" }], decisions: [], risks: [], nextSteps: [],
      actionItems: meeting.actions.filter((item: { from: number }) => item.from <= seen).map((item: { all: string[][]; from: number; owner: Line; due: Line; who?: string }) => ({
        title: item.all.map((words) => words[0]).join(""), evidenceSegmentIds: [`S${item.from}`, ...(known(item.owner, seen) ? [`S${item.owner}`] : [])],
        owner: wrong ? meeting.participants[0] : known(item.owner, seen) ? item.who : "待确认",
        dueDate: known(item.due, seen) || item.due === "any" || wrong ? "周五" : "待确认"
      })),
      openQuestions: meeting.questions.filter((item: { open: number[] }) => item.open.includes(checkpoint))
        .map((item: { all: string[][] }) => ({ text: `${item.all.map((words) => words[0]).join("")}？`, evidenceSegmentId: "S2" })),
      agenda: meeting.agenda.map((item: { at: string[][] }, index: number) => ({
        index: index + 1, status: wrong ? "settled" : item.at[checkpoint][0],
        evidenceSegmentId: `S${Math.min(seen, 3 + index)}`
      }))
    }));
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("会上评测集", () => {
  it.each(meetings)("$id：标准答案与台词对得上", (meeting) => {
    const text = (line: number) => meeting.transcript[line - 1].text;
    expect(meeting.checkpoints.at(-1)).toBe(meeting.transcript.length);
    for (const item of meeting.agenda) {
      expect(item.at).toHaveLength(4);
      expect(item.at.flat().every((status: string) => ["pending", "discussed", "settled"].includes(status))).toBe(true);
    }
    for (const item of meeting.actions) {
      const from = item.from - 1;
      const nearby = meeting.transcript.slice(Math.max(0, from - 2), from + 3).map((segment) => segment.text).join("");
      expect(matchesGold(nearby, item), `${item.all[0][0]} 不在第 ${item.from} 句附近`).toBe(true);
      expect(Boolean(item.who)).toBe(typeof item.owner === "number");
      if (item.who) expect(meeting.participants).toContain(item.who);
      for (const line of [item.owner, item.due]) if (typeof line === "number") expect(text(line)).toBeTruthy();
    }
    for (const item of meeting.questions) expect(item.open.some((at: number) => item.closed.includes(at))).toBe(false);
  });

  it.each(meetings.flatMap((meeting) => meeting.recent.map((question: { after: number }) => ({ id: meeting.id, after: question.after, meeting, question }))))(
    "$id 第 $after 句：该说的在这段时间里，不该说的都在更早", ({ meeting, question }) => {
      const transcript = meeting.transcript.slice(0, question.after);
      const range = recentLines(buildChatLines(transcript), { minutes: question.minutes, toMs: transcript.at(-1)!.endMs });
      const inside = range.map((line) => line.raw).join("\n");
      const before = transcript.slice(0, transcript.length - range.length).map((segment) => segment.text).join("\n");
      for (const gold of question.has) expect(matchesGold(inside, gold), gold.all[0][0]).toBe(true);
      for (const gold of question.outside) {
        expect(matchesGold(inside, gold), gold.all[0][0]).toBe(false);
        expect(matchesGold(before, gold), gold.all[0][0]).toBe(true);
      }
    });
});

describe("会上评测打分", () => {
  const meeting = meetings[0];
  const snapshot = (agenda: object[], items: object[]) => ({ lines: 40, summary: { agenda }, items });

  it("没谈到却标成谈过、漏掉的和误报的分开计", () => {
    const score = scoreSnapshot(snapshot(
      [{ text: "员工宿舍", status: "discussed" }, { text: "招人", status: "settled" }, { text: "开业日期", status: "settled" }],
      [
        { kind: "action", text: "检查后厨排烟管道", missing: ["owner", "dueDate"] },
        { kind: "action", text: "订购保温杯", missing: ["dueDate"] },
        { kind: "question", text: "谁去付灯具尾款？", missing: [] }
      ]
    ), meeting, 3);
    expect(score.falseDiscussed).toEqual(["员工宿舍"]);
    expect(score.wrongSettled).toEqual(["招人"]);
    expect(score.missedTalk).toEqual(["装修进度", "开业活动", "消防验收"]);
    expect(score.found).toBe(4);
    expect(score.missedGaps).toEqual(["招牌：缺期限", "值班：缺负责人", "招、什么时候：没回答", "试营业：没回答"]);
    expect(score.falseAlarms).toEqual(["保温杯：期限已经说清"]);
  });

  it("只认这段原话里的数字；编号、时间和条目序号不算", () => {
    expect(inventedNumbers("1. 定了五十万 [S12]\n2. 12:30 说到 30%", "推广预算 50 万，占百分之三十")).toEqual([]);
    expect(inventedNumbers("住宿 550 元，毛利 12000", "住宿调到五百五一晚，毛利一万二")).toEqual([]);
    expect(inventedNumbers("预算六十万，共 3 件事", "推广预算 50 万")).toHaveLength(1);
  });

  it("把更早的内容说成刚才、引到范围外都算错", () => {
    const [question] = meeting.recent;
    const range = buildChatLines(meeting.transcript).slice(10, 20);
    const sources = Object.fromEntries(range.map((line) => [line.label, { label: line.label }]));
    expect(scoreRecent({ content: "招人差 5 个 [S12]；保温杯由方琪订 [S20]", sources, range }, question)).toEqual({ missed: [], outside: [], outsideCitations: 0, invented: [] });
    expect(scoreRecent({ content: "停车场签了 [S3]；保温杯 100 个", sources, range }, question)).toMatchObject({ missed: ["招、7"], outside: ["停车"], outsideCitations: 1 });
  });

  it("第 20 分钟以后取最低的一次；服务端不报用量时没有结果", () => {
    expect(lowestCacheShare([{ minute: 10, input: 100, cached: 0 }, { minute: 20, input: 100, cached: 85 }, { minute: 30, input: 100, cached: 90 }])).toBe(0.85);
    expect(lowestCacheShare([{ minute: 20 }])).toBeNull();
  });
});

describe("用假服务走通", () => {
  it.each(meetings)("$id：按标准答案作答时，没定的事全部找出，没有误报", async (meeting) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(fakeModel(meeting) as typeof fetch);
    const scores = (await replayMeeting(profile, "k", meeting)).map((item, index) => scoreSnapshot(item, meeting, index));
    expect(scores.flatMap((score) => [...score.missedGaps, ...score.falseAlarms, ...score.falseDiscussed, ...score.wrongOwners])).toEqual([]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);
  });

  it("模型漏报、乱标时，分数过不了线", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(fakeModel(meetings[0], true) as typeof fetch);
    const scores = (await replayMeeting(profile, "k", meetings[0])).map((item, index) => scoreSnapshot(item, meetings[0], index));
    const total = aggregateLive(scores, [{ missed: [], outside: [], outsideCitations: 0, invented: [] }]);
    expect(total.gapRecall).toBeLessThan(0.9);
    expect(total.falseDiscussed).toBeGreaterThan(0);
    expect(meetsTargets(total)).toBe(false);
    // 负责人对照过原话，乱写的一个也留不下。
    expect(total.wrongOwners).toBe(0);
  });

  it("「刚才」题走问答请求，引用索引只有这段时间", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("在订保温杯 [S20]"));
    const answer = await askRecent(profile, "k", meetings[0], meetings[0].recent[0]);
    expect(answer.content).toContain("保温杯");
    expect(answer.sources.S20).toBeTruthy();
    expect(answer.sources.S3).toBeUndefined();
  });

  it("一小时的会按固定间隔更新并记下用量", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply(
      JSON.stringify({ overview: "进行中。", keyPoints: [{ text: "会议进行中，几件事已经谈过。" }] }),
      { prompt_tokens: 1_000, prompt_tokens_details: { cached_tokens: 900 } }
    ));
    const transcript = hourTranscript(meetings);
    expect(transcript.at(-1)!.endMs / 60_000).toBeGreaterThan(59);
    const updates = await measureCache(profile, "k", { ...meetings[0], transcript }, 20);
    expect(updates).toEqual([20, 40, 60].map((minute) => ({ minute, input: 1_000, cached: 900 })));
    expect(lowestCacheShare(updates)).toBe(0.9);
  });
});
