import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCapabilities } from "../electron/services/llm-capabilities.mjs";
import { requestStructuredJson, summarizeWithOpenAICompatible, testModelProfile } from "../electron/services/providers.mjs";
import * as schemas from "../electron/services/summary-schemas.mjs";
import { applyVerificationPatch, runSummaryPipeline } from "../electron/services/summary-pipeline.mjs";

const anthropic = (model: string) => ({ baseUrl: "https://api.anthropic.com", model, options: { apiFlavor: "anthropic" } });
const gemini = (model: string) => ({ baseUrl: "https://generativelanguage.googleapis.com", model, options: { apiFlavor: "gemini" } });
const openai = (model: string, baseUrl = "https://gateway.example/v1") => ({ baseUrl, model, options: {} });

const sse = (...frames: unknown[]) => new Response(
  frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } }
);
const chatReply = (content: string) => sse({ choices: [{ delta: { content } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, "[DONE]");
const bodies = (mock: { mock: { calls: unknown[][] } }) =>
  mock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
const schema = schemas.KEY_POINTS_SCHEMA;

afterEach(() => vi.restoreAllMocks());

describe("模型能力判断", () => {
  it("新一代 Claude 不发采样参数，旧款保留；思考档位只给支持的型号", () => {
    expect(modelCapabilities(anthropic("claude-opus-5-6"))).toMatchObject({ sampling: false, schema: true, adaptiveThinking: false });
    expect(modelCapabilities(anthropic("claude-opus-4-7"))).toMatchObject({ sampling: false, adaptiveThinking: true });
    expect(modelCapabilities(anthropic("claude-sonnet-4-6"))).toMatchObject({ sampling: true, adaptiveThinking: true });
    expect(modelCapabilities(anthropic("claude-haiku-4-5-20251001"))).toMatchObject({ sampling: true, effort: null, schema: true });
    expect(modelCapabilities(anthropic("claude-sonnet-4-20250514"))).toMatchObject({ sampling: true, effort: null, schema: false });
  });

  it("中档思考在只有低、高两档的模型上按高档发送", () => {
    expect(modelCapabilities(openai("glm-5.3")).effort?.("medium")).toBe("high");
    expect(modelCapabilities(openai("kimi-k3.1-pro")).effort?.("low")).toBe("low");
    expect(modelCapabilities(openai("qwen4-max")).effort?.("medium")).toBe("high");
    expect(modelCapabilities(openai("qwen3.8-plus")).effort).toBeNull();
    expect(modelCapabilities(openai("gpt-6.1-terra")).effort?.("medium")).toBe("medium");
    expect(modelCapabilities(gemini("gemini-2.5-flash")).effort).toBeNull();
  });

  it("聚合平台的前缀不影响识别，认不出的模型用最保守的参数", () => {
    expect(modelCapabilities(openai("~openai/gpt-latest"))).toMatchObject({ sampling: false, schema: true });
    expect(modelCapabilities(openai("anthropic/claude-opus-5-6"))).toMatchObject({ sampling: false, effort: null, schema: false });
    expect(modelCapabilities(openai("corp-llm"))).toMatchObject({ sampling: true, effort: null, schema: false });
    expect(modelCapabilities({ ...openai("gpt-5"), transport: "ollama" })).toMatchObject({ sampling: true, schema: false });
  });
});

describe("结构化请求", () => {
  it("Schema 满足严格模式：对象字段全部必填且禁止额外字段", () => {
    const visit = (node: Record<string, any>) => {
      if (node.type === "object") {
        expect(node.additionalProperties).toBe(false);
        expect(node.required).toEqual(Object.keys(node.properties));
        Object.values(node.properties).forEach((child) => visit(child as Record<string, any>));
      }
      if (node.type === "array") visit(node.items);
    };
    Object.values(schemas).forEach((item) => visit(item as Record<string, any>));
  });

  it("Claude：流式、Schema、思考档位齐全，忽略思考块只取正文", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(
      { type: "content_block_start", content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "{\"keyPoints\":" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "[]}" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } }
    ));
    const progress: string[] = [];
    const result = await requestStructuredJson(anthropic("claude-sonnet-5-6"), "k", {
      userPrompt: "x", schema, effort: "medium", onProgress: (phase: string) => progress.push(phase)
    });
    expect(result).toEqual({ keyPoints: [] });
    expect(progress).toEqual(["waiting_body", "reasoning", "receiving"]);
    const [body] = bodies(fetchMock);
    expect(body).toMatchObject({ stream: true, max_tokens: 64_000, output_config: { effort: "medium", format: { type: "json_schema", schema } } });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("thinking");
  });

  it("Gemini 3：思考档位与 Schema 放在 generationConfig 里", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(
      { candidates: [{ content: { parts: [{ text: "想一想", thought: true }] } }] },
      { candidates: [{ content: { parts: [{ text: "{\"keyPoints\":[]}" }] }, finishReason: "STOP" }] }
    ));
    await expect(requestStructuredJson(gemini("gemini-3.6-flash"), "k", { userPrompt: "x", schema, effort: "low" }))
      .resolves.toEqual({ keyPoints: [] });
    expect(bodies(fetchMock)[0].generationConfig).toMatchObject({
      thinkingConfig: { thinkingLevel: "low" }, responseMimeType: "application/json", responseJsonSchema: schema
    });
  });

  it("GPT-6：json_schema 严格模式加 reasoning_effort，不带 temperature 和 max_tokens", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(chatReply("{}"));
    await requestStructuredJson(openai("gpt-6.1-terra"), "k", { userPrompt: "x", schema });
    const [body] = bodies(fetchMock);
    expect(body).toMatchObject({ reasoning_effort: "medium", response_format: { type: "json_schema", json_schema: { strict: true } } });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("参数被点名拒绝时只去掉那一项，Schema 先退到普通 JSON 模式", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Unsupported parameter: reasoning_effort", { status: 400 }))
      .mockResolvedValueOnce(new Response("response_format json_schema is not supported", { status: 400 }))
      .mockResolvedValueOnce(chatReply("{}"));
    await requestStructuredJson(openai("gpt-6.1-terra"), "k", { userPrompt: "x", schema });
    const [, second, third] = bodies(fetchMock);
    expect(second).not.toHaveProperty("reasoning_effort");
    expect(second.response_format.type).toBe("json_schema");
    expect(third.response_format).toEqual({ type: "json_object" });
    expect(third.stream).toBe(true);
  });

  it("不认得的模型拒绝 temperature 时去掉后重试；模型不存在则直接报错", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("temperature is not supported with this model", { status: 400 }))
      .mockResolvedValueOnce(chatReply("{}"));
    await requestStructuredJson(openai("corp-llm"), "k", { userPrompt: "x" });
    expect(bodies(fetchMock)[1]).not.toHaveProperty("temperature");

    fetchMock.mockReset().mockResolvedValue(new Response("The model `gpt-5-mini` does not exist", { status: 404 }));
    await expect(requestStructuredJson(openai("gpt-5-mini"), "k", { userPrompt: "x" })).rejects.toThrow(/404/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("原生协议的截断、拒答和中途断流都有明确结果，不会当成残缺 JSON", async () => {
    const stop = (reason: string) => sse(
      { type: "content_block_delta", delta: { type: "text_delta", text: "{\"key" } },
      { type: "message_delta", delta: { stop_reason: reason } }
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(stop("max_tokens"));
    const run = () => requestStructuredJson(anthropic("claude-sonnet-5-6"), "k", { userPrompt: "x", schema });
    await expect(run()).rejects.toThrow(/输出长度上限/);
    fetchMock.mockResolvedValueOnce(stop("refusal"));
    await expect(run()).rejects.toThrow(/安全策略/);
    fetchMock.mockReset()
      .mockResolvedValueOnce(sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }))
      .mockResolvedValueOnce(sse({ type: "content_block_delta", delta: { type: "text_delta", text: "{}" } }, { type: "message_delta", delta: { stop_reason: "end_turn" } }));
    await expect(run()).resolves.toEqual({});
  });

  it("官方 DeepSeek 只在事实核验时打开思考", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => chatReply("{}"));
    const profile = openai("deepseek-flash", "https://api.deepseek.com/v1");
    await requestStructuredJson(profile, "k", { userPrompt: "x" });
    await requestStructuredJson(profile, "k", { userPrompt: "x", think: true, effort: "high" });
    const [ordinary, verify] = bodies(fetchMock);
    expect(ordinary).toMatchObject({ thinking: { type: "disabled" }, max_tokens: 8_192, temperature: 0.2 });
    expect(verify).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "high" });
    expect(verify).not.toHaveProperty("max_tokens");
    expect(verify).not.toHaveProperty("temperature");
  });

  it("测试连接给会思考的模型留出输出空间", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: "OK" }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await expect(testModelProfile({ kind: "llm", ...anthropic("claude-opus-5-6") }, "k")).resolves.toMatchObject({ ok: true });
    const [body] = bodies(fetchMock);
    expect(body.max_tokens).toBeGreaterThanOrEqual(2_048);
    expect(body).not.toHaveProperty("temperature");
  });
});

const lines = ["先按三百九十九定价。", "渠道没有空间。", "那定价就四百二十九。", "包装厂我去约。", "包装厂已经留了档期，不用约了。"];
const transcript = lines.map((text, index) => ({
  id: `seg-${index + 1}`, startMs: index * 5_000, endMs: index * 5_000 + 4_000, speakerId: "a", speakerName: "何俊", text, status: "final"
}));
const input = { title: "定价会", participants: ["何俊", "待识别", "发言人 2"], goals: [], notes: [], transcript, previousSummary: {} };

describe("纪要提示词与核验", () => {
  it("空字符串字段按缺失处理，不影响整份纪要", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(chatReply(JSON.stringify({
      topics: ["定价"], discussionSections: [{ title: "定价", points: [{ heading: "", text: "定价 429 元", evidenceSegmentId: "" }], table: { columns: [], rows: [] } }],
      metrics: [], decisions: [{ text: "定价 429 元", evidenceSegmentId: "S3" }],
      actionItems: [{ title: "通知渠道", owner: "", dueDate: "", status: "todo", evidenceSegmentIds: [] }],
      openQuestions: [], risks: [], nextSteps: [], keyPoints: [{ text: "定价｜定价 429 元", evidenceTime: "" }], overview: ""
    })));
    const summary = await summarizeWithOpenAICompatible(openai("gpt-6.1-terra"), "k", input, true);
    expect(summary.discussionSections[0]).not.toHaveProperty("table");
    expect(summary.actionItems[0]).toMatchObject({ owner: "待确认", dueDate: "待确认" });
    expect(summary.decisionEvidence).toEqual([{ text: "定价 429 元", segmentId: "seg-3" }]);
    expect(summary.keyPointTimes).toEqual([null]);
  });

  it("提示词带上真实参会人，并要求只保留最终版本", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(chatReply("{\"keyPoints\":[\"定价 429 元\"]}"));
    await summarizeWithOpenAICompatible(openai("corp-llm"), "k", input, true);
    const prompt = bodies(fetchMock)[0].messages.at(-1).content;
    expect(prompt).toContain("参会人：何俊。");
    expect(prompt).toContain("以最后一次确认的为准");
  });

  it("核验补丁按原始下标先改后删，并给新增条目带上证据", () => {
    const sources = transcript.map((segment, index) => ({ id: segment.id, label: `S${index + 1}` }));
    const base = {
      overview: "定价 399 元", keyPoints: ["定价 399 元", "渠道没有空间"], keyPointHeadlines: ["定价", null],
      discussionSections: [{ title: "定价", points: [{ text: "定价 399 元", evidenceSegmentId: "seg-1" }] }],
      decisions: ["定价 399 元"], decisionEvidence: [{ text: "定价 399 元", segmentId: "seg-1" }],
      actionItems: [{ id: "a", title: "约包装厂", owner: "何俊", dueDate: "待确认" }, { id: "b", title: "通知渠道", owner: "何俊", dueDate: "明天" }],
      openQuestions: ["包装厂有没有档期"], risks: []
    };
    const { summary, issuesFixed } = applyVerificationPatch(base, { patch: {
      overview: "定价 429 元",
      keyPointFixes: [{ index: 0, text: "最终定价｜定价 429 元" }, { index: 9, text: "越界" }],
      sectionPointFixes: [{ section: 0, point: 0, text: "定价由 399 元改为 429 元" }],
      removeDecisionIndices: [0], addDecisions: [{ text: "定价 429 元", evidenceSegmentId: "S3" }],
      actionItemFixes: [{ index: 1, title: "", owner: "", dueDate: "待确认" }], removeActionItemIndices: [0],
      addActionItems: [{ title: "更新报价单", owner: "", dueDate: "", evidenceSegmentIds: ["S3", "S99"] }],
      removeOpenQuestionIndices: [0]
    } }, sources);
    expect(summary).toMatchObject({
      overview: "定价 429 元", keyPoints: ["定价 429 元", "渠道没有空间"], keyPointHeadlines: ["最终定价", null],
      decisions: ["定价 429 元"], decisionEvidence: [{ text: "定价 429 元", segmentId: "seg-3" }], openQuestions: []
    });
    expect(summary.discussionSections[0].points[0]).toEqual({ text: "定价由 399 元改为 429 元", evidenceSegmentId: "seg-1" });
    expect(summary.actionItems.map((item: { title: string; dueDate: string; evidenceSegmentIds?: string[] }) => [item.title, item.dueDate, item.evidenceSegmentIds]))
      .toEqual([["通知渠道", "待确认", undefined], ["更新报价单", "待确认", ["seg-3"]]]);
    expect(issuesFixed).toBe(9);
    expect(base.keyPoints[0]).toBe("定价 399 元");
  });

  it("高质量模式：核验对照整场原文，思考更深", async () => {
    const long = Array.from({ length: 900 }, (_, index) => ({
      id: `l-${index}`, startMs: index * 5_000, endMs: index * 5_000 + 4_000, speakerId: "a", speakerName: "何俊",
      text: `第 ${index} 条进展，联调接口的情况已经同步给渠道。`, status: "final"
    }));
    const calls: Array<{ userPrompt: string; effort: string; think: boolean }> = [];
    let summaryEffort;
    await runSummaryPipeline(openai("gpt-6.1-terra"), "k", { ...input, transcript: long }, {
      final: true, qualityMode: "high",
      summarizeSingleStage: async (...args: unknown[]) => { summaryEffort = args[7]; return { keyPoints: ["进展正常"], actionItems: [], decisions: [] }; },
      requestJson: async (_profile: unknown, _key: unknown, options: any) => { calls.push(options); return { patch: {} }; }
    });
    expect(summaryEffort).toBe("high");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ effort: "high", think: true });
    expect(calls[0].userPrompt).toContain("第 450 条进展");
    expect(calls[0].userPrompt).toContain("第 899 条进展");
  });
});
