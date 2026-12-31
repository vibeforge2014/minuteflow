import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSummaryPrompt, readInputUsage, requestStructuredJson, summarizeWithOpenAICompatible } from "../electron/services/providers.mjs";
import { fasterLiveModel } from "../src/lib/model-recommendation";
import type { ModelProfile } from "../src/types";

const line = (index: number, text = `第 ${index + 1} 句，说一说这件事的进展和安排。`) => ({
  id: `s${index}`, startMs: index * 6_000, endMs: index * 6_000 + 5_000, speakerId: "a", speakerName: "林悦", text, status: "final"
});
const meeting = (count: number, overrides = {}) => ({
  title: "发布评审", participants: ["林悦"], goals: ["定价"], notes: ["记一笔"],
  transcript: Array.from({ length: count }, (_, index) => line(index)),
  previousSummary: { keyPoints: [`上一版 ${count}`], decisions: [], actionItems: [] },
  detectedMeetingType: "通用会议", meetingTypeGuidance: `会议类型随内容变化 ${count}`,
  ...overrides
});
const profile = (options: object, model = "m", baseUrl = "https://example.test"): ModelProfile =>
  ({ id: "p", name: "p", kind: "llm", transport: "openai-chat", baseUrl, model, options, enabled: true, isDefault: true }) as unknown as ModelProfile;
const sse = (...frames: unknown[]) => new Response(
  frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } }
);
const REPLY = JSON.stringify({ topics: [], keyPoints: ["定了"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] });
const claudeReply = () => sse(
  { type: "message_start", message: { usage: { input_tokens: 40, cache_creation_input_tokens: 60, cache_read_input_tokens: 900 } } },
  { type: "content_block_delta", delta: { type: "text_delta", text: REPLY } },
  { type: "message_delta", delta: { stop_reason: "end_turn" } }
);
/** 两段文字从头开始相同的长度。 */
const sharedPrefix = (left: string, right: string) => {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return index;
};

afterEach(() => { vi.restoreAllMocks(); });

describe("滚动纪要的提示词顺序", () => {
  it("新增发言时，前面的规则和已有转写一字不变；会变的背景都在转写之后", () => {
    const earlier = buildSummaryPrompt(meeting(40));
    const later = buildSummaryPrompt(meeting(50));
    expect(sharedPrefix(earlier, later)).toBeGreaterThanOrEqual(earlier.indexOf("第 40 句"));
    const transcriptAt = later.indexOf("[S1 00:00]");
    for (const text of ["会议目标：定价", "人工笔记：记一笔", "上一版纪要，仅供延续"]) {
      expect(later.indexOf(text)).toBeGreaterThan(transcriptAt);
    }
    expect(later).toContain("不是会议原话");
  });

  it("会后终稿先提供背景，完整转写后再核对最终状态", () => {
    const prompt = buildSummaryPrompt(meeting(20), true);
    expect(prompt.indexOf("会议目标：定价")).toBeLessThan(prompt.indexOf("[S1 00:00]"));
    expect(prompt).toContain("进展和安排。");
    expect(prompt.lastIndexOf("进展和安排。")).toBeLessThan(prompt.indexOf("原文到此结束"));
    expect(prompt).toContain("核对发言归属、承诺程度、数字与期限");
  });

  it("会议超过上限后，窗口按台阶移动：多数相邻两次请求的前缀仍然相同", () => {
    const text = "这件事讲得比较细，把背景、分歧、数字和后面的安排都说了一遍，大家又补充了几点。".repeat(2);
    const prompts = Array.from({ length: 40 }, (_, step) => {
      const count = 420 + step * 4;
      return buildSummaryPrompt(meeting(count, { transcript: Array.from({ length: count }, (_, index) => line(index, `${index}${text}`)) }));
    });
    let moved = 0;
    for (let index = 1; index < prompts.length; index += 1) {
      const kept = sharedPrefix(prompts[index - 1], prompts[index]) / prompts[index].length;
      if (kept < 0.8) moved += 1;
    }
    // 40 次请求新增约 1.3 万字，四分之一窗口是 7500 字，窗口至多移动两次。
    expect(moved).toBeLessThanOrEqual(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("较早的进展可参考上一版纪要");
      expect(prompt.length).toBeLessThan(36_000);
    }
  });

  it("窗口之前翻出来、现在仍在屏幕上的画面照样带上", () => {
    const text = "这件事讲得比较细，把背景、分歧、数字和后面的安排都说了一遍，大家又补充了几点。".repeat(2);
    const transcript = Array.from({ length: 460 }, (_, index) => line(index, `${index}${text}`));
    const shown = (id: string, startMs: number, endMs: number) => ({ id, meetingId: "m", source: "window", startMs, spans: [{ startMs, endMs }], text: `画面 ${id}` });
    const prompt = buildSummaryPrompt(meeting(460, { transcript, pages: [shown("old", 1_000, 5_000), shown("still", 9_000, 2_750_000)] }));
    expect(prompt).toContain("画面 still");
    expect(prompt).not.toContain("画面 old");
    expect(prompt).toContain("带 P 编号的行");
  });
});

describe("滚动纪要的缓存断点与用量", () => {
  const request = async (count: number, onUsage?: (usage: object) => void) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => claudeReply());
    await summarizeWithOpenAICompatible(profile({ apiFlavor: "anthropic" }, "claude-haiku-5-5"), "k", meeting(count), false, undefined, undefined, undefined, "medium", onUsage);
    const content = JSON.parse(String(fetchMock.mock.calls.at(-1)![1]?.body)).messages[0].content as { text: string; cache_control?: object }[];
    fetchMock.mockRestore();
    return content;
  };

  it("Claude 的断点只放一个，在最后一个写满的转写块上；下一次请求能沿着它往回找到", async () => {
    const earlier = await request(41);
    const later = await request(50);
    const marked = (blocks: { cache_control?: object }[]) => blocks.flatMap((block, index) => (block.cache_control ? [index] : []));
    expect(marked(earlier)).toHaveLength(1);
    const [at] = marked(earlier);
    expect(earlier.slice(0, at + 1).map((block) => block.text)).toEqual(later.slice(0, at + 1).map((block) => block.text));
    expect(marked(later)[0] - at).toBeLessThan(20);
    expect(earlier.at(-1)!.text).toContain("上一版纪要");
  });

  it("最后一行可能还会续写，不放进断点", async () => {
    const blocks = await request(8);
    expect(blocks.some((block) => block.cache_control)).toBe(false);
    expect((await request(9)).filter((block) => block.cache_control)).toHaveLength(1);
  });

  it("其他协议拼成一段发送，用量只在需要时才要；网关不认就去掉重试", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("unknown field stream_options", { status: 400 }))
      .mockImplementation(async () => sse(
        { choices: [{ delta: { content: REPLY } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 1_000, prompt_tokens_details: { cached_tokens: 800 } } },
        "[DONE]"
      ));
    const usage: object[] = [];
    await summarizeWithOpenAICompatible(profile({}), "k", meeting(12), false, undefined, undefined, undefined, "medium", (value: object) => usage.push(value));
    await summarizeWithOpenAICompatible(profile({}), "k", meeting(12), false);
    const [first, second, third] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(first.stream_options).toEqual({ include_usage: true });
    expect(second).not.toHaveProperty("stream_options");
    expect(second.stream).toBe(true);
    expect(third).not.toHaveProperty("stream_options");
    expect(typeof third.messages.at(-1).content).toBe("string");
    expect(third.messages.at(-1).content).toBe(buildSummaryPrompt(meeting(12)));
    expect(usage).toEqual([{ input: 1_000, cached: 800 }]);
  });

  it("三种协议的用量归一成总输入和命中缓存的部分", () => {
    expect(readInputUsage("anthropic", { message: { usage: { input_tokens: 40, cache_creation_input_tokens: 60, cache_read_input_tokens: 900 } } })).toEqual({ input: 1_000, cached: 900 });
    expect(readInputUsage("gemini", { usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 300 } })).toEqual({ input: 500, cached: 300 });
    expect(readInputUsage("openai", { usage: { prompt_tokens: 500, prompt_cache_hit_tokens: 400 } })).toEqual({ input: 500, cached: 400 });
    expect(readInputUsage("openai", { choices: [] })).toBeUndefined();
  });

  it("读图请求带图片时仍发一整段文字", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => claudeReply());
    await requestStructuredJson(profile({ apiFlavor: "anthropic" }, "claude-haiku-5-5"), "k", { userPrompt: [{ text: "甲", cache: true }, { text: "乙" }], images: [{ mediaType: "image/png", data: "AA" }] });
    const content = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages[0].content;
    expect(content.at(-1)).toEqual({ type: "text", text: "甲乙" });
  });
});

describe("会上用的模型", () => {
  it("只对查证过的组合给建议", () => {
    expect(fasterLiveModel(profile({ apiFlavor: "anthropic" }, "claude-sonnet-5-6"))?.model).toBe("claude-haiku-5-5");
    expect(fasterLiveModel(profile({ apiFlavor: "anthropic" }, "claude-haiku-5-5"))).toBeNull();
    expect(fasterLiveModel(profile({}, "claude-sonnet-5-6"))).toBeNull();
    expect(fasterLiveModel(profile({}, "deepseek-flash"))).toBeNull();
    expect(fasterLiveModel(undefined)).toBeNull();
  });
});
