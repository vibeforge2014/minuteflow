/** 设置页的服务目录与配置档案辅助：预设服务商、本地引擎判定、档案命名与状态键。纯数据与纯函数，无 React 依赖。 */
import { modelRetirement } from "../../../shared/retired-models.mjs";
import { profileConfigurationKey } from "../../lib/profile-configuration";
import type { ModelProfile } from "../../types";

/** 四种本地 Whisper 运行时（whisper.cpp GGML/GGUF、Python .pt、CT2、MLX）统一呈现为一个「本地 Whisper」。 */
export const LOCAL_WHISPER_TRANSPORTS = ["whisper-cpp", "whisper-python", "faster-whisper", "mlx-whisper"] as const;

/** 已保存档案副标题里的运行时短标注：同名的 ggml-small 档案也能一眼分清是谁在跑。 */
export const LOCAL_WHISPER_RUNTIME_LABELS: Partial<Record<string, string>> = {
  "whisper-cpp": "whisper.cpp",
  "whisper-python": "Python",
  "faster-whisper": "CTranslate2",
  "mlx-whisper": "MLX"
};

/** 新增的本机 ASR 家族（SenseVoice / Parakeet / Qwen3-ASR）：各自是独立引擎与单例本机服务。 */
export const LOCAL_ASR_TRANSPORTS = ["sense-voice", "paraformer", "parakeet-tdt", "qwen3-asr"] as const;

export const isLocalAsrTransport = (transport: string | undefined) =>
  !!transport && (LOCAL_ASR_TRANSPORTS as readonly string[]).includes(transport);

/** Parakeet 目录 id → 展示变体（v2 英文 / v3 欧洲多语）。 */
export const parakeetVariantLabel = (model: string) => (model || "").includes("v3") ? "v3 欧洲语言" : "v2 英文";

/** 视觉纪要验证指纹（与主进程 visualSummaryProfileFingerprint 同构）：
 *  传输协议/地址/模型/兼容协议/聊天端点任一变化即视为未验证，保存或测试时需重新验证。 */
export const visualFingerprint = (profile: ModelProfile) => JSON.stringify({
  transport: profile.transport,
  baseUrl: (profile.baseUrl || "").trim().replace(/\/+$/, ""),
  model: (profile.model || "").trim(),
  apiFlavor: profile.options.apiFlavor ?? "openai",
  chatEndpoint: profile.options.chatEndpoint ?? ""
});

export const isLocalWhisperTransport = (transport: string | undefined) =>
  !!transport && (LOCAL_WHISPER_TRANSPORTS as readonly string[]).includes(transport);

/** 已保存档案的排序：默认档置顶，其余保持名称序。 */
export const defaultFirst = (left: ModelProfile, right: ModelProfile) =>
  Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault));

/** 本机转写家族：本地 Whisper 四种运行时、新 ASR 家族与 Apple 系统识别。 */
export const isLocalSttProfile = (profile: ModelProfile) =>
  isLocalWhisperTransport(profile.transport) || isLocalAsrTransport(profile.transport) || profile.transport === "apple-speech";

/** 本机总结家族：离线规则纪要与 Ollama。 */
export const isLocalLlmProfile = (profile: ModelProfile) =>
  profile.transport === "local-summary" || profile.transport === "ollama";

/** 本机服务：选完即生效，不出现保存底栏（说话人分离也归入本机）。 */
export const isLocalServiceProfile = (profile: ModelProfile) =>
  isLocalSttProfile(profile) || profile.transport === "sherpa-onnx" || profile.transport === "local-summary";

/** 档案的服务商标识：按端点/传输匹配预设，名称只作展示——改名不会掉回「自定义配置」。 */
export const providerKeyForProfile = (profile: ModelProfile): string => {
  if (isLocalWhisperTransport(profile.transport)) return "whisper";
  if (profile.transport === "apple-speech") return "appleSpeech";
  if (profile.transport === "sense-voice") return "senseVoice";
  if (profile.transport === "paraformer") return "funasr";
  if (profile.transport === "parakeet-tdt") return "parakeetTdt";
  if (profile.transport === "qwen3-asr") return "qwen3Asr";
  if (profile.transport === "sherpa-onnx") return "sherpa";
  if (profile.transport === "local-summary") return "localSummary";
  if (profile.transport === "ollama") return "ollama";
  let host = "";
  try {
    host = new URL(profile.baseUrl.trim()).host.toLowerCase();
  } catch {
    // 手填地址尚未成型：保持自定义配置。
  }
  // 草稿没有 id：先按预设名称认回来（Azure 这类占位端点无法从 host 反推）。
  if (!profile.id) {
    const named = Object.entries(providerPresets).find(([, preset]) =>
      preset.name === profile.name && preset.transport === profile.transport && preset.kind === profile.kind
    );
    if (named) return named[0];
  }
  const key = host ? presetHostIndexByKind.get(profile.kind)?.get(host) : undefined;
  return key ?? "";
};

/** 型号停用只在服务其余配置齐全时提示：还缺密钥时先补密钥，一行只说一件事。 */
const pendingRetirement = (profile: ModelProfile) =>
  profile.kind === "llm" && profile.model && profile.secretId ? modelRetirement(profile) : null;

/** 列表行里「换成新型号」的目标型号。 */
export const replacementModel = (profile: ModelProfile): string | null => pendingRetirement(profile)?.replacement ?? null;

/** 目录副标题里的问题提示：只报需要用户动手的状态，不用正向徽标占位。 */
export const profileIssue = (profile: ModelProfile): string | null => {
  if (profile.kind === "diarization") {
    return profile.options.segmentationModelPath && profile.options.embeddingModelPath ? null : "缺少声纹模型";
  }
  if (profile.transport === "apple-speech" || profile.transport === "local-summary" || profile.transport === "ollama") return null;
  if (isLocalWhisperTransport(profile.transport) || isLocalAsrTransport(profile.transport)) return profile.options.modelPath ? null : "缺少本地模型";
  if (!profile.model) return "缺少模型名称";
  if (!profile.secretId) return "缺少 API Key";
  const retirement = pendingRetirement(profile);
  if (!retirement) return null;
  return retirement.retired
    ? `${retirement.model} 已停用`
    : `${retirement.model} 计划 ${retirement.date}停用，新型号单价更高`;
};

/** 只换型号，密钥和其他设置不动。名称若就是旧型号名则一起更新；旧的视觉纪要验证随型号失效。 */
export const withReplacementModel = (profile: ModelProfile, model: string): ModelProfile => ({
  ...profile,
  model,
  name: profile.name.trim() === profile.model.trim() ? model : profile.name,
  options: invalidateVisualVerification(profile.options)
});

/** 标题旁的本机/在线标签：把「音频是否离开设备」放在第一眼。 */
export const describeTransport = (profile: ModelProfile): { text: string; online: boolean } => {
  if (profile.transport === "apple-speech") {
    return profile.options.allowServer === true
      ? { text: "在线 · 音频发送至 Apple", online: true }
      : { text: "本机 · 音频不出设备", online: false };
  }
  if (profile.transport === "sherpa-onnx") return { text: "本机 · 数据不出设备", online: false };
  if (profile.transport === "local-summary") return { text: "本机 · 完全离线", online: false };
  if (isLocalWhisperTransport(profile.transport) || isLocalAsrTransport(profile.transport)) return { text: "本机 · 音频不出设备", online: false };
  if (profile.transport === "ollama") return { text: "本机 · Ollama 服务", online: false };
  return profile.kind === "stt"
    ? { text: "在线 · 音频发送至服务商", online: true }
    : { text: "在线 · 文本发送至服务商", online: true };
};

/** 本地 Whisper 的展示名：去掉 ggml 前缀与扩展名（ggml-small → Small）。 */
export const whisperModelLabel = (model: string) => {
  const raw = (model || "")
    .replace(/^ggml[-_]/i, "")
    .replace(/\.(?:pt|bin|gguf)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return raw ? raw.replace(/\b[a-z]/g, (character) => character.toUpperCase()) : "";
};

/** 本机档案的自动名称：不再要求用户为配置起名，同名副本自然消失。 */
export const localProfileName = (profile: ModelProfile): string => {
  if (profile.transport === "apple-speech") return "Apple 语音识别";
  if (profile.transport === "sherpa-onnx") return "本地声纹识别";
  if (profile.transport === "local-summary") return "本机基础纪要";
  if (profile.transport === "sense-voice") return "SenseVoice 本地";
  if (profile.transport === "paraformer") return "FunASR · Paraformer";
  if (profile.transport === "parakeet-tdt") return `Parakeet 本地 · ${parakeetVariantLabel(profile.model)}`;
  if (profile.transport === "qwen3-asr") return "Qwen3-ASR 本地";
  if (isLocalWhisperTransport(profile.transport)) {
    const label = whisperModelLabel(profile.model);
    return label ? `本地 Whisper · ${label}` : "本地 Whisper";
  }
  return profile.name;
};

/** 新建档案的空白模板（自定义服务从这里开始）。 */
export const emptyProfile: ModelProfile = {
  name: "OpenAI 兼容模型",
  kind: "llm",
  transport: "openai-chat",
  baseUrl: "",
  model: "",
  options: { timeoutMs: 60_000 },
  enabled: true
};

/**
 * 服务商预设表：预填官方端点、接口格式（apiFlavor）与推荐模型，用户通常只需输入密钥。
 * Anthropic/Gemini 走原生协议；MiniMax 等特殊端点通过 chatEndpoint 适配；New API 是 OpenAI 兼容网关预设。
 */
export const providerPresets: Record<string, Partial<ModelProfile>> = {
  openai: {
    name: "OpenAI",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6.1-terra"
  },
  anthropic: {
    name: "Anthropic Claude",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-5-6",
    options: { timeoutMs: 60_000, apiFlavor: "anthropic" }
  },
  gemini: {
    name: "Google Gemini",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-3.6-flash",
    options: { timeoutMs: 60_000, apiFlavor: "gemini" }
  },
  azure: {
    name: "Azure OpenAI",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://YOUR-RESOURCE.openai.azure.com/openai/v1",
    model: ""
  },
  deepseek: {
    name: "DeepSeek",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash"
  },
  dashscope: {
    name: "通义千问",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus"
  },
  doubao: {
    name: "火山方舟 · 豆包",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seed-2-0-lite-260215"
  },
  zhipu: {
    name: "智谱 GLM",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3"
  },
  kimi: {
    name: "Moonshot Kimi",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k3.1-pro"
  },
  minimax: {
    name: "MiniMax",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.minimaxi.com/v1",
    model: "minimax-m3",
    options: { timeoutMs: 60_000, chatEndpoint: "text/chatcompletion_v2" }
  },
  siliconflow: {
    name: "SiliconFlow",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Pro/zai-org/GLM-4.7"
  },
  openrouter: {
    name: "OpenRouter",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "~openai/gpt-latest"
  },
  ollama: {
    name: "Ollama",
    kind: "llm",
    transport: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen3"
  },
  localSummary: {
    name: "本机基础纪要",
    kind: "llm",
    transport: "local-summary",
    baseUrl: "",
    model: ""
  },
  newApiLlm: {
    name: "New API 大模型",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://YOUR-NEW-API.example/v1",
    model: "gpt-4.1-mini",
    options: { timeoutMs: 60_000, apiFlavor: "openai" }
  },
  whisper: {
    name: "本地 Whisper",
    kind: "stt",
    transport: "whisper-cpp",
    baseUrl: "",
    model: "multilingual-small"
  },
  appleSpeech: {
    name: "Apple 语音识别",
    kind: "stt",
    transport: "apple-speech",
    baseUrl: "",
    model: ""
  },
  senseVoice: {
    name: "SenseVoice",
    kind: "stt",
    transport: "sense-voice",
    baseUrl: "",
    model: "sense-voice-2024-07-17-int8"
  },
  funasr: {
    name: "FunASR",
    kind: "stt",
    transport: "paraformer",
    baseUrl: "",
    model: "paraformer-zh-2023-09-14-int8"
  },
  parakeetTdt: {
    name: "Parakeet",
    kind: "stt",
    transport: "parakeet-tdt",
    baseUrl: "",
    model: "parakeet-tdt-v2-en-int8"
  },
  qwen3Asr: {
    name: "Qwen3-ASR（实验性）",
    kind: "stt",
    transport: "qwen3-asr",
    baseUrl: "",
    model: "qwen3-asr-0.6b"
  },
  openaiWhisper: {
    name: "OpenAI Whisper",
    kind: "stt",
    transport: "openai-audio",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1"
  },
  newApiWhisper: {
    name: "New API 语音转录",
    kind: "stt",
    transport: "openai-audio",
    baseUrl: "https://YOUR-NEW-API.example/v1",
    model: "whisper-1",
    options: {
      // DSM 反向代理等待上游 300 秒；客户端多留 30 秒用于传输与错误响应收尾。
      timeoutMs: 330_000,
      apiFlavor: "openai",
      responseFormat: "json"
    }
  },
  pythonWhisper: {
    name: "本地 Whisper",
    kind: "stt",
    transport: "whisper-python",
    baseUrl: "",
    model: "",
    options: { timeoutMs: 120_000 }
  },
  sherpa: {
    name: "本地声纹识别",
    kind: "diarization",
    transport: "sherpa-onnx",
    baseUrl: "",
    model: "Pyannote + 3D-Speaker"
  }
};

/** LLM 目录的分组展示顺序：国内厂商 → 国际厂商 → 兼容服务。 */
export const llmProviderGroups = [
  {
    label: "国内厂商",
    providers: [
      { key: "deepseek", name: "DeepSeek", icon: "DS", description: "推理与通用总结" },
      { key: "dashscope", name: "通义千问", icon: "QW", description: "阿里云百炼" },
      { key: "doubao", name: "豆包", icon: "DB", description: "火山方舟" },
      { key: "zhipu", name: "智谱 GLM", icon: "GL", description: "智谱开放平台" },
      { key: "kimi", name: "Kimi", icon: "KM", description: "Moonshot 开放平台" },
      { key: "minimax", name: "MiniMax", icon: "MM", description: "MiniMax 开放平台" },
      { key: "siliconflow", name: "SiliconFlow", icon: "SF", description: "多模型聚合平台" }
    ]
  },
  {
    label: "国际厂商",
    providers: [
      { key: "openai", name: "OpenAI", icon: "AI", description: "GPT 系列模型" },
      { key: "anthropic", name: "Claude", icon: "CL", description: "Anthropic 原生接口" },
      { key: "gemini", name: "Gemini", icon: "GM", description: "Google AI 原生接口" },
      { key: "azure", name: "Azure OpenAI", icon: "AZ", description: "企业 Azure 部署" },
      { key: "openrouter", name: "OpenRouter", icon: "OR", description: "全球模型聚合平台" }
    ]
  },
  {
    label: "兼容服务",
    providers: [
      { key: "newApiLlm", name: "New API", icon: "NA", description: "自建或聚合模型服务" }
    ]
  }
] as const;

/** 预设的一句话说明（目录聚合进表单后，厂商信息集中展示在下拉下方）。 */
export const presetDescribe: Record<string, { text: string; protocol?: string }> = {
  localSummary: { text: "完全离线的规则纪要，不发起任何网络请求", protocol: "本机" },
  ollama: { text: "数据留在本机 · 需要已安装 Ollama 服务", protocol: "本机" },
  whisper: { text: "自动适配 GGML/GGUF、.pt、CT2 与 MLX", protocol: "本机" },
  openaiWhisper: { text: "OpenAI 官方音频接口，无需下载本地模型", protocol: "OpenAI 兼容" },
  newApiWhisper: { text: "自建或中转的 OpenAI 音频兼容接口（New API 等）", protocol: "OpenAI 兼容" },
  sherpa: { text: "多人会议区分发言人 · 数据不出本机", protocol: "内置引擎" },
  azure: { text: "企业 Azure 部署 · 密钥走 api-key 头", protocol: "OpenAI 兼容" },
  newApiLlm: { text: "自建或聚合的大模型服务（New API / one-api 等）", protocol: "OpenAI 兼容" }
};

/** 取预设的说明行：厂商预设沿用 llmProviderGroups 的描述，协议按 apiFlavor 推导。 */
export const describePreset = (key: string): { text: string; protocol: string } | null => {
  if (!key) return null;
  const preset = providerPresets[key as keyof typeof providerPresets];
  if (!preset) return null;
  if (presetDescribe[key]) return presetDescribe[key] as { text: string; protocol: string };
  const groupProvider = llmProviderGroups
    .flatMap((group) => group.providers as readonly { key: string; description: string }[])
    .find((provider) => provider.key === key);
  const flavor = preset.options?.apiFlavor;
  return {
    text: groupProvider?.description ?? "",
    protocol: flavor === "anthropic" ? "Anthropic 原生" : flavor === "gemini" ? "Gemini 原生" : "OpenAI 兼容"
  };
};

/** 端点域名 → 预设键索引（按任务类型分桶）：粘贴 Base URL 时识别厂商并建议套用预设。
 *  同一域名（如 api.openai.com）会同时命中总结与转录预设，必须按 kind 取，否则会在
 *  AI 总结页把 OpenAI 总结档案识别成「Whisper 端点」并套用成转录档案。 */
export const presetHostIndexByKind = new Map<string, Map<string, string>>();

for (const [key, preset] of Object.entries(providerPresets)) {
  if (!preset.baseUrl || !preset.kind) continue;
  let host: string;
  try {
    host = new URL(preset.baseUrl).host.toLowerCase();
  } catch {
    continue;
  }
  const bucket = presetHostIndexByKind.get(preset.kind) ?? new Map<string, string>();
  bucket.set(host, key);
  presetHostIndexByKind.set(preset.kind, bucket);
}

/** 旧版曾把 New API 误当成协议；编辑/保存时自动迁移为 OpenAI 兼容格式。 */
export const normalizeLegacyProviderProfile = (profile: ModelProfile): ModelProfile => profile.options?.apiFlavor === "new-api"
  ? { ...profile, options: { ...profile.options, apiFlavor: "openai" } }
  : profile;

/** 端点、协议或模型变化后旧的视觉 schema 验证不再可信。 */
export const invalidateVisualVerification = (options: ModelProfile["options"]): ModelProfile["options"] => ({
  ...options,
  visualSummaryVerifiedAt: undefined,
  visualSummaryVerifiedFingerprint: undefined
});

/** 设置页标签：五个标签页（软件更新仅桌面端展示）。 */
export type SettingsTab = "llm" | "transcription" | "general" | "space" | "storage" | "updates";

/** 打开设置时的定位意图：直接把编辑器切到对应表单，而不是让用户自己在目录里找。 */
export const settingsFocusPresets = {
  "local-whisper": "whisper",
  "online-transcription": "openaiWhisper",
  "apple-speech": "appleSpeech",
  diarization: "sherpa",
  "online-summary": "openai",
  "ollama-summary": "ollama"
} as const;

export type SettingsFocus = keyof typeof settingsFocusPresets;

export type StatusTone = "info" | "success" | "error";

export type ModelSettingsView = "overview" | "add" | "edit" | "downloads";

/** 反馈归属：字段一改或切页，旧结果自动失效，不会停在已改过的配置旁边。 */
export const profileStatusKey = (tab: SettingsTab, profile: ModelProfile | null) =>
  [tab, profileConfigurationKey(profile)].join("|");
