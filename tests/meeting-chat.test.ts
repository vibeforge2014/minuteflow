import { afterEach, describe, expect, it, vi } from "vitest";
import {
  askedRecentMinutes,
  buildChatLines,
  buildChatSources,
  buildRecentQuestion,
  citedSources,
  countInvalidCitations,
  questionTerms,
  RECENT_MINUTES,
  recentLines,
  recentQuestionTitle,
  selectChatTranscript,
  splitChatCitations,
  summaryToChatText
} from "../shared/meeting-chat.mjs";
import { buildChatSystemParts, chatWithMeetingContext, streamChatTurn } from "../electron/services/providers.mjs";
import { chatTranscriptBudgetChars } from "../shared/summary-budget.mjs";
import { hideOpenCitation, linkifyCitations } from "../src/lib/chat-citations";
import type { ChatMessage } from "../src/lib/chat-sessions";
import type { MeetingSummary, TranscriptSegment } from "../src/types";

vi.mock("../src/lib/api", () => ({ api: {} }));
const { chatHistory } = await import("../src/lib/chat-sessions");

const segment = (index: number, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id: `seg-${index}`, startMs: (index - 1) * 12_000, endMs: index * 12_000, speakerId: "a", speakerName: "张伟", text, status: "final", ...extra
});
const longMeeting = (count: number, special: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => segment(index + 1, special[index + 1] ?? `第 ${index + 1} 段在聊日常安排和进度，大家依次说了自己手上的事。`));
const summary = (patch: Partial<MeetingSummary> = {}): MeetingSummary => ({
  topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], ...patch
});
const sse = (...frames: unknown[]) => new Response(
  frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } }
);
const bodies = (mock: { mock: { calls: unknown[][] } }) =>
  mock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
const claude = { baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-6", options: { apiFlavor: "anthropic" } };
const openai = { baseUrl: "https://gateway.example/v1", model: "deepseek-flash", options: {} };

afterEach(() => vi.restoreAllMocks());

describe("转写编号", () => {
  it("编号按段落位置取，临时段占位但不输出", () => {
    const lines = buildChatLines([segment(1, "开场"), segment(2, "识别中", { status: "provisional" }), segment(3, "预算批了")]);
    expect(lines.map((line) => line.label)).toEqual(["S1", "S3"]);
    expect(lines[1].text).toBe("[S3 00:24] 张伟：预算批了");
    expect(buildChatLines([segment(1, "x")], "M2-")[0].label).toBe("M2-S1");
  });
});

describe("选段", () => {
  it("装得下就带整场，不再截掉开头", () => {
    const lines = buildChatLines(longMeeting(900));
    const picked = selectChatTranscript(lines, { question: "预算", maxChars: 120_000 });
    expect(picked).toMatchObject({ included: 900, total: 900, partial: false });
    expect(picked.text).toContain("[S1 00:00]");
  });

  it("装不下时，问题相关的段落无论在哪都带上，并留下开头和结尾", () => {
    const lines = buildChatLines(longMeeting(900, { 40: "服务器迁移的负责人定为周敏，周五前完成。", 41: "好的，我周五前给结果。" }));
    const picked = selectChatTranscript(lines, { question: "服务器迁移谁负责？", maxChars: 4_500 });
    expect(picked.partial).toBe(true);
    expect(picked.text.length).toBeLessThanOrEqual(4_500);
    expect(picked.text).toContain("服务器迁移的负责人定为周敏");
    expect(picked.text).toContain("[S41 ");
    expect(picked.text).toContain("[S1 ");
    expect(picked.text).toContain("[S900 ");
    expect(picked.text).toMatch(/此处省略 \d+ 段/);
  });

  it("追问没有可检索的词时，用上一问定位", () => {
    const lines = buildChatLines(longMeeting(900, { 300: "服务器迁移由周敏牵头。" }));
    const picked = selectChatTranscript(lines, { question: "那是谁呢？", previousQuestion: "服务器迁移定了吗", maxChars: 4_500 });
    expect(picked.text).toContain("服务器迁移由周敏牵头");
  });

  it("检索词去掉虚词，保留英文、数字与中文双字", () => {
    expect(questionTerms("Q3 的 ROI 是多少？")).toEqual(expect.arrayContaining(["q3", "roi"]));
    expect(questionTerms("这次会议有没有提到什么问题")).not.toContain("什么");
  });

  it("预算随模型窗口变化，小窗口至少留 2,000 字", () => {
    expect(chatTranscriptBudgetChars({ model: "claude-sonnet-5-6" }, 5_000)).toBe(115_000);
    expect(chatTranscriptBudgetChars({ model: "qwen3", transport: "ollama" }, 9_000)).toBe(2_000);
  });
});

describe("引用核对", () => {
  const sources = buildChatSources(buildChatLines(longMeeting(20)));

  it("编号换成来源，不存在的编号不成为引用", () => {
    const parts = splitChatCitations("预算已批 [S3]，迁移延期 [S99]。", sources);
    expect(parts).toEqual([
      { type: "text", text: "预算已批 " },
      { type: "cite", source: expect.objectContaining({ segmentId: "seg-3", time: "00:24" }) },
      { type: "text", text: "，迁移延期 " },
      { type: "text", text: "。" }
    ]);
    expect(countInvalidCitations("a [S3] b [S99] c [M1-S2]", sources)).toBe(2);
  });

  it("兼容多个编号、区间、整行开头与中文括号", () => {
    const labels = (text: string) => citedSources(text, sources).map((source) => source.label);
    expect(labels("甲 [S2, S5]")).toEqual(["S2", "S5"]);
    expect(labels("乙 [S2-S4]")).toEqual(["S2"]);
    expect(labels("丙 [S7 01:12]")).toEqual(["S7"]);
    expect(labels("丁 【S8】")).toEqual(["S8"]);
  });

  it("时间戳只有正好落在某段开头才算引用，普通方括号不受影响", () => {
    expect(citedSources("见 [00:24]", sources)).toHaveLength(1);
    expect(splitChatCitations("见 [00:25] 与 [附件]", sources)).toEqual([{ type: "text", text: "见 [00:25] 与 [附件]" }]);
  });

  it("渲染成按钮时原话经过转义，写了一半的编号先不显示", () => {
    const risky = buildChatSources(buildChatLines([segment(1, "\"><img src=x onerror=alert(1)>")]));
    const html = linkifyCitations("<p class=\"[S1]\">结论 [S1]</p>", risky);
    expect(html.match(/chat-cite/g)).toHaveLength(1);
    expect(html).not.toContain("<img");
    expect(linkifyCitations("<p>结论 [S9]</p>", risky)).toBe("<p>结论 </p>");
    expect(hideOpenCitation("结论 [S1")).toBe("结论 ");
    expect(hideOpenCitation("结论 [S1]")).toBe("结论 [S1]");
  });
});

describe("纪要文本", () => {
  it("带上编号引用，不带内部字段与视觉纪要", () => {
    const lines = buildChatLines(longMeeting(5));
    const text = summaryToChatText(summary({
      keyPoints: ["预算通过"], keyPointTimes: [24_000], keyPointHeadlines: ["预算"],
      actionItems: [{ id: "x1", title: "发合同", owner: "周敏", dueDate: "周五", status: "todo", done: false, evidenceSegmentIds: ["seg-4"] }],
      manualLocks: ["keyPoints:0"]
    }), lines);
    expect(text).toContain("- 预算：预算通过 [S3]");
    expect(text).toContain("发合同（负责人：周敏；期限：周五；待办） [S4]");
    expect(text).not.toContain("manualLocks");
    expect(summaryToChatText(summary({ overview: "很长".repeat(500) }), [], 100).length).toBeLessThanOrEqual(100);
  });
});

describe("提示词顺序与缓存", () => {
  it("规则 → 转写 → 纪要与笔记；断点落在最后一个写满的转写块", () => {
    const lines = buildChatLines(longMeeting(150));
    const parts = buildChatSystemParts(
      { title: "周会", participants: ["小林"], notes: ["带电脑"], summaryText: "概览：稳" },
      selectChatTranscript(lines, { maxChars: 120_000 })
    );
    expect(parts[0].text).toContain("会议标题：周会");
    expect(parts[0].text).toContain("不要编造");
    expect(parts.map((part) => Boolean(part.cache))).toEqual([false, false, true, false, false]);
    expect(parts.at(-1)?.text).toContain("概览：稳");
    expect(parts.at(-1)?.text).toContain("带电脑");
  });

  it("录音中追加转写后，断点之前的内容逐字不变", () => {
    const partsFor = (count: number) => buildChatSystemParts({ title: "周会" },
      selectChatTranscript(buildChatLines(longMeeting(count)), { maxChars: 120_000 }));
    const before = partsFor(130);
    const after = partsFor(175);
    const cut = before.findIndex((part) => part.cache);
    expect(after.slice(0, cut + 1).map((part) => part.text)).toEqual(before.slice(0, cut + 1).map((part) => part.text));
  });

  it("只带了部分转写时如实告诉模型，也不写缓存", () => {
    const parts = buildChatSystemParts({}, { text: "[S1 00:00] 甲：好", included: 1, total: 9, partial: true });
    expect(parts[0].text).toContain("1 / 9 段");
    expect(parts.some((part) => part.cache)).toBe(false);
    expect(buildChatSystemParts({}).map((part) => part.text).join("")).not.toContain("undefined");
  });

  it("Claude：系统提示分块带断点，历史是真正的多轮消息", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "周敏 [S3]" } }
    ));
    const result = await chatWithMeetingContext(claude, "k", {
      question: "那期限呢？",
      history: [{ role: "assistant", text: "孤立的回答" }, { role: "user", text: "谁负责？" }, { role: "assistant", text: "周敏 [S3]" }],
      context: { title: "周会", transcript: longMeeting(70) }
    });
    expect(result).toMatchObject({ content: "周敏 [S3]", reading: { included: 70, total: 70, partial: false } });
    const [body] = bodies(fetchMock);
    expect(body.system.filter((part: { cache_control?: unknown }) => part.cache_control)).toHaveLength(1);
    expect(body.messages).toEqual([
      { role: "user", content: "谁负责？" },
      { role: "assistant", content: "周敏 [S3]" },
      { role: "user", content: [{ type: "text", text: "那期限呢？", cache_control: { type: "ephemeral" } }] }
    ]);
  });

  it("兼容接口：系统提示合成一段，缓存标记被网关拒绝时去掉重试", async () => {
    const plain = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse({ choices: [{ delta: { content: "好" } }] }));
    await chatWithMeetingContext(openai, "k", { question: "？", context: { transcript: longMeeting(70) } });
    const [body] = bodies(plain);
    expect(typeof body.messages[0].content).toBe("string");
    expect(JSON.stringify(body)).not.toContain("cache_control");
    plain.mockRestore();

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{\"error\":{\"message\":\"cache_control is not supported\"}}", { status: 400 }))
      .mockResolvedValueOnce(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } }));
    await chatWithMeetingContext(claude, "k", { question: "？", context: { transcript: longMeeting(70) } });
    expect(JSON.stringify(bodies(fetchMock)[1])).not.toContain("cache_control");
  });

  it("流中途报错不当成完整回答", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse({ choices: [{ delta: { content: "一半" } }] }, { error: { message: "overloaded" } }));
    await expect(streamChatTurn(openai, "k", { messages: [{ role: "user", content: "x" }] })).rejects.toThrow("overloaded");
  });
});

describe("会话历史", () => {
  it("失败的回答和对应的提问不带给模型", () => {
    const message = (role: "user" | "assistant", text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: text, role, text, ...extra });
    expect(chatHistory([
      message("user", "问一"), message("assistant", "答一"),
      message("user", "问二"), message("assistant", "密钥无效", { failed: true }),
      message("user", "问三"), message("assistant", "答到一半", { stopped: true })
    ]).map((item) => item.text)).toEqual(["问一", "答一", "问三", "答到一半"]);
  });
});

describe("刚才说到哪了", () => {
  // 每段 12 秒，100 段正好 20 分钟。
  const lines = buildChatLines(longMeeting(100));
  const now = { minutes: 2, toMs: 20 * 60_000 };

  it("只取最近几分钟，跨过起点的那一段也算", () => {
    expect(recentLines(lines, now).map((line) => line.label)).toEqual(Array.from({ length: 10 }, (_, index) => `S${91 + index}`));
    expect(recentLines(lines, { ...now, toMs: 20 * 60_000 - 5_000 })[0].label).toBe("S90");
    // 停下来没人说话时，不能拿更早的内容充数。
    expect(recentLines(lines, { ...now, toMs: 23 * 60_000 })).toEqual([]);
  });

  it("画面按那时还在不在屏幕上算", () => {
    const page = { ...lines[0], label: "P1", pageId: "p1", startMs: 60_000, endMs: 60_000, untilMs: 19 * 60_000 };
    expect(recentLines([...lines, page], now).at(-1)?.label).toBe("P1");
    expect(recentLines([...lines, { ...page, untilMs: 120_000 }], now).at(-1)?.label).toBe("S100");
  });

  it("界面上的问法和手动输入都认得，普通问题不受影响", () => {
    for (const minutes of RECENT_MINUTES) expect(askedRecentMinutes(recentQuestionTitle(minutes))).toBe(minutes);
    expect(askedRecentMinutes(" 最近10分钟聊了啥 ")).toBe(10);
    for (const question of ["最近 2 分钟说了什么预算？", "最近 0 分钟说了什么？", "这次会议确认了什么？", ""]) expect(askedRecentMinutes(question)).toBeNull();
  });

  it("范围写在问题里，规则和转写与普通提问逐字相同，缓存照常命中", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => sse(
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好的 [S95]" } }, { type: "message_stop" }
    ));
    const context = { transcript: longMeeting(100) };
    await chatWithMeetingContext(claude, "k", { question: "谁负责？", context });
    await chatWithMeetingContext(claude, "k", { question: recentQuestionTitle(2), context: { ...context, recent: now } });
    const [plain, recent] = bodies(fetchMock);
    expect(recent.system).toEqual(plain.system);
    const asked = JSON.stringify(recent.messages.at(-1));
    expect(asked).toContain("[S91] 到 [S100]");
    expect(asked).toContain("只讲 18:00 到 20:00");
  });

  it("装不下时从最新一段往回放，这段时间一句不少", () => {
    const picked = selectChatTranscript(lines, { question: recentQuestionTitle(2), newestFirst: true, maxChars: 1_500 });
    expect(picked.partial).toBe(true);
    for (const line of recentLines(lines, now)) expect(picked.text).toContain(line.text);
    expect(picked.text.startsWith("（此处省略")).toBe(true);
    expect(picked.text).not.toContain("[S1 ");
  });

  it("这段时间没有内容时不发请求", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    await expect(chatWithMeetingContext(claude, "k", { question: "最近 2 分钟说了什么？", context: { transcript: longMeeting(5), recent: now } }))
      .rejects.toThrow("最近 2 分钟还没有转写出内容");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("只有画面、没有人说话时也能问", () => {
    const page = { ...lines[0], label: "P1", pageId: "p1", untilMs: 23 * 60_000 };
    expect(buildRecentQuestion([...lines, page], { ...now, toMs: 23 * 60_000 })).toContain("这段时间展示的画面");
  });
});
