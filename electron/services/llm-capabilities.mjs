/**
 * 总结模型的能力判断（纯函数）：按模型名决定一次请求能带哪些参数。
 *
 * 新一代模型与旧模型的请求参数不再兼容，用同一份请求体会直接失败或发挥不出水平：
 *   - 采样参数：Claude Opus 4.7 起、GPT-5 / o 系列起、Kimi K2 起不再接受自定义 temperature；
 *   - 思考深度：各家都改成按档位控制，但参数名和可选档位不同，默认档位也从「不思考」到「最深」都有；
 *   - 结构化输出：能按 JSON Schema 约束输出的模型，不会再漏字段或返回残缺 JSON。
 *
 * 这里只收录查证过官方文档的模型。认不出的名字（企业网关、Azure 部署名）按最保守的
 * OpenAI 兼容参数发送；判断错了也不要紧，providers.mjs 会按报错去掉对应参数重试。
 */

/** @typedef {"low" | "medium" | "high"} ReasoningEffort */

/** 去掉聚合平台的路由前缀：「Pro/zai-org/GLM-4.7」「~openai/gpt-latest」→「glm-4.7」「gpt-latest」。 */
const bareModelName = (profile) => String(profile?.model ?? "").trim().toLowerCase().split("/").pop();

/** 只有低、高两档（外加默认的最深档）的模型：中档按高档发送，避免落到又慢又贵的最深档。 */
const lowOrHigh = (effort) => (effort === "low" ? "low" : "high");
const sameEffort = (effort) => effort;

const LEGACY_MAX_OUTPUT = 8_192;

const DEFAULTS = {
  sampling: true,
  /** 把 low / medium / high 换成该模型认得的档位；null 表示不支持按档位控制。 */
  effort: null,
  schema: false,
  /** 省略 thinking 就不思考、需要显式打开自适应思考的 Claude 版本。 */
  adaptiveThinking: false,
  /** 原生协议必须填写的输出上限；思考内容也计入其中，所以会思考的模型要留足。 */
  maxOutput: LEGACY_MAX_OUTPUT,
  /** 能否在本应用使用的接口上流式调用工具。只对官方文档写明的模型打开，其余走本机检索。 */
  tools: false
};

function claudeCapabilities(name) {
  const match = name.match(/claude-(opus|sonnet|haiku|fable|mythos)-(\d)(?:[-.](\d{1,2})(?!\d))?/);
  if (!match) return DEFAULTS;
  const version = Number(match[2]) + Number(match[3] ?? 0) / 10;
  return {
    sampling: version < 4.65,
    effort: version >= 4.55 || (match[1] === "opus" && version >= 4.45) ? sameEffort : null,
    schema: version >= 4.45,
    adaptiveThinking: version >= 4.55 && version < 5,
    maxOutput: version >= 4.55 ? 64_000 : version >= 4.45 ? 32_000 : LEGACY_MAX_OUTPUT,
    tools: version >= 4
  };
}

function geminiCapabilities(name) {
  const match = name.match(/gemini-(\d)(?:\.(\d))?/);
  // 没有版本号的代号（gemini-helium、gemini-flash-latest）都是第三代以后的模型。
  const version = match ? Number(match[1]) + Number(match[2] ?? 0) / 10 : 3;
  return {
    ...DEFAULTS,
    sampling: version < 3,
    // Gemini 3 Pro 预览版只有低、高两档。
    effort: version < 3 ? null : /gemini-3-pro/.test(name) ? lowOrHigh : sameEffort,
    schema: version >= 2.5,
    maxOutput: version >= 2.5 ? 64_000 : LEGACY_MAX_OUTPUT,
    // 官方只在 gemini-3.6-flash 的页面写明支持；调用结果必须连同 thoughtSignature 原样带回，否则返回 400。
    tools: version >= 3.55
  };
}

/** OpenAI 兼容接口上的模型家族，自上而下取第一个匹配。 */
const COMPATIBLE_FAMILIES = [
  [/^gpt-(?:[5-9]|latest)|^o[134](?:-|$)/, { sampling: false, effort: sameEffort, schema: true }],
  [/^gpt-4(?:o|\.1)/, { schema: true }],
  [/^kimi-k[3-9]/, { sampling: false, effort: lowOrHigh, schema: true }],
  [/^kimi-k2/, { sampling: false }],
  [/^glm-(?:5\.[2-9]|[6-9])/, { effort: lowOrHigh }],
  [/^minimax-m/, { sampling: false }],
  // 官方档位是 low / high / xhigh，没有 medium。
  [/^qwen4-max/, { effort: lowOrHigh, schema: true }],
  [/^qwen3\.[78]-(?:plus|max|flash)/, { schema: true }]
];

/**
 * 官方文档写明支持 Chat Completions 工具调用的模型。没有列入的原因：
 *   - GPT-6.1 Terra / Sol、GPT-6 Astra：工具只能走 Responses API；GPT-6 Sol / Luna 要关掉思考才行；
 *   - MiniMax：接口文档列出了 tools，但没有说明流式返回的格式。
 */
const COMPATIBLE_TOOL_MODELS = /^(?:deepseek-flash|kimi-k3|glm-(?:5\.[3-9]|[6-9])|qwen-plus|qwen3|qwen4-max|doubao-seed-2-0-lite)/;

/** 模型档案对应的请求能力。 */
export function modelCapabilities(profile) {
  const name = bareModelName(profile);
  if (profile?.options?.apiFlavor === "gemini") return geminiCapabilities(name);
  if (profile?.options?.apiFlavor === "anthropic") return claudeCapabilities(name);
  if (profile?.transport === "ollama") return DEFAULTS;
  // 经 OpenAI 兼容网关访问 Claude / Gemini：思考与 Schema 参数能否透传取决于网关，只避开会报错的采样参数。
  if (name.includes("claude")) return { ...DEFAULTS, sampling: claudeCapabilities(name).sampling };
  if (name.includes("gemini")) return { ...DEFAULTS, sampling: geminiCapabilities(name).sampling };
  const family = COMPATIBLE_FAMILIES.find(([pattern]) => pattern.test(name));
  return { ...DEFAULTS, ...family?.[1], tools: COMPATIBLE_TOOL_MODELS.test(name) };
}
