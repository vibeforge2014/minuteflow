import { afterEach, describe, expect, it, vi } from "vitest";
import { askLibrary, createMemoryLibrary } from "../electron/services/library-chat.mjs";
import { streamChatTurn, ToolsUnsupportedError } from "../electron/services/providers.mjs";
import { libraryConsentKey, spellOutCitations } from "../shared/meeting-chat.mjs";

const claude = { id: "c", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-6", options: { apiFlavor: "anthropic" } };
const gemini = { id: "g", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-3.6-flash", options: { apiFlavor: "gemini" } };
const deepseek = { id: "d", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", options: {} };
const gpt = { id: "o", baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", options: {} };

const talk = (id: string, lines: Array<[string, string]>) => lines.map(([speakerName, text], index) => ({
  id: `${id}-${index + 1}`, startMs: index * 60_000, endMs: (index + 1) * 60_000, speakerId: speakerName, speakerName, text, status: "final"
}));
const meeting = (id: string, title: string, day: string, topicId: string | undefined, lines: Array<[string, string]>, summary = {}) => ({
  id, title, scheduledAt: new Date(`${day}T10:00:00`).toISOString(), durationSeconds: 600, participants: ["我", "周敏"], topicId,
  goals: [], tags: [], notes: [], notesMarkdown: "", transcript: talk(id, lines),
  summary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], ...summary }
});
const topics = [{ id: "t1", name: "服务器迁移" }, { id: "t2", name: "市场活动" }];
const meetings = [
  meeting("a", "迁移启动会", "2026-12-01", "t1", [["张伟", "服务器迁移定在十二月十号。"], ["周敏", "我来负责数据库。"]],
    { overview: "确定迁移日期。", actionItems: [{ id: "1", title: "备份数据库", owner: "周敏", dueDate: "12月8日", status: "todo", done: false, evidenceSegmentIds: ["a-2"] }] }),
  meeting("b", "迁移复盘会", "2026-12-08", "t1", [["张伟", "迁移日期改到十二月二十号。"], ["周敏", "备份已经做完了。"]],
    { overview: "迁移延期。", actionItems: [{ id: "2", title: "通知客户", owner: "张伟", dueDate: "", status: "done", done: true }] }),
  meeting("c", "展会筹备", "2026-12-09", "t2", [["李雷", "展位费用是八万，服务器迁移和我们无关。"]]),
  { ...meeting("x", "已删除的迁移会", "2026-12-10", "t1", [["张伟", "迁移取消。"]]), deletedAt: "2026-12-11T00:00:00Z" }
];
const store = createMemoryLibrary(meetings, topics);
const topicScope = { kind: "topic" as const, topicId: "t1" };

const sse = (...frames: unknown[]) => new Response(
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } }
);
const claudeTool = (...calls: Array<[string, object]>) => sse(
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先查" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "我先找一下。" } },
  ...calls.flatMap(([name, input], position) => [
    { type: "content_block_start", index: position + 2, content_block: { type: "tool_use", id: `tu_${name}_${position}`, name, input: {} } },
    { type: "content_block_delta", index: position + 2, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }
  ])
);
const claudeText = (text: string) => sse(
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }
);
const bodies = (mock: { mock: { calls: unknown[][] } }) =>
  mock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
const replies = (...responses: Response[]) => {
  const mock = vi.spyOn(globalThis, "fetch");
  responses.forEach((response) => mock.mockResolvedValueOnce(response));
  return mock;
};
const toolText = (body: { messages: Array<{ content: unknown }> }, index: number) => {
  const content = body.messages[index].content as Array<{ content: string }>;
  return content.map((item) => item.content).join("\n");
};

afterEach(() => vi.restoreAllMocks());

describe("工具循环", () => {
  it("查找 → 读原话 → 回答，引用能落到具体会议的段落", async () => {
    const mock = replies(
      claudeTool(["search_meetings", { query: "迁移 日期" }]),
      claudeTool(["read_meeting", { meeting: "M1", part: "minutes" }], ["read_meeting", { meeting: "M2", part: "transcript" }]),
      claudeText("迁移改到二十号 [M2-S1]，原定十号 [M1-S1]，另有 [M9-S9]。")
    );
    const deltas: Array<Record<string, unknown>> = [];
    const result = await askLibrary(claude, "k", { question: "迁移哪天？", scope: topicScope, store }, (delta) => deltas.push(delta));
    expect(result.mode).toBe("tools");
    expect(Object.keys(result.sources)).toEqual(["M2-S1", "M1-S1"]);
    expect(result.sources["M2-S1"]).toMatchObject({ meetingId: "b", meetingTitle: "迁移复盘会", segmentId: "b-1", time: "00:00" });
    expect(result.meetings.map((item: { id: string }) => item.id).sort()).toEqual(["a", "b"]);

    const sent = bodies(mock);
    // 模型的完整回复（含思考签名）原样带回，同一轮的结果放在同一条消息里。
    expect(sent[1].messages[1].content[0]).toEqual({ type: "thinking", thinking: "先查", signature: "sig" });
    expect(sent[1].messages[1].content[2]).toMatchObject({ type: "tool_use", input: { query: "迁移 日期" } });
    expect(sent[2].messages[4].content.map((item: { type: string }) => item.type)).toEqual(["tool_result", "tool_result"]);
    expect(JSON.stringify(sent[2].messages).match(/cache_control/g)).toHaveLength(1);
    // 查资料前的过场话会清掉；正在做什么来自真实调用；引用随文字到达。
    expect(deltas.filter((delta) => delta.reset)).toHaveLength(2);
    expect(deltas.map((delta) => delta.activity).filter(Boolean)).toEqual(["正在查找「迁移 日期」", "正在读《迁移启动会》", "正在读《迁移复盘会》"]);
    expect(deltas.flatMap((delta) => Object.keys(delta.sources ?? {}))).toEqual(["M2-S1", "M1-S1"]);
  });

  it("范围由工具限制：查不到其他主题和已删除的会议", async () => {
    const mock = replies(
      claudeTool(["search_meetings", { query: "迁移" }], ["search_meetings", {}], ["read_meeting", { meeting: "M7", part: "minutes" }]),
      claudeText("好")
    );
    await askLibrary(claude, "k", { question: "？", scope: topicScope, store });
    const [, second] = bodies(mock);
    expect(toolText(second, 2)).not.toMatch(/展会|已删除/);
    expect(toolText(second, 2)).toContain("没有编号为「M7」的会议");
    expect(second.messages[2].content[2].is_error).toBe(true);
    expect(JSON.stringify(second.tools)).not.toContain("主题名称");
  });

  it("整个会议库可按主题、日期、人和行动项状态筛选", async () => {
    const mock = replies(
      claudeTool(
        ["search_meetings", { topic: "市场" }],
        ["search_meetings", { date_from: "2026-12-08", date_to: "2026-12-08" }],
        ["search_meetings", { participant: "李雷" }],
        ["search_meetings", { date_from: "上周" }],
        ["search_meetings", { topic: "不存在" }],
        ["list_action_items", { owner: "周敏" }],
        ["list_action_items", { status: "done" }]
      ),
      claudeText("好")
    );
    await askLibrary(claude, "k", { question: "？", scope: { kind: "all" }, store });
    const results = bodies(mock)[1].messages[2].content.map((item: { content: string }) => item.content);
    expect(results[0]).toContain("展会筹备");
    expect(results[0]).not.toContain("迁移启动会");
    expect(results[1]).toContain("迁移复盘会");
    expect(results[1]).not.toContain("展会筹备");
    expect(results[2]).toContain("展会筹备");
    expect(results[2]).not.toContain("迁移");
    expect(results[3]).toContain("YYYY-MM-DD");
    expect(results[4]).toContain("服务器迁移、市场活动");
    expect(results[5]).toMatch(/备份数据库（负责人：周敏；期限：12月8日；待办） \[M\d-S2\]/);
    expect(results[5]).not.toContain("通知客户");
    expect(results[6]).toMatch(/通知客户（负责人：张伟；期限：待确认；已完成） \[M\d\]/);
  });

  it("最多查 6 轮，之后改用本机检索作答，读过的会议仍全部列出", async () => {
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String((init as RequestInit).body));
      return body.tools ? claudeTool(["read_meeting", { meeting: "M1", part: "minutes" }], ["search_meetings", { query: "迁移" }]) : claudeText("二十号 [M1-S1]");
    });
    const result = await askLibrary(claude, "k", { question: "迁移哪天？", scope: topicScope, store });
    expect(mock).toHaveBeenCalledTimes(8);
    expect(result).toMatchObject({ mode: "search", content: "二十号 [M1-S1]" });
    expect(result.meetings).toHaveLength(2);
    expect(JSON.stringify(bodies(mock)[6].messages)).toContain("查询次数已用完");
  });

  it("没查就作答不算数：改为本机检索；接着上一轮的话说则保留", async () => {
    const mock = replies(claudeText("我猜是十号"), claudeText("二十号 [M1-S1]"));
    const result = await askLibrary(claude, "k", { question: "迁移日期是哪天？", scope: topicScope, store });
    expect(result).toMatchObject({ mode: "search", content: "二十号 [M1-S1]" });
    expect(bodies(mock)[1].messages[0].content).toContain("迁移日期改到十二月二十号");

    const followUp = replies(claudeText("改成列表：二十号"));
    const kept = await askLibrary(claude, "k", {
      question: "写成列表", history: [{ role: "user", text: "哪天" }, { role: "assistant", text: "二十号 [M3-S1]" }], scope: topicScope, store
    });
    expect(kept.mode).toBe("tools");
    expect(bodies(followUp).at(-1).messages[0].content).toContain("答：二十号 \n");
    expect(bodies(followUp).at(-1).messages[0].content).not.toContain("M3-S1");
  });

  it("Gemini 与 DeepSeek：思考签名、reasoning_content 与编号原样带回", async () => {
    const g = replies(
      sse({ candidates: [{ content: { parts: [{ functionCall: { id: "f1", name: "search_meetings", args: { query: "迁移" } }, thoughtSignature: "s" }] } }] }),
      sse({ candidates: [{ content: { parts: [{ text: "二十号 [M1-S1]" }] } }] })
    );
    expect((await askLibrary(gemini, "k", { question: "迁移？", scope: topicScope, store })).content).toBe("二十号 [M1-S1]");
    const second = bodies(g)[1];
    expect(second.contents[1].parts[0].thoughtSignature).toBe("s");
    expect(second.contents[2].parts[0].functionResponse).toMatchObject({ id: "f1", name: "search_meetings" });
    g.mockRestore();

    const d = replies(
      sse(
        { choices: [{ delta: { reasoning_content: "想一想" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "search_meetings", arguments: "{\"query\":" } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"迁移\"}" } }] } }] }
      ),
      sse({ choices: [{ delta: { content: "二十号 [M1-S1]" } }] })
    );
    await askLibrary(deepseek, "k", { question: "迁移？", scope: topicScope, store });
    const messages = bodies(d)[1].messages;
    expect(messages[2]).toMatchObject({ role: "assistant", reasoning_content: "想一想", tool_calls: [{ id: "c1", function: { arguments: "{\"query\":\"迁移\"}" } }] });
    expect(messages[3]).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("停止时直接结束，不再改走检索", async () => {
    const controller = new AbortController();
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    await expect(askLibrary(claude, "k", { question: "迁移？", scope: topicScope, store }, undefined, controller.signal)).rejects.toThrow("aborted");
    expect(mock).toHaveBeenCalledTimes(1);
  });
});

describe("本机检索后一次发送", () => {
  it("未核实支持工具的模型不带工具，直接附上命中的会议", async () => {
    const mock = replies(sse({ choices: [{ delta: { content: "二十号 [M1-S1]" } }] }));
    const result = await askLibrary(gpt, "k", { question: "服务器迁移的负责人和待办？", scope: { kind: "all" }, store });
    const [body] = bodies(mock);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(body.tools).toBeUndefined();
    expect(body.messages[1].content).toContain("备份数据库");
    expect(body.messages[1].content).not.toContain("迁移取消");
    expect(result.mode).toBe("search");
    expect(result.sources["M1-S1"]?.meetingId).toBeTruthy();
  });

  it("服务拒绝工具参数时改走检索；密钥错误则如实报错", async () => {
    replies(new Response("{\"error\":{\"message\":\"tools is not supported\"}}", { status: 400 }), sse({ choices: [{ delta: { content: "好" } }] }));
    expect((await askLibrary(deepseek, "k", { question: "迁移？", scope: topicScope, store })).mode).toBe("search");
    vi.restoreAllMocks();
    const denied = replies(new Response("{\"error\":{\"message\":\"bad key\"}}", { status: 401 }));
    await expect(askLibrary(deepseek, "k", { question: "迁移？", scope: topicScope, store })).rejects.toThrow();
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("小窗口模型不超量，并标明只读了部分", async () => {
    const long = createMemoryLibrary([meeting("l", "长会", "2026-12-01", "t1",
      Array.from({ length: 400 }, (_, index) => ["张伟", `第 ${index} 段讨论迁移的细节安排和各自的进度。`] as [string, string]))], topics);
    const mock = replies(sse({ choices: [{ delta: { content: "好" } }] }));
    const result = await askLibrary({ ...gpt, transport: "ollama", model: "qwen3" }, "", { question: "迁移细节？", scope: topicScope, store: long });
    expect(result.partial).toBe(true);
    expect(bodies(mock)[0].messages[1].content.length).toBeLessThan(5_000);
  });

  it("范围内没有会议时说明原因，不发请求", async () => {
    const mock = replies();
    await expect(askLibrary(claude, "k", { question: "？", scope: { kind: "topic", topicId: "none" }, store })).rejects.toThrow("这个主题下还没有会议");
    expect(mock).not.toHaveBeenCalled();
  });
});

describe("请求层", () => {
  it("只有报错点名工具时才判定为不支持", async () => {
    const tools = [{ name: "t", description: "d", parameters: { type: "object", properties: {} } }];
    replies(new Response("{\"error\":{\"message\":\"function calling is not enabled\"}}", { status: 400 }));
    await expect(streamChatTurn(deepseek, "k", { messages: [{ role: "user", content: "x" }], tools })).rejects.toBeInstanceOf(ToolsUnsupportedError);
  });

  it("授权按服务地址记录，本机服务不需要", () => {
    expect(libraryConsentKey(claude)).toBe("api.anthropic.com");
    expect(libraryConsentKey({ transport: "ollama", baseUrl: "http://192.168.1.2:11434" })).toBeNull();
    expect(libraryConsentKey({ baseUrl: "http://localhost:1234/v1" })).toBeNull();
    expect(libraryConsentKey({ id: "p", baseUrl: "乱写" })).toBe("profile:p");
  });

  it("带给下一轮的历史把编号写成会议名和时间", () => {
    expect(spellOutCitations("二十号 [M1-S1]", { "M1-S1": { label: "M1-S1", meetingTitle: "复盘会", time: "00:00" } })).toBe("二十号 （《复盘会》00:00）");
  });
});
