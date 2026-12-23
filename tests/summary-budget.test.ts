import { describe, expect, it } from "vitest";
import {
  MAX_SUMMARY_INPUT_CHARS,
  MIN_SUMMARY_INPUT_CHARS,
  summaryChapterChars,
  summaryContextTokens,
  summaryInputBudgetChars
} from "../shared/summary-budget.mjs";

describe("纪要输入预算", () => {
  it("显式填写的窗口优先，其次是 Ollama、模型名里的窗口、已知家族", () => {
    expect(summaryContextTokens({ model: "gpt-4o", options: { contextTokens: 16_000 } })).toBe(16_000);
    expect(summaryContextTokens({ model: "qwen-plus", transport: "ollama" })).toBe(8_192);
    expect(summaryContextTokens({ model: "moonshot-v1-8k" })).toBe(8_000);
    expect(summaryContextTokens({ model: "doubao-pro-128k" })).toBe(128_000);
    expect(summaryContextTokens({ model: "deepseek-chat" })).toBe(64_000);
    expect(summaryContextTokens({ model: "some-gateway-model" })).toBe(32_000);
    for (const model of ["deepseek-flash", "gpt-6.1-terra", "claude-sonnet-5-6", "kimi-k3.1-pro", "glm-5.3", "doubao-seed-2-0-lite-260215"]) {
      expect(summaryInputBudgetChars({ model })).toBe(MAX_SUMMARY_INPUT_CHARS);
    }
  });

  it("小窗口模型的预算不低于旧阈值，大窗口模型有上限", () => {
    expect(summaryInputBudgetChars({ model: "llama3", transport: "ollama" })).toBe(MIN_SUMMARY_INPUT_CHARS);
    expect(summaryInputBudgetChars({ model: "x", options: { contextTokens: 1_000_000 } })).toBe(MAX_SUMMARY_INPUT_CHARS);
    // 一小时会议约 1.5 万字：默认窗口就能整篇放下。
    expect(summaryInputBudgetChars({ model: "some-gateway-model" })).toBeGreaterThan(15_000);
  });

  it("章的大小随窗口放大，小窗口保持原来的 4,200 字", () => {
    expect(summaryChapterChars({ model: "llama3", transport: "ollama" }).targetChars).toBe(4_200);
    const roomy = summaryChapterChars({ model: "gpt-4o" });
    expect(roomy.targetChars).toBe(16_000);
    expect(roomy.maxChars).toBeGreaterThan(roomy.targetChars);
  });
});
