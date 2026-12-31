/**
 * 能不能把画面的图片发给一个模型（纯函数，主进程与设置、读图界面共用）。
 *
 * 只有官方地址上、文档写明能读图的模型直接可用（2026-12-23 查证，见 plans/003-meeting-screens.md）。
 * 网关、本机模型和认不出的名字先用一张内置样图实测，通过后按配置指纹记下；换了地址或模型就要重测。
 */

const OFFICIAL_MODELS = [
  [/(?:^|\.)anthropic\.com$/, /^claude-/, null],
  [/^generativelanguage\.googleapis\.com$/, /^gemini-/, null],
  [/^api\.openai\.com$/, /^gpt-(?:4o|4\.1|[5-9]|latest)/, null],
  [/^api\.deepseek\.com$/, /^deepseek-flash$/, null],
  [/^api\.moonshot\.(?:cn|ai)$/, /^kimi-k[3-9]/, null],
  [/^(?:open\.bigmodel\.cn|api\.z\.ai)$/, /^glm-(?:5\.4|5\.3-flash)/, /^glm-5\.3$/],
  [/(?:^|\.)aliyuncs\.com$/, /^qwen(?:4-max|3\.7-plus)/, null]
];

/** 与视觉纪要相同的一组字段：换了服务、地址、协议或模型，测试结果就作废。 */
export function imageInputFingerprint(profile) {
  return JSON.stringify({
    transport: profile?.transport,
    baseUrl: String(profile?.baseUrl ?? "").trim().replace(/\/+$/, ""),
    model: String(profile?.model ?? "").trim(),
    apiFlavor: profile?.options?.apiFlavor ?? "openai",
    chatEndpoint: profile?.options?.chatEndpoint ?? ""
  });
}

/**
 * ready：可以发；untested：要先用样图测试；unsupported：文档写明只收文字。
 * @returns {"ready" | "untested" | "unsupported"}
 */
export function imageInputStatus(profile) {
  if (!profile || profile.kind !== "llm" || profile.transport === "local-summary") return "unsupported";
  if (profile.options?.imageInputVerifiedFingerprint === imageInputFingerprint(profile)) return "ready";
  let host = "";
  try { host = new URL(String(profile.baseUrl ?? "")).host.toLowerCase(); } catch { return "untested"; }
  const model = String(profile.model ?? "").trim().toLowerCase().split("/").pop();
  const official = OFFICIAL_MODELS.find(([hosts]) => hosts.test(host));
  if (!official || profile.options?.chatEndpoint) return "untested";
  if (official[1].test(model)) return "ready";
  return official[2]?.test(model) ? "unsupported" : "untested";
}
