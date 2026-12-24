import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRetirement } from "../shared/retired-models.mjs";
import { friendlyHttpError, requestStructuredJson, testModelProfile } from "../electron/services/providers.mjs";
import { profileIssue, replacementModel, visualFingerprint, withReplacementModel } from "../src/components/settings/profile-catalog";
import type { ModelProfile } from "../src/types";

const kimi = (model: string, patch: Partial<ModelProfile> = {}): ModelProfile => ({
  id: "kimi-1", name: "Moonshot Kimi", kind: "llm", transport: "openai-chat",
  baseUrl: "https://api.moonshot.cn/v1", model, secretId: "secret-1",
  enabled: true, isDefault: true, options: { timeoutMs: 90_000 }, ...patch
});

const notFound = () => new Response(
  JSON.stringify({ error: { message: "Not found the model or Permission denied", type: "resource_not_found_error" } }),
  { status: 404, headers: { "content-type": "application/json" } }
);

afterEach(() => { vi.restoreAllMocks(); });

describe("停用型号规则", () => {
  it("Kimi 官方地址上的 K2 型号给出替代型号，并区分已停用与计划停用", () => {
    for (const model of ["kimi-k2.6", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", " Kimi-K2.6 "]) {
      expect(modelRetirement(kimi(model))).toMatchObject({ replacement: "kimi-k3.1-pro", date: "2026 年 12 月底", retired: false });
    }
    for (const model of ["kimi-k2.5", "kimi-k2-0905-preview", "kimi-k2-thinking-turbo", "kimi-k2"]) {
      expect(modelRetirement(kimi(model))).toMatchObject({ replacement: "kimi-k3.1-pro", retired: true });
    }
    expect(modelRetirement(kimi("kimi-k2.6", { baseUrl: "https://api.moonshot.ai/v1" }))?.replacement).toBe("kimi-k3.1-pro");
  });

  it("在售型号、企业网关和其他托管平台上的同名模型不匹配", () => {
    for (const model of ["kimi-k3.1-pro", "kimi-k3", "kimi-k20", "moonshotai/kimi-k2.6", ""]) {
      expect(modelRetirement(kimi(model))).toBeNull();
    }
    for (const baseUrl of [
      "https://gateway.example.com/v1", "https://api.siliconflow.cn/v1", "https://openrouter.ai/api/v1",
      "https://api.moonshot.cn.example.com/v1", "https://example.com/api.moonshot.cn/v1", "not a url", ""
    ]) expect(modelRetirement(kimi("kimi-k2.6", { baseUrl }))).toBeNull();
    expect(modelRetirement(undefined)).toBeNull();
  });
});

describe("设置列表里的停用提示", () => {
  it("说明型号与时间并给出替代型号；还缺密钥时先提示密钥", () => {
    expect(profileIssue(kimi("kimi-k2.6"))).toBe("kimi-k2.6 计划 2026 年 12 月底停用，新型号单价更高");
    expect(profileIssue(kimi("kimi-k2.5"))).toBe("kimi-k2.5 已停用");
    expect(replacementModel(kimi("kimi-k2.6"))).toBe("kimi-k3.1-pro");

    const withoutKey = kimi("kimi-k2.6", { secretId: undefined });
    expect(profileIssue(withoutKey)).toBe("缺少 API Key");
    expect(replacementModel(withoutKey)).toBeNull();

    expect(profileIssue(kimi("kimi-k3.1-pro"))).toBeNull();
    expect(replacementModel(kimi("kimi-k3.1-pro"))).toBeNull();
  });

  it("更换只改型号，密钥、地址、默认档与其他设置不动", () => {
    const before = kimi("kimi-k2.6", { options: { timeoutMs: 90_000, chatEndpoint: "chat/completions" } });
    const after = withReplacementModel(before, "kimi-k3.1-pro");
    expect({ ...after, options: JSON.parse(JSON.stringify(after.options)) }).toEqual({ ...before, model: "kimi-k3.1-pro" });
    expect(withReplacementModel(kimi("kimi-k2.6", { name: "kimi-k2.6" }), "kimi-k3.1-pro").name).toBe("kimi-k3.1-pro");
  });

  it("更换后旧的视觉纪要验证失效，开关保留", () => {
    const before = kimi("kimi-k2.6");
    before.options = {
      visualSummaryEnabled: true, visualSummaryVerifiedAt: "2026-12-01T00:00:00.000Z",
      visualSummaryVerifiedFingerprint: visualFingerprint(before)
    };
    const after = withReplacementModel(before, "kimi-k3.1-pro");
    expect(after.options.visualSummaryEnabled).toBe(true);
    expect(after.options.visualSummaryVerifiedAt).toBeUndefined();
    expect(after.options.visualSummaryVerifiedFingerprint).toBeUndefined();
  });
});

describe("停用型号的请求错误", () => {
  const advice = /Kimi 已停用 kimi-k2\.6：请到「设置 → AI 总结」换成 kimi-k3\.1-pro（HTTP 404）/;

  it("404 说明型号已停用并指向设置，保留服务端原文", () => {
    const message = friendlyHttpError(404, JSON.stringify({ error: { message: "Not found the model" } }), "req-1", kimi("kimi-k2.6"));
    expect(message).toMatch(advice);
    expect(message).toMatch(/Not found the model · 请求标识 req-1/);
    expect(message).not.toMatch(/接口地址或模型名不存在/);
  });

  it("接口路径写错、其他状态码与其他平台沿用原来的提示", () => {
    const wrongPath = JSON.stringify({ code: 5, error: "url.not_found", message: "没找到对象", url: "/chat/completions" });
    expect(friendlyHttpError(404, wrongPath, null, kimi("kimi-k2.6"))).toMatch(/接口地址或模型名不存在/);
    expect(friendlyHttpError(401, "", null, kimi("kimi-k2.6"))).toMatch(/密钥无效或无权限/);
    expect(friendlyHttpError(404, "", null, kimi("kimi-k2.6", { baseUrl: "https://gateway.example.com/v1" }))).toMatch(/接口地址或模型名不存在/);
    expect(friendlyHttpError(404, "", null, kimi("kimi-k3.1-pro"))).toMatch(/接口地址或模型名不存在/);
  });

  it("生成纪要与测试连接都带上停用说明", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => notFound());
    await expect(requestStructuredJson(kimi("kimi-k2.6"), "k", { userPrompt: "x", label: "纪要生成失败" })).rejects.toThrow(advice);
    await expect(testModelProfile(kimi("kimi-k2.6"), "k")).rejects.toThrow(advice);
  });
});
