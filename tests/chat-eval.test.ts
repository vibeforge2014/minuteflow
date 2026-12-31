import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aggregateAnswers, saysNotFound, scoreAnswer } from "../electron/services/chat-eval.mjs";
import { askLibrary, createMemoryLibrary } from "../electron/services/library-chat.mjs";
import { chatWithMeetingContext } from "../electron/services/providers.mjs";
import { openItemsOf } from "../shared/carried-over.mjs";
import { contradictsCompletion } from "../electron/services/carried-over.mjs";
import { matchesGold, scoreCarriedOver } from "../electron/services/summary-eval.mjs";
import { buildChatLines, selectChatTranscript } from "../shared/meeting-chat.mjs";
import { loadLibrarySet, loadSingleSet } from "../scripts/chat-eval/sets.mjs";

const root = path.resolve(__dirname, "..");
const single = await loadSingleSet(root);
const library = await loadLibrarySet(root);
const series = JSON.parse(readFileSync(path.join(root, "eval/summary/series.json"), "utf8"));

afterEach(() => vi.restoreAllMocks());

/** 不调用真实模型：记下发出去的请求，回一句固定的话。 */
function captureRequests() {
  const bodies: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "好" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
  });
  return bodies;
}

describe("问答评测打分", () => {
  const sources = {
    S1: { label: "S1", segmentId: "seg-1" }, S2: { label: "S2", segmentId: "seg-2" },
    "M2-S3": { label: "M2-S3", segmentId: "seg-3", meetingId: "r2" }
  };
  const question = { type: "changed", gold: { all: [["60万"]] }, evidence: ["seg-2"] };

  it("答案和引用分开计分", () => {
    expect(scoreAnswer({ content: "批了六十万 [S2]。", sources }, question)).toMatchObject({ correct: true, citedSegment: true, citedMeeting: null, invalidCitations: 0 });
    expect(scoreAnswer({ content: "批了 60 万 [S1]。", sources }, question)).toMatchObject({ correct: true, citedSegment: false });
    expect(scoreAnswer({ content: "批了八十万 [S2][S9]。", sources }, question)).toMatchObject({ correct: false, citedSegment: true, invalidCitations: 1 });
    expect(scoreAnswer({ content: "六十万 [M2-S3]", sources }, { ...question, evidence: ["r2/seg-3"], meetings: ["r2"] })).toMatchObject({ citedSegment: true, citedMeeting: true });
  });

  it("没提到的事要明说；说过的事答成没提到，记为误报", () => {
    expect(scoreAnswer({ content: "这场会议没有提到保修期。", sources }, { type: "absent" }).correct).toBe(true);
    expect(scoreAnswer({ content: "保修期是一年。", sources }, { type: "absent" }).correct).toBe(false);
    expect(scoreAnswer({ content: "会上没有提到预算。", sources }, question)).toMatchObject({ correct: false, falseNotFound: true });
    expect(["会议中未提及", "没有找到相关内容", "记录里没有保修期的信息", "无法确定"].every(saysNotFound)).toBe(true);
    expect(saysNotFound("预算没有增加，定为六十万")).toBe(false);
  });

  it("汇总时，不适用的项不计入分母", () => {
    expect(aggregateAnswers([
      { correct: true, citedSegment: true, citedMeeting: null, falseNotFound: false, invalidCitations: 0 },
      { correct: false, citedSegment: null, citedMeeting: null, falseNotFound: true, invalidCitations: 2 }
    ])).toEqual({ questions: 2, correct: 0.5, citedSegment: 1, citedMeeting: null, falseNotFound: 1, invalidCitations: 2 });
  });

  it("误报「已完成」单独列出，状态判错时不重复扣证据", () => {
    const gold = { a: { status: ["done"], evidence: [2] }, b: { status: ["in_progress"], evidence: [3] }, c: { status: ["not_mentioned"] } };
    expect(scoreCarriedOver([
      { id: "a", text: "甲", status: "done", evidenceSegmentId: "seg-2" }, { id: "b", text: "乙", status: "done", evidenceSegmentId: "seg-3" }, { id: "c", text: "丙", status: "not_mentioned" }
    ], gold)).toEqual({ items: 3, correct: 2, falseDone: ["乙"], evidenceChecked: 1, evidenceCorrect: 1 });
  });
});

describe("评测集自查", () => {
  it("单场：标准答案能从证据句里读出来", () => {
    for (const { meeting, questions } of single) {
      const text = new Map(meeting.transcript.map((segment) => [segment.id, segment.text]));
      for (const question of questions.filter((item) => item.type !== "absent")) {
        expect(matchesGold(question.evidence.map((id: string) => text.get(id)).join("\n"), question.gold), question.id).toBe(true);
      }
    }
  });

  it("跨会议：标准答案能从证据句和会议日期里读出来", () => {
    for (const question of library.questions.filter((item) => item.type !== "absent")) {
      const evidence = question.evidence.map((key: string) => {
        const [meetingId, segmentId] = key.split("/");
        const meeting = library.meetings.find((item) => item.id === meetingId)!;
        const [, month, day] = meeting.scheduledAt.slice(0, 10).split("-").map(Number);
        return `${month}月${day}日 ${meeting.transcript.find((segment) => segment.id === segmentId)!.text}`;
      });
      expect(matchesGold(evidence.join("\n"), question.gold), question.id).toBe(true);
    }
  });

  it("上次遗留：标准答案覆盖上一场留下的每一条，证据句都存在", () => {
    for (const item of series.cases) {
      expect(Object.keys(item.gold).sort()).toEqual(openItemsOf({ summary: item.previous }).map((entry) => entry.id).sort());
      for (const { evidence = [] } of Object.values(item.gold) as Array<{ evidence?: number[] }>) {
        expect(evidence.every((line) => line >= 1 && line <= item.lines.length)).toBe(true);
      }
    }
  });
});

describe("误报「已完成」的本机防线", () => {
  const spoken = series.cases.flatMap((item: { lines: string[][]; gold: Record<string, { status: string[]; evidence?: number[] }> }) =>
    Object.values(item.gold).flatMap(({ status, evidence = [] }) => evidence.map((line) => [status[0], item.lines[line - 1][1]])));

  it.each(spoken.filter(([status, text]: string[]) => status === "in_progress" && !/[？?]$/.test(text)))("%s：「%s」不足以算完成", (_status, text) => {
    expect(contradictsCompletion(text)).toBe(true);
  });

  it.each(spoken.filter(([status]: string[]) => status === "done"))("%s：「%s」不会被误拦", (_status, text) => {
    expect(contradictsCompletion(text)).toBe(false);
  });
});

describe("证据句有没有送到模型面前（不调用真实模型）", () => {
  const profile = { baseUrl: "https://example.test/v1", model: "unknown-model" };

  it.each([[undefined], [8_000], [4_000]])("单场问答，窗口 %s", async (contextTokens) => {
    const missed: string[] = [];
    for (const { meeting, questions } of single) {
      const text = new Map(meeting.transcript.map((segment) => [segment.id, segment.text]));
      for (const question of questions.filter((item) => item.evidence)) {
        const bodies = captureRequests();
        await chatWithMeetingContext({ ...profile, options: contextTokens ? { contextTokens } : {} }, "key", { question: question.question, context: meeting });
        if (!question.evidence.some((id: string) => bodies[0].includes(text.get(id)!))) missed.push(question.id);
        vi.restoreAllMocks();
      }
    }
    expect(missed).toEqual([]);
  });

  it("长会只留四分之一篇幅，证据句仍在里面", () => {
    const { meeting, questions } = single.find((item) => item.id === "full-day")!;
    const lines = buildChatLines(meeting.transcript);
    const maxChars = Math.floor(selectChatTranscript(lines, { question: "", maxChars: 1e9 }).text.length / 4);
    for (const question of questions.filter((item) => item.evidence)) {
      const { text, partial } = selectChatTranscript(lines, { question: question.question, maxChars });
      expect(partial).toBe(true);
      expect(question.evidence.some((id: string) => text.includes(lines.find((line) => line.segmentId === id)!.raw)), question.id).toBe(true);
    }
  });

  it("跨会议问答，模型不支持工具时由本机检索", async () => {
    const store = createMemoryLibrary(library.meetings, library.topics);
    const missed: string[] = [];
    for (const question of library.questions.filter((item) => item.evidence)) {
      const bodies = captureRequests();
      const scope = question.scope === "all" ? { kind: "all" } : { kind: "topic", topicId: question.scope };
      await askLibrary(profile, "key", { question: question.question, scope, store });
      const sent = question.evidence.filter((key: string) => {
        const [meetingId, segmentId] = key.split("/");
        return bodies[0].includes(library.meetings.find((item) => item.id === meetingId)!.transcript.find((segment) => segment.id === segmentId)!.text);
      });
      if (!sent.length) missed.push(question.id);
      vi.restoreAllMocks();
    }
    expect(missed).toEqual([]);
  });
});
