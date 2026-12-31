/**
 * 渲染层全局类型定义：会议、转录段落、AI 纪要、模型配置、偏好、导入任务等领域实体，
 * 以及渲染进程与 Electron 主进程之间的 MeetingAPI 通道契约（由 preload 注入 window.meetingAPI）。
 *
 * 所属层：类型层（跨 store / hooks / services / api 共享的数据契约）。
 * 主要导出：Meeting、TranscriptSegment、MeetingSummary、ModelProfile、MeetingPreferences、MeetingAPI 等。
 */

import type { TranscriptionComputeMode } from "../shared/transcription-options.mjs";
import type { ChangelogRelease } from "../shared/changelog.mjs";
import type { ChatSourceIndex } from "../shared/meeting-chat.mjs";
import type { OpenItem } from "../shared/carried-over.mjs";
import type { DecisionEvidence, SummaryMetric } from "../shared/minutes-structure.mjs";

export type { DecisionEvidence, SummaryMetric, SummaryMetricKind } from "../shared/minutes-structure.mjs";

/** 会议生命周期状态：草稿 / 录音中 / 已暂停 / 已完成 / 被中断（如系统睡眠导致）。 */
export type MeetingStatus = "draft" | "recording" | "paused" | "complete" | "interrupted";
/** 会议形式：online（线上会议，录制麦克风+系统音频）或 offline（线下，仅麦克风）。 */
export type MeetingMode = "online" | "offline";
/** 转录段落状态：provisional（临时中间结果，可能被 final 覆盖）/ final（定稿）/ failed。 */
export type TranscriptStatus = "provisional" | "final" | "failed";
/** 音频轨道来源：麦克风 / 系统（远端）音频 / 两路混音后的文件。 */
export type AudioTrackKind = "microphone" | "system" | "mixed";

/**
 * 转录段落：一段带时间戳和说话人信息的文字。
 * startMs/endMs 相对会议录音起点，用于播放器同步高亮与排序；track 标明来自哪条音频轨。
 */
export interface TranscriptSegment {
  id: string;
  /** 段落起始时间（毫秒，相对录音起点）。 */
  startMs: number;
  /** 段落结束时间（毫秒）。 */
  endMs: number;
  /** 说话人标识（可被说话人合并操作重映射）。 */
  speakerId: string;
  /** 说话人显示名。 */
  speakerName: string;
  /** 转录文本。 */
  text: string;
  /** 语义纠错或局部重识别前保留的原始 ASR 文本，用于对照或一键恢复。 */
  rawText?: string;
  /** 该段落是否已由 LLM 语义校对修正过。 */
  corrected?: boolean;
  status: TranscriptStatus;
  track: AudioTrackKind;
  /** 转写引擎返回的置信度（可选）。 */
  confidence?: number;
  /** 用户手动改过文字：会后精修不会覆盖这一段。 */
  edited?: boolean;
  /** 用户亲自选过这一段是谁说的：后台重新分人不会覆盖。 */
  speakerPicked?: boolean;
}

/** 录音时谁在说话：每约 2 秒来一次，只含这一次新判断出来的部分。 */
export interface SpeakerActivity {
  meetingId: string;
  /** 不再判断：跟不上、没装模型或已结束，回到逐块标注。 */
  ended?: boolean;
  track?: "microphone" | "system";
  /** 已经判断到会议时间轴上的哪一刻。 */
  throughMs?: number;
  /** 会上有谁，按开口先后。 */
  people?: { id: string; name: string }[];
  turns?: { id: string; startMs: number; endMs: number }[];
}

/** 会后精修状态推送。done 时附带精修开始时的快照与各音轨精修段落（主进程已保存过一次）。 */
export interface RefineStatePayload {
  meetingId: string;
  status: "queued" | "running" | "done" | "skipped" | "failed" | "cancelled";
  progress: number;
  snapshot?: TranscriptSegment[];
  refinedByTrack?: Partial<Record<Exclude<AudioTrackKind, "mixed">, TranscriptSegment[]>>;
  /** 各音轨实际被重转的时间区间：分多次录的会议只替换这些区间里的段落。 */
  refinedWindows?: Partial<Record<Exclude<AudioTrackKind, "mixed">, { startMs: number; endMs: number }[]>>;
}

/** 一个音频传输块内的原子识别片段；传输块本身不再等同于可见段落。 */
export interface TranscriptionChunkResult {
  segments: TranscriptSegment[];
  /** 只有通过原始 PCM 静音检测的块才标记为 silent。 */
  outcome?: "recognized" | "silent" | "unrecognized";
  language?: string;
}

export interface TranscriptionTimeRange {
  startMs: number;
  endMs: number;
}

/**
 * 行动项（会议待办）：从纪要中提炼的任务，含负责人、截止日期与完成状态。
 */
export interface ActionItem {
  id: string;
  title: string;
  /** 负责人姓名。 */
  owner: string;
  /** 他自己答应下来的：是哪位发言人。改名后负责人跟着变；用户手填负责人后去掉。 */
  ownerSpeakerId?: string;
  /** 截止日期。 */
  dueDate: string;
  status: "todo" | "in_progress" | "done";
  done: boolean;
  /** 支撑该行动项的转录段落 id 列表（证据溯源，可选）。 */
  evidenceSegmentIds?: string[];
}

/** 视觉纪要章节的布局类型与强调色；渲染层只接受这些有限值，模型不能注入任意样式。 */
export type VisualSummaryLayout = "table" | "cards" | "callout";
export type VisualSummaryTone = "coral" | "amber" | "violet" | "green";

export interface VisualSummaryTable {
  /** 2–4 列的表头。 */
  columns: string[];
  /** 最多 5 行；每行列数必须与 columns 一致。 */
  rows: string[][];
}

export interface VisualSummaryCard {
  title: string;
  status?: string;
  /** 最多 4 条要点。 */
  bullets: string[];
  takeaway?: string;
}

export interface VisualSummarySection {
  id: string;
  /** 01–05 的显示序号，由模型返回、校验层重排。 */
  number: number;
  title: string;
  tone: VisualSummaryTone;
  layout: VisualSummaryLayout;
  table?: VisualSummaryTable;
  cards?: VisualSummaryCard[];
  callout?: string;
}

/**
 * 应用原生渲染的视觉纪要。模型只返回受限 JSON；不接受 HTML、Markdown、图片 URL 或任意 CSS。
 */
export interface VisualSummary {
  schemaVersion: 1;
  title: string;
  subtitle: string;
  sections: VisualSummarySection[];
  generatedAt: string;
  /** 普通结构化纪要的 updatedAt；两者不一致时视觉版视为过期。 */
  sourceSummaryUpdatedAt: string;
  stale?: boolean;
  providerProfileId?: string;
}

/** 处理质量模式：fast（单次快速）/ standard（自动纠错 + 长会分章提取与综合）/ high（增加独立事实核验与定点修订）。 */
export type ProcessingQualityMode = "fast" | "standard" | "high";

export interface SummaryVerificationInfo {
  verified: boolean;
  /** 模型只核对了转写摘录。 */
  partial?: boolean;
  checkedAt: string;
  issuesFound: number;
  issuesFixed: number;
  unverifiedNotes?: string[];
}

export interface SummaryPipelineStats {
  stages: string[];
  llmCalls: number;
  durationMs: number;
}

/**
 * AI 会议纪要：结构化的会议产出，分为主题、要点、决定、行动项、待澄清问题、风险与下一步。
 * stale 表示转写有更新而纪要尚未重新生成；manualLocks 记录用户手动锁定、AI 不得覆盖的字段键。
 */
export type CarriedOverStatus = "done" | "in_progress" | "not_mentioned";

/** 「上次遗留」的一条：上一场未完成的行动项或未决问题。 */
export interface CarriedOverItem {
  /** 行动项沿用上一场里的 id，「标为完成」据此写回。 */
  id: string;
  kind: "action" | "question";
  text: string;
  owner?: string;
  dueDate?: string;
  status: CarriedOverStatus;
  /** 本场的原文证据；「这次没提到」没有。 */
  evidenceSegmentId?: string;
  /** 用户点过「标为完成」。 */
  resolved?: boolean;
}

export interface CarriedOverSource {
  id: string;
  title: string;
  scheduledAt: string;
}

export type SummaryChange = "generate" | "rolling" | "section" | "key-points" | "edit" | "restore";

export type PageKind = "chart" | "diagram" | "whiteboard" | "table" | "slide" | "photo";

/** 读图所得：先存成文字再用。unverified 表示数字或文字在同一页本机认出的字里对不上。 */
export interface PageReading {
  kind: PageKind;
  title: string;
  facts: Array<{ text: string; unverified?: boolean }>;
  table?: { columns: string[]; rows: string[][]; unverified?: boolean };
  model?: string;
  readAt?: string;
}

/** 会上展示的一页画面：自动收录的投屏、手动截图，或拍下来的白板照片。 */
export interface MeetingPage {
  id: string;
  meetingId: string;
  source: "screen" | "shot" | "photo";
  /** 首次出现的时刻（录音时间轴，毫秒）。 */
  startMs: number;
  /** 每次展示的起止；翻走又翻回来会有多段。 */
  spans: Array<{ startMs: number; endMs: number }>;
  width: number;
  height: number;
  /** 本机认出的文字，及每行在图上的位置（归一化，左上角为原点）。 */
  text: string;
  boxes: Array<{ text: string; x: number; y: number; w: number; h: number }>;
  reading?: PageReading;
  /** 图片地址，内容更新后随之变化。 */
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaptureWindow {
  id: string;
  name: string;
  /** 缩略图与应用图标，data URL。 */
  thumbnail: string;
  icon?: string;
}

export interface CaptureSources {
  /** denied：没有录屏权限；unsupported：这台设备不能收录窗口。 */
  status: "ready" | "denied" | "unsupported";
  /** 能否在本机认字；不能时只提供「截一张」。 */
  textRecognition: boolean;
  windows: CaptureWindow[];
}

export interface AddPageInput {
  meetingId: string;
  source: MeetingPage["source"];
  image: ArrayBuffer;
  /** 这一页出现的时刻与看到它的时刻（录音时间轴，毫秒）。 */
  startMs: number;
  seenMs: number;
}

export interface AddPageResult {
  /** new 新的一页；continued 同一页换了新图；back 翻回旧页；same 没有变化；empty 没有可收录的内容；limit 到了页数上限。 */
  outcome: "new" | "continued" | "back" | "same" | "empty" | "limit";
  page?: MeetingPage;
}

/** 搜索命中了画面里的字。 */
export interface PageSearchHit { meetingId: string; pageId: string; startMs: number; text: string }

/** 被换下来的一份纪要。 */
export interface SummaryRevision {
  id: string;
  /** 是哪个动作换掉了它。 */
  reason: SummaryChange;
  createdAt: string;
  summary: MeetingSummary;
}

export type SummaryEditField =
  | "overview" | "keyPoints" | "decisions" | "actionItems" | "openQuestions" | "risks" | "nextSteps"
  | "sections" | "points";

export interface SummaryEditText {
  text: string;
  headline?: string;
  owner?: string;
  dueDate?: string;
  /** 行动项的 id。 */
  id?: string;
}

/** 新写的内容从哪里来。none 是找不到出处，minutes 是只换了说法。 */
export interface SummaryEditSource {
  kind: "transcript" | "page" | "manual" | "minutes" | "none";
  id?: string;
  label?: string;
  ms?: number;
}

/** 一条待接受的修改。 */
export interface SummaryEdit {
  id: string;
  action: "rewrite" | "delete" | "merge" | "add";
  field: SummaryEditField;
  /** 议题要点所在的议题标题。 */
  section?: string;
  before: SummaryEditText[];
  after?: SummaryEditText;
  source: SummaryEditSource;
  /** 找不到出处的数字、人名或日期；非空时不随「全部接受」进纪要。 */
  unverified: string[];
  locked?: boolean;
}

export interface SummaryEditResult {
  edits: SummaryEdit[];
  /** 做不到时模型给的一句原因。 */
  note: string;
  /** 因为锁定且没被点名而没有动的条数。 */
  keptLocked: number;
  partial: boolean;
}

/** 一条议程谈到了哪一步：没谈到 / 谈过 / 有结论。 */
export type AgendaStatus = "pending" | "discussed" | "settled";

/** 议程进展，按文字对应 meeting.goals 里的那一条。 */
export interface AgendaEntry {
  text: string;
  status: AgendaStatus;
  evidenceSegmentId?: string;
  /** 依据那句话的时间；会后精修换掉段落后仍能跳回原处。 */
  atMs?: number;
  /** 用户亲手定的，不再自动改。 */
  manual?: boolean;
}

export type OpenItemKind = "agenda" | "action" | "question";

/** 「还差几项」里用户处理掉的一条；answered 表示当场给了答案。 */
export interface OpenItemDismissal {
  kind: OpenItemKind;
  text: string;
  answered?: boolean;
}

export interface MeetingSummary {
  /** 正文出现一次 section 就依次取下一节；缺失时保留历史排版。 */
  readingOrder?: string[];
  overview?: string;
  discussionSections?: {
    title: string;
    format?: "prose" | "list";
    points: { heading?: string; text: string; evidenceSegmentId?: string }[];
    table?: { columns: string[]; rows: string[][] };
  }[];
  /** 讨论主题列表。 */
  topics: string[];
  /** 关键要点列表。 */
  keyPoints: string[];
  /** 关键要点的证据时间（毫秒），与 keyPoints 逐位对齐；null/缺省表示该行无回链。 */
  keyPointTimes?: (number | null)[];
  /** 关键要点的浓缩标题（6–14 字），与 keyPoints 逐位对齐；null/缺省表示单行结论。 */
  keyPointHeadlines?: (string | null)[];
  /** 已达成的决定列表。 */
  decisions: string[];
  /** 行动项列表。 */
  actionItems: ActionItem[];
  /** 待澄清的开放问题。 */
  openQuestions: string[];
  /** 风险提示。 */
  risks: string[];
  /** 下一步计划。 */
  nextSteps: string[];
  /** 会中提到的关键数字（会后终稿可选）；数值由规则从原文解析，渲染为图表或表格。 */
  metrics?: SummaryMetric[];
  /** 决策的证据段落（按决策文本寻址，改写或删除决策不会错位）。 */
  decisionEvidence?: DecisionEvidence[];
  /** 未决问题的证据段落，同样按文本寻址。 */
  questionEvidence?: DecisionEvidence[];
  /** 议程进展（只在录音中随滚动纪要更新）。 */
  agenda?: AgendaEntry[];
  /** 「还差几项」里标为不需要或已当场回答的条目，按文字相似度认，不随滚动更新重新冒出来。 */
  dismissed?: OpenItemDismissal[];
  /** 结论等条目出自哪一页画面（按条目文本寻址，pageId 带 page: 前缀）。 */
  pageEvidence?: { text: string; pageId: string }[];
  /** 同主题上一场会议留下的事项在本场的下文（会后终稿）；没有上一场时为空。 */
  carriedOver?: CarriedOverItem[];
  carriedOverFrom?: CarriedOverSource;
  /** 纪要最近一次生成/更新的时间。 */
  updatedAt?: string;
  /** 最近一次整体改写是什么动作，用来说明被换下来的那个版本。 */
  changedBy?: SummaryChange;
  /** 当前纪要由在线模型或本机基础归纳生成。 */
  generationMode?: "online" | "local";
  /** 本次纪要已覆盖到的转录时间点。 */
  sourceThroughMs?: number;
  /** 转写已更新但纪要未刷新时为 true，UI 据此提示重新总结。 */
  stale?: boolean;
  /** 手动锁定字段键集合（如 "keyPoints:0"、"action:<id>"），AI 重算时保留这些内容。 */
  manualLocks?: string[];
  /** 已验证在线模型生成、由应用原生排版的视觉纪要。 */
  visualSummary?: VisualSummary;
  /** 自动识别出的会议类型（如「技术研讨会」「项目进度会」「经营分析会」）。 */
  detectedMeetingType?: string;
  /** 生成该纪要时使用的处理质量模式。 */
  qualityMode?: ProcessingQualityMode;
  /** 高精度模式下的事实核验结果。 */
  verification?: SummaryVerificationInfo;
  /** 多阶段流水线耗时与调用统计。 */
  pipelineStats?: SummaryPipelineStats;
}

/** 一次问答读了多少段转写；模型装不下整场会议时 partial 为 true。 */
export interface ChatReading {
  included: number;
  total: number;
  partial: boolean;
}

/** 跨会议问答的范围：默认是当前主题，整个会议库要用户主动选。 */
export type LibraryChatScope = { kind: "topic"; topicId: string } | { kind: "all" };

/** 跨会议问答读过的会议。 */
export interface LibraryChatMeeting {
  id: string;
  title: string;
  scheduledAt: string;
}

/** 问答的流式增量。activity / meetings / sources / reset 只在跨会议问答中出现。 */
export interface ChatDelta {
  content?: string;
  reasoning?: string;
  /** 正在做什么，来自真实的工具调用。 */
  activity?: string;
  meetings?: LibraryChatMeeting[];
  sources?: ChatSourceIndex;
  /** 前面写的是查资料前的过场话，清掉重新开始。 */
  reset?: boolean;
}

/** 侧栏会议主题色标。 */
export type TopicColor = "coral" | "amber" | "sage" | "sky" | "violet" | "slate";

/** 左侧会议主题（扁平一层，用于按专项/客户/系列组织会议，支持拖拽归类）。 */
export interface MeetingTopic {
  id: string;
  name: string;
  color: TopicColor;
  createdAt: string;
  updatedAt: string;
}

/** 词汇记忆里的一条词：同主题的后续会议会按它统一写法。 */
export interface VocabularyEntry {
  id: string;
  /** 所属主题；null 表示未归类的会议共用。 */
  topicId: string | null;
  /** 标准写法。 */
  term: string;
  /** 听错时的写法；空表示只记这个词本身（如发言人姓名）。 */
  wrong: string;
  count: number;
  updatedAt: string;
}

/** 一次修改交给词汇记忆的原始材料；值不值得记由主进程按统一规则判断。 */
export type VocabularyLearnPayload =
  | { meetingId: string; source: "edit"; before: string; after: string }
  | { meetingId: string; source: "replace" | "replace-all"; wrong: string; right: string }
  | { meetingId: string; source: "speaker"; right: string };

/**
 * 会议：核心数据实体，包含元信息、笔记、纪要与完整转写。
 * status/mode 驱动录音行为；deletedAt 非空表示已进入“最近删除”（软删除，可恢复）。
 */
export interface Meeting {
  id: string;
  title: string;
  /** 计划/实际开会时间（ISO 字符串）。 */
  scheduledAt: string;
  /** 录音时长（秒），录音过程中随暂停/停止更新。 */
  durationSeconds: number;
  status: MeetingStatus;
  mode: MeetingMode;
  /** 是否收藏（星标）。 */
  favorite: boolean;
  /** 所属侧栏主题 id；空表示未归类（仅在全部会议中展示）。 */
  topicId?: string | null;
  /** 参会人列表。 */
  participants: string[];
  /** 标签列表。 */
  tags: string[];
  /** 议程，一行一条；会上谈到哪一步记在 summary.agenda。 */
  goals: string[];
  /** 个人笔记条目（每条一段，含重点标记等时间线标注）。 */
  notes: string[];
  /** 笔记的 Markdown 源文本；存在时以它为准渲染，保持 .md 导入与编辑的兼容。 */
  notesMarkdown?: string;
  summary: MeetingSummary;
  /** 全量转录段落（按 startMs 有序）。 */
  transcript: TranscriptSegment[];
  createdAt: string;
  updatedAt: string;
  /** 软删除时间戳；非空表示在“最近删除”中，可恢复。 */
  deletedAt?: string;
}

export interface TranscriptionModelOptions {
  transcriptionLanguage?: "auto" | "zh" | "en" | "ja" | "ko" | "yue";
  initialPrompt?: string;
  temperature?: number;
  temperatureStep?: number;
  beamSize?: number;
  bestOf?: number;
  noSpeechThreshold?: number;
  logprobThreshold?: number;
  entropyThreshold?: number;
  compressionRatioThreshold?: number;
  cpuThreads?: number;
  usePreviousText?: boolean;
  vadFilter?: boolean;
}

/**
 * 模型档案：一个可用的转录/总结/说话人分离服务配置。
 * kind 区分用途；transport 决定调用协议；密钥明文不落在本对象里，只存 secretId 引用（由主进程经安全存储解析）。
 */
export interface ModelProfile {
  id?: string;
  /** 配置显示名。 */
  name: string;
  /** 用途：llm=纪要总结，stt=语音转录，diarization=说话人分离。 */
  kind: "llm" | "stt" | "diarization";
  /** 调用通道：OpenAI 兼容 chat/audio、Ollama、离线基础纪要、whisper.cpp、Python Whisper、faster-whisper、MLX、SenseVoice、Paraformer、Parakeet、Qwen3-ASR、sherpa-onnx、Apple Speech（macOS 内置）。 */
  transport: "openai-chat" | "openai-audio" | "ollama" | "local-summary" | "whisper-cpp" | "whisper-python" | "faster-whisper" | "mlx-whisper" | "sense-voice" | "paraformer" | "parakeet-tdt" | "qwen3-asr" | "sherpa-onnx" | "apple-speech";
  /** 服务基础地址。 */
  baseUrl: string;
  /** 模型名/本地模型文件名。 */
  model: string;
  /** 凭据引用 id（实际密钥保存在主进程安全存储，渲染层不接触明文）。 */
  secretId?: string;
  options: TranscriptionModelOptions & {
    /** 同一服务里切到其他模型时，保存非当前模型的转写参数。 */
    transcriptionByModel?: Record<string, TranscriptionModelOptions>;
    /** 本地推理设备；旧档案未设置时保留引擎的自动选择。 */
    computeMode?: TranscriptionComputeMode;
    /** 请求超时（毫秒）。 */
    timeoutMs?: number;
    /** 本地 whisper.cpp 可执行文件路径（仅高级排查场景使用，正常流程不出现）。 */
    executablePath?: string;
    /** Python Whisper 运行时解释器路径。 */
    pythonExecutablePath?: string;
    /** 本地模型文件路径。 */
    modelPath?: string;
    /** 主进程解析的应用内置 FFmpeg 路径；仅作运行时字段，不对用户暴露。 */
    ffmpegPath?: string;
    /** 说话人分割模型路径。 */
    segmentationModelPath?: string;
    /** 说话人嵌入模型路径。 */
    embeddingModelPath?: string;
    /** 可选：直接判断谁在说话的模型（Nemotron 3）。留空沿用原来的分法。 */
    turnModelPath?: string;
    /** 说话人聚类阈值。 */
    clusteringThreshold?: number;
    /** 接口格式：OpenAI 兼容 / Anthropic 原生 / Gemini 原生；new-api 仅供旧档案迁移。 */
    apiFlavor?: "openai" | "new-api" | "anthropic" | "gemini";
    /** 转写响应格式偏好。 */
    responseFormat?: "json" | "verbose_json" | "text";
    /** 自定义 chat 端点路径（容忍端点变体）。 */
    chatEndpoint?: string;
    /** 自定义转写端点路径。 */
    transcriptionEndpoint?: string;
    /** 附加请求头。 */
    headers?: Record<string, string>;
    /** Apple Speech：用户显式开启在线识别（音频将发送至 Apple 服务器）；默认关闭，仅本机离线识别。 */
    allowServer?: boolean;
    /** 用户显式开启视觉纪要能力；仅在 verifiedAt 与当前配置指纹匹配时生效。 */
    visualSummaryEnabled?: boolean;
    /** 最近一次视觉 schema 测试成功时间。 */
    visualSummaryVerifiedAt?: string;
    /** 验证时的端点/协议/模型指纹；配置变化会让验证自动失效。 */
    visualSummaryVerifiedFingerprint?: string;
    /** 用内置样图实测能看图时的配置指纹；换了地址或模型就失效。 */
    imageInputVerifiedFingerprint?: string;
  };
  /** 是否可用：保存即启用（默认 true），全部档案同时可用，同类互不影响。 */
  enabled: boolean;
  /** 该类的默认档（同类互斥）：未显式选模的任务（快速录音、滚动纪要、说话人分离）走默认档；
   *  保存该类第一条档案时自动成为默认。 */
  isDefault?: boolean;
}

/**
 * 音频块：待写入磁盘或送转写的一段内存音频，含相对会议起点的时间区间与来源轨道。
 */
export interface AudioChunk {
  data: ArrayBuffer;
  fileName: string;
  startMs: number;
  endMs: number;
  track: AudioTrackKind;
}

/**
 * 转写上下文：随音频块传递的辅助信息（语言、术语表、前文），帮助模型保持用词一致。
 */
export interface TranscriptContext {
  language: string;
  glossary?: string[];
  previousText?: string;
}

/**
 * 音频资产：已落盘的音频文件引用（供说话人分离等离线处理使用）。
 */
export interface AudioAsset {
  filePath: string;
  durationMs?: number;
}

/** 整份录音的响度：peaks 在 durationMs 内等距分布，取值 0–255。 */
export interface AudioWaveform {
  peaks: Uint8Array;
  durationMs: number;
}

/**
 * 播放资产：会议播放器可加载的一条音频轨（含可播放 URL），按轨道区分麦克风与系统音频。
 */
export interface PlaybackAsset {
  id: string;
  track: AudioTrackKind;
  originalName: string;
  durationMs?: number;
  url: string;
}

/**
 * 说话人分离（diarization）选项：预期说话人数与聚类阈值。
 */
export interface DiarizationOptions {
  expectedSpeakers?: number;
  threshold?: number;
}

/**
 * 说话人轮次：某说话人在一段时间区间内发言（分离模型的原始输出）。
 */
export interface SpeakerTurn {
  startMs: number;
  endMs: number;
  speakerId: string;
}

/**
 * 增量纪要输入：录音过程中的滚动总结入参（标题、目标、笔记、当前转写与上一版纪要）。
 */
export interface SummaryDeltaInput {
  title: string;
  goals: string[];
  notes: string[];
  transcript: TranscriptSegment[];
  previousSummary: MeetingSummary;
}

/** 最终纪要输入：结构与增量输入相同，仅在会议结束时全量使用。 */
export type FinalSummaryInput = SummaryDeltaInput;
/** 纪要修订版本：AI 每次生成/定稿返回的纪要快照，与 MeetingSummary 同构。 */
export type MeetingSummaryRevision = MeetingSummary;

/**
 * 转写提供方接口：消费一个音频块并产出转录段落（不同引擎实现同一契约）。
 */
export interface TranscriptionProvider {
  transcribe(chunk: AudioChunk, context: TranscriptContext): Promise<TranscriptSegment[]>;
}

/**
 * 说话人分离提供方接口：对整段音频产出说话人轮次。
 */
export interface DiarizationProvider {
  diarize(audio: AudioAsset, options: DiarizationOptions): Promise<SpeakerTurn[]>;
}

/**
 * 纪要提供方接口：update 为录音中滚动增量，finalize 为会后最终总结。
 */
export interface SummaryProvider {
  update(input: SummaryDeltaInput): Promise<MeetingSummaryRevision>;
  finalize(input: FinalSummaryInput): Promise<MeetingSummaryRevision>;
}

/**
 * 新建会议的输入参数（区别于内部完整 Meeting 实体）。
 */
export interface CreateMeetingInput {
  title: string;
  scheduledAt?: string;
  mode: MeetingMode;
  participants: string[];
  goals: string[];
  tags?: string[];
  topicId?: string | null;
}

/**
 * 用户偏好设置：滚动纪要频率、默认会议形式、术语表、保留策略与首run引导状态。
 * permissionsVersion 用于版本化首run权限流程（升级到新流程时重新弹出）。
 */
/** 应用外观。写到 <html data-appearance>，并同步 Electron nativeTheme。 */
export type AppearanceMode = "light" | "dark" | "system";

export interface MeetingPreferences {
  /** 滚动 AI 纪要的生成间隔（秒）。 */
  summaryIntervalSeconds: number;
  /** 外观：浅色 / 深色 / 跟随系统；缺省跟随系统。 */
  appearance?: AppearanceMode;
  /** 智能滚动纪要节奏版本；升级时把旧默认值迁移为约 1 分钟。 */
  summaryCadenceVersion?: number;
  /** 新建会议的默认形式（online/offline）。 */
  defaultMode: MeetingMode;
  /** 术语表：转写时传给模型，统一专有名词写法。 */
  glossary: string[];
  /** 常驻启用的内置领域热词包 ID（留空时按会议标题/内容自动匹配最相关领域）。 */
  hotwordDomains?: string[];
  /** 实时转写语言：zh / en / auto；缺省按 zh 处理以兼容旧配置。 */
  transcriptionLanguage?: "zh" | "en" | "auto";
  /** 转写前音频增强（70Hz 高通 + 响度归一）；缺省开启。 */
  audioEnhancement?: boolean;
  /** 跳过静音和未检测到人声的音频块，避免模型在静音段产生幻觉文字；缺省开启。 */
  silenceSkip?: boolean;
  /** 录音结束后用本机 Whisper turbo 重新转写整条录音；缺省开启，未装模型时不运行。 */
  postMeetingRefine?: boolean;
  /** 录音时边说边出字；缺省开启，装了本机 Paraformer 才会运行。 */
  livePreview?: boolean;
  /** 词汇记忆：从手动修改、全部替换和发言人改名里学专有名词，只存本机；缺省开启。 */
  vocabularyLearning?: boolean;
  /** 已同意接收跨会议内容的服务地址。 */
  libraryChatConsent?: string[];
  /** 已同意接收会议图片的服务地址（读图）；与文字的同意分开。 */
  imageReadingConsent?: string[];
  /** 会议保留天数；null 表示永久保留。 */
  retentionDays: number | null;
  /** 新手引导是否已完成。 */
  onboardingCompleted: boolean;
  /** macOS 出厂转录服务已初始化，之后保留用户对服务列表的改动。 */
  appleSpeechBootstrapCompleted?: boolean;
  /** 首run系统权限引导是否已完成。 */
  systemPermissionsCompleted: boolean;
  /** 权限引导流程版本号，递增以便老用户重新走新版流程。 */
  permissionsVersion: number;
  /** 系统权限变更触发应用重启时，下一次启动继续打开权限引导。 */
  permissionSetupResume: boolean;
  /** 本地模型下载源：官方 / 国内镜像 / 自定义；失败时自动回退其余预设源。 */
  modelDownloadSourceKind: "official" | "mirror" | "custom";
  /** 自定义下载源：HF 兼容站点根地址，或含 {fileName} 占位符的链接模板。 */
  modelDownloadCustomBase: string;
  /** 转写校对与 AI 纪要质量档位：fast / standard（默认）/ high。 */
  processingQuality?: ProcessingQualityMode;
  /** 可选：专门用于语义纠错的模型档案 ID；留空时复用默认总结模型。 */
  correctionProfileId?: string;
  /** 可选：专门用于高精度事实核验的模型档案 ID；留空时复用默认总结模型。 */
  reviewProfileId?: string;
  /** 可选：录音中的滚动纪要和问答用的模型档案 ID；留空时与总结模型相同。 */
  liveProfileId?: string;
  /** 后台静默下载新版本更新（默认开启；关闭后仍可手动检查与下载）。 */
  autoDownloadUpdates?: boolean;
  /** 上次启动运行的桌面版本号，用于静默升级后首次启动提示查看更新内容。 */
  lastLaunchedVersion?: string;
}

/** 系统权限取值：已授权 / 拒绝 / 受限 / 未询问 / 未知。 */
export type SystemPermissionValue = "granted" | "denied" | "restricted" | "not-determined" | "unknown";

/**
 * 系统权限状态：麦克风与屏幕（系统音频）权限，以及当前平台是否依赖系统音频与选取器提示。
 */
export interface SystemPermissionStatus {
  microphone: SystemPermissionValue;
  screen: SystemPermissionValue;
  /** 该平台录制系统音频是否必须（如 macOS 线上会议）。 */
  systemAudioRequired: boolean;
  /** 是否需要提示 macOS 系统音频选取器用法。 */
  systemAudioPickerHint: boolean;
}

/**
 * 本机硬件信息：芯片/型号名与物理内存，用于本地模型的按设备推荐。
 * chipName 在 sysctl/CPU 型号都拿不到时为 null，界面只展示内存档位。
 */
export interface HardwareInfo {
  chipName: string | null;
  memoryBytes: number;
  platform: "darwin" | "win32" | "linux" | "web";
  arch?: string;
}

/**
 * 授权（许可）状态：¥99 一次性购买的激活/校验结果。
 * offline 表示处于离线宽限期；insecureStorage 提示许可证存储未加密。
 */
export interface LicenseStatus {
  state: "licensed" | "unlicensed" | "error";
  productId: string;
  /** 脱敏激活码（MF-XXXX…XXXX），仅本机已激活时存在，用于设置页展示。 */
  licenseKeyMasked?: string;
  customerEmail?: string;
  entitlementId?: string;
  activatedAt?: string;
  lastVerifiedAt?: string;
  /** 是否离线（宽限期）状态。 */
  offline: boolean;
  message?: string;
  /** 是否已配置 HTTPS 校验服务。 */
  verificationConfigured: boolean;
  /** 是否已配置购买/结账渠道。 */
  checkoutConfigured: boolean;
  /** 许可证是否存储在不安全的存储中（提示风险）。 */
  insecureStorage: boolean;
}

/** 折扣码试算结果（金额单位：分，全部来自服务端，客户端不自行计价）。 */
export interface DiscountQuote {
  code: string;
  listAmountFen: number;
  amountFen: number;
  discountFen: number;
}

/**
 * 桌面更新清单条目：从官网校验过的 JSON 更新 manifest 中读取的单条版本信息
 * （macOS DMG / Windows 安装程序，含 sha256 与最低系统版本）。
 */
export interface AppUpdateInfo {
  schemaVersion: 1;
  version: string;
  platform: "darwin" | "win32";
  architectures: string[];
  publishedAt: string;
  notes: string;
  /** 结构化的近期版本更新日志（来自 CHANGELOG.md，用于分级展示与跨版本汇总）。 */
  changelog?: ChangelogRelease[];
  /** 安装包的稳定下载地址（官网下载页）。 */
  downloadUrl: string;
  /** 版本发布页地址。 */
  releasePageUrl: string;
  assetUrl: string;
  /** 安装包的 SHA-256 校验值。 */
  sha256: string;
  minimumSystemVersion: string;
}

/** 历史别名：更新检测曾仅支持 macOS 时使用。 */
export type MacUpdateInfo = AppUpdateInfo;

/**
 * 应用内更新下载进度：下载 → 校验 →（手动流程）打开安装程序 /（macOS 自动更新）就绪待重启。
 * cancelled/error 带可读原因；done 表示安装包已交给系统打开；
 * ready 表示 macOS 自动更新已下载并校验完成，可「立即重启并更新」或退出时自动安装。
 */
export interface AppUpdateDownloadProgress {
  status: "downloading" | "verifying" | "opening" | "done" | "ready" | "installing" | "cancelled" | "error";
  version: string;
  receivedBytes: number;
  totalBytes: number;
  /** 0-1；服务器未返回总大小时为 0。 */
  fraction: number;
  message?: string;
}

/**
 * 应用更新检查结果：idle/available/up-to-date/unsupported/error 五种状态及当前版本信息。
 */
export interface AppUpdateCheckResult {
  status: "idle" | "available" | "up-to-date" | "unsupported" | "error";
  currentVersion: string;
  checkedAt: string;
  message: string;
  /** 有可用更新时携带的版本详情。 */
  update?: AppUpdateInfo;
  /** macOS / Windows 后台自动更新已下载并校验就绪的版本号；存在时设置页显示「立即重启并更新」。 */
  readyVersion?: string;
  /** 后台下载进行中的实时快照；设置页重开时据此水合进度，而不是误显示「下载并安装」。 */
  downloading?: AppUpdateDownloadProgress;
}

/**
 * 录音会话启动结果：主进程分配的 sessionId（后续 append/stop 都要带上）与会话开始时间戳。
 */
export interface RecordingStartResult {
  sessionId: string;
  startedAt: number;
  /** 本次录音在会议时间轴上的起点：第一次录音为 0，继续录音时是已有内容的末尾。 */
  timelineBaseMs?: number;
}

/**
 * 本地模型：磁盘扫描或手动选择发现的一个模型（单文件 Whisper 或目录式 ASR bundle）；
 * engine 指明应由哪个运行时加载。
 */
export interface LocalModelFile {
  path: string;
  name: string;
  format: string;
  engine: "whisper-cpp" | "whisper-python" | "faster-whisper" | "mlx-whisper" | "sense-voice" | "paraformer" | "parakeet-tdt" | "qwen3-asr";
  sizeBytes: number;
}

export interface DownloadedTranscriptionModel extends LocalModelFile {
  usedBy: string[];
}

/** 存储空间页：一场会议的磁盘占用（录音按目录实测，文字为估算）。 */
export interface StorageMeetingUsage {
  id: string;
  title: string;
  scheduledAt: string;
  status: string;
  deletedAt?: string;
  audioBytes: number;
  /** 收录的画面。 */
  pageBytes?: number;
  textBytes: number;
  /** 正在录音或后台处理，暂不可清理。 */
  busy: boolean;
}

/** 存储空间页：应用托管目录里的一个本地模型（文件或多文件目录）。 */
export interface StorageModelUsage {
  path: string;
  name: string;
  kind: "whisper" | "asr" | "diarization" | "partial" | "other";
  sizeBytes: number;
  /** 正在使用它的配置或功能；非空即不可删除。 */
  usedBy: string[];
  downloading: boolean;
}

export interface StorageOllamaModel {
  profileId: string;
  name: string;
  sizeBytes: number;
  usedBy: string[];
  /** 只有本机 Ollama 的模型可删除。 */
  removable: boolean;
}

export type StorageCacheKey = "temp" | "orphans" | "updates" | "logs" | "browser";

export interface StorageReport {
  generatedAt: string;
  totalBytes: number;
  databaseBytes: number;
  meetings: StorageMeetingUsage[];
  models: StorageModelUsage[];
  ollama: StorageOllamaModel[];
  cache: { parts: Array<{ key: StorageCacheKey; sizeBytes: number }>; blockedReason: string | null };
}

export interface StorageCleanupResult {
  freedBytes: number;
}

/**
 * 本地运行时发现结果：各可选组件（whisper.cpp、托管 Whisper、Python、FFmpeg 等）是否可用。
 */
export interface LocalRuntimeDiscovery {
  whisperCpp?: boolean;
  managedWhisper?: boolean;
  python?: boolean;
  ffmpeg?: boolean;
  fasterWhisper?: boolean;
  mlxWhisper?: boolean;
  /** 内置 sherpa-onnx 运行时（SenseVoice / Parakeet 的执行依赖）能否加载。 */
  onnxAsr?: boolean;
  /** Python torch 的计算设备：cuda / mps / cpu；torch 不可用为 undefined。 */
  pythonTorchDevice?: "cuda" | "mps" | "cpu";
}

/**
 * 本地模型扫描结果：发现的模型文件 + 可用运行时。
 */
export interface LocalModelScanResult {
  models: LocalModelFile[];
  runtimes: LocalRuntimeDiscovery;
}

/** 多文件模型 bundle 中的一个文件（远端文件名可与本地名不同）。 */
export interface DownloadableModelFile {
  remoteFileName: string;
  fileName: string;
  sizeBytes: number;
  digest: string;
}

/**
 * 可下载模型条目：应用内模型目录中的一项（含分组、来源、许可证、体积与是否已安装）。
 */
export interface DownloadableModel {
  id: string;
  name: string;
  description: string;
  engine: "whisper-cpp" | "whisper-python" | "faster-whisper" | "mlx-whisper" | "sense-voice" | "paraformer" | "parakeet-tdt" | "qwen3-asr" | "diarization";
  format: string;
  /** 展示分组：多语言推荐 / 轻量量化 / 英文专用 / SenseVoice / Parakeet / Qwen3-ASR / 说话人分离。 */
  group: "multilingual" | "quantized" | "english" | "sense-voice" | "paraformer" | "parakeet" | "qwen3" | "diarization";
  /** 模型覆盖的语言（UI 展示）。 */
  languages?: string;
  sizeBytes: number;
  /** 单文件模型（Whisper/diarization）的本地文件名；bundle 模型省略，用 files。 */
  fileName?: string;
  source?: string;
  license: string;
  installed: boolean;
  localPath?: string;
  /** 下载完整性校验算法（当前为 sha256）与官方摘要。 */
  digestAlgorithm?: "sha256" | "sha1";
  digest?: string;
  /** 不装也能用的增强模型，不算在「还需配置」里。 */
  optional?: boolean;
  /** 多文件 bundle（SenseVoice / Parakeet / Qwen3-ASR）：逐文件下载并校验。 */
  files?: DownloadableModelFile[];
}

/** 声纹/分离模型本机扫描结果：两个槽位各自命中的文件列表。 */
export interface DiarizationScanResult {
  segmentation: Array<{ path: string; name: string; sizeBytes: number }>;
  embedding: Array<{ path: string; name: string; sizeBytes: number }>;
}

/**
 * 模型下载进度事件：准备/下载/校验/就绪/失败五阶段及字节进度。
 */
export interface ModelDownloadProgress {
  modelId: string;
  downloadedBytes: number;
  totalBytes: number;
  status: "preparing" | "downloading" | "verifying" | "ready" | "error";
  message?: string;
}

/**
 * 导入候选：用户选择或拖入、尚未确认入队的一个音频文件描述（由主进程解析文件元信息）。
 */
export interface ImportCandidate {
  sourcePath: string;
  name: string;
  title: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  lastModifiedAt: string;
  durationMs?: number;
}

/** 导入任务阶段：复制 → 预处理 → 转写 → 说话人分离 → 总结 → 完成。 */
export type ImportStage = "copying" | "preparing" | "transcribing" | "diarizing" | "summarizing" | "complete";
/**
 * 导入任务状态：队列与各阶段之外，还包含可恢复等待态——
 * waiting_for_model / waiting_for_summary_model / waiting_for_audio_tool（缺组件时暂停而非报错）、
 * waiting_for_network（远程转录遇持续网络/网关波动，按退避自动从断点续跑）。
 */
export type ImportStatus = "queued" | "copying" | "preparing" | "transcribing" | "diarizing" | "summarizing" |
  "waiting_for_model" | "waiting_for_summary_model" | "waiting_for_audio_tool" | "waiting_for_network" |
  "complete" | "cancelled" | "failed";

/**
 * 导入任务：后台单 Worker 处理的音频导入作业，关联生成的会议与所选模型档案。
 */
export interface ImportJob {
  id: string;
  /** 导入生成的会议 id。 */
  meetingId: string;
  type: "import";
  title: string;
  sourceName: string;
  status: ImportStatus;
  stage: ImportStage;
  /** 0-1 进度。 */
  progress: number;
  /** 分段转录总块数；旧任务没有该字段。 */
  totalChunks?: number;
  /** 已完成并落盘的分段数。 */
  completedChunks?: number;
  /** 已检查但仍未得到文本的时段，保留到有文本或确认静音。 */
  transcriptionGaps?: TranscriptionTimeRange[];
  transcriptionNoSpeech?: boolean;
  recordingBackfill?: boolean;
  retryingTranscriptionGaps?: boolean;
  /** 阶段断点：任务重启/重试时从这里继续，不重复已完成的阶段。 */
  transcriptionComplete?: boolean;
  diarizationComplete?: boolean;
  diarizationOutcome?: "pending" | "identified" | "unavailable" | "unresolved" | "skipped";
  /** 用户主动跳过说话人识别：转写保留、直接进入纪要阶段。 */
  diarizationSkipped?: boolean;
  /** 重新转录已有会议：清空旧逐字稿后从归档录音重建（旧稿随任务存档）。 */
  retranscribe?: boolean;
  /** 分多次录的会议重新转录：各次录音及其在会议时间轴上的起点，开工时拼成一条再转。 */
  joinInputs?: Array<{ path: string; offsetMs: number }>;
  summaryComplete?: boolean;
  summaryModelName?: string;
  summaryStartedAt?: string;
  summaryReceiving?: boolean;
  summaryPhase?: "requesting" | "waiting_body" | "reasoning" | "receiving" | "retrying";
  /** waiting_for_network 期间累计的自动续跑次数；成功一块后清零。 */
  transcriptionRetryAttempts?: number;
  /** 当前正在处理的音频时间区间。 */
  currentChunkStartMs?: number;
  currentChunkEndMs?: number;
  /** 分块方案版本与持久化参数；用于旧任务按原断点续跑。 */
  chunkingVersion?: number;
  chunkDurationMs?: number;
  chunkOverlapMs?: number;
  /** 自然段落规则版本；仅仍在处理的任务会升级，已完成会议不回写。 */
  paragraphingVersion?: number;
  /** 最近一次滚动纪要已覆盖的音频位置与完成块数。 */
  lastSummaryThroughMs?: number;
  lastSummaryCompletedChunks?: number;
  lastSummaryAt?: string;
  /** 说话人分离开始时间（ISO）；界面据此显示真实已用时间。 */
  diarizationStartedAt?: string;
  /** 说话人分离子阶段；长推理期间仍能给出“在做什么”。 */
  diarizationPhase?: "preparing" | "loading" | "analyzing" | "refining" | "naming" | "skipping";
  /** 说话人分离实际处理的音频时长（毫秒）。 */
  diarizationAudioDurationMs?: number;
  diarizationProcessedMs?: number;
  language: string;
  transcriptionTerms?: string[];
  sttProfileId?: string;
  llmProfileId?: string;
  diarizationEnabled: boolean;
  autoSummarize: boolean;
  audioAssetId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

/** 渲染层可见的本地声纹簿摘要；生物特征向量只存在主进程数据库中，不经过 contextBridge。 */
export interface VoiceprintPerson {
  name: string;
  sampleCount: number;
  updatedAt: string;
}

/**
 * 渲染层与后端的完整 API 契约。Electron 下由 preload 通过 contextBridge 注入 window.meetingAPI（IPC 代理到主进程）；
 * 纯浏览器/演示模式下 lib/api.ts 提供同构的 localStorage 兜底实现。
 * 分组职责：meetings 会议 CRUD、recordings 录音会话、transcription 转写、summary 纪要生成、
 * models 模型档案与本地模型管理、notes 笔记导入、imports 音频导入队列、exports 导出、
 * preferences 偏好读写、licensing 授权、updates 应用更新、system 平台与权限事件、window 迷你窗控制。
 */
export interface ExportOptions {
  /** 交付物范围：all=纪要+转写，summary=只导出纪要，transcript=只导出逐字稿。 */
  scope?: "all" | "summary" | "transcript";
  /** 逐字稿是否带 [HH:mm:ss] 时间戳（字幕格式恒带）。 */
  includeTimestamps?: boolean;
  /** 逐字稿与字幕是否带「发言人：」前缀。 */
  includeSpeakers?: boolean;
  /** 纪要文末附上被引用的画面（Word / PDF / Markdown）。 */
  includePages?: boolean;
}

/** 外部助手能读哪些主题；"unfiled" 是没归主题的会议。 */
export interface AssistantAccess { enabled: boolean; topicIds: string[] }

export interface AssistantStatus {
  /** 只支持 macOS。 */
  supported: boolean;
  access: AssistantAccess;
  commands: { claudeCode: string; codex: string };
  reads: { meetingId: string; title: string; client: string; at: string }[];
}

export interface MeetingAPI {
  /** 会议 CRUD：列表（可搜索、可含最近删除）、读取、创建、保存、软删除与恢复。 */
  meetings: {
    list(query?: string, includeDeleted?: boolean): Promise<Meeting[]>;
    get(id: string): Promise<Meeting | null>;
    create(input: CreateMeetingInput): Promise<Meeting>;
    save(meeting: Meeting): Promise<Meeting>;
    delete(id: string): Promise<boolean>;
    restore(id: string): Promise<Meeting>;
    setTopic(id: string, topicId: string | null): Promise<Meeting>;
    /** 同主题上一场没做完的行动项和没结论的问题；没有时返回 null。 */
    openItems(id: string): Promise<{ from: CarriedOverSource; items: OpenItem[] } | null>;
  };
  /** 左侧会议主题 CRUD。 */
  topics: {
    list(): Promise<MeetingTopic[]>;
    create(input: { name: string; color?: TopicColor }): Promise<MeetingTopic>;
    update(id: string, input: { name?: string; color?: TopicColor }): Promise<MeetingTopic>;
    delete(id: string): Promise<boolean>;
  };
  /** 词汇记忆：按主题记住修改过的专有名词；learn 返回这次刚生效的词。 */
  vocabulary: {
    learn(payload: VocabularyLearnPayload): Promise<{ learned: VocabularyEntry[] }>;
    list(topicId: string | null): Promise<VocabularyEntry[]>;
    counts(): Promise<Array<{ topicId: string | null; count: number }>>;
    /** 忘掉这些词条所属的词（连同还没生效的累计次数）；返回忘掉的词数。 */
    forget(ids: string[]): Promise<number>;
  };
  /** 本地声纹簿：列摘要、从一场已分离会议学习姓名、簿内改名，以及主动忘记某人。 */
  voiceprints: {
    list(): Promise<VoiceprintPerson[]>;
    enroll(payload: {
      meetingId: string;
      speakerId: string;
      name: string;
    }): Promise<{ learned: true; name: string; sampleCount: number }>;
    /** 只影响后续会议的自动命名，历史会议转写保持原样。 */
    rename(fromName: string, toName: string): Promise<{ renamed: number; sampleCount: number }>;
    forget(name: string): Promise<{ deleted: number }>;
  };
  /** 录音会话：主进程侧建会话、按序号追加音频块、停止（等落盘后返回产出文件）、中止、打开录音目录与列出播放资产。 */
  recordings: {
    start(meetingId: string): Promise<RecordingStartResult>;
    append(payload: {
      meetingId: string;
      sessionId: string;
      track: AudioTrackKind;
      sequence: number;
      data: ArrayBuffer;
      mimeType?: string;
    }): Promise<{ ok: true }>;
    stop(payload: {
      meetingId: string;
      sessionId: string;
      durationSeconds: number;
      /** 本次录音在会议时间轴上的终点（毫秒）。 */
      endMs?: number;
      transcriptionBackfill?: {
        sttProfileId?: string;
        language?: string;
        ranges: (TranscriptionTimeRange & {
          track: Exclude<AudioTrackKind, "mixed">;
          offsetMs: number;
        })[];
      };
      /** 时间轴连续、可由会后精修整条替换的音轨及其相对录音起点的偏移。 */
      refineTracks?: { track: Exclude<AudioTrackKind, "mixed">; offsetMs: number }[];
    }): Promise<Record<string, string> & { refine?: "queued" }>;
    abort(payload: { meetingId: string; sessionId: string }): Promise<{ ok: true }>;
    open(meetingId: string): Promise<{ path: string }>;
    assets(meetingId: string): Promise<PlaybackAsset[]>;
    /** 一份录音的响度波形；读不出来或已被更新的请求取代时为 null，播放器退回只按转写画。 */
    waveform(assetId: string): Promise<AudioWaveform | null>;
    /** 主进程推送的录音写盘失败告警（首次失败即时送达，不等停止收尾）。 */
    onWriteError(callback: (payload: { track: AudioTrackKind; message: string }) => void): () => void;
    /** 会后精修进度；排队或进行中返回状态，否则 null。 */
    refineStatus(meetingId: string): Promise<{ status: "queued" | "running"; progress: number } | null>;
    /** 主进程推送的会后精修状态；完成时附带精修结果，渲染层据此与最新编辑合并。 */
    onRefineState(callback: (payload: RefineStatePayload) => void): () => void;
    /** 会议的回放资产有变化（如线上会议的双轨混音生成完毕），播放器据此换源。 */
    onAssetsUpdated(callback: (payload: { meetingId: string }) => void): () => void;
  }
  /** 转写：把一个音频传输块交给所选 stt 档案处理，返回其中的原子识别片段。 */
  transcription: {
    /** 录音开始时询问能不能边说边出字（本机装了 Paraformer 才行）。 */
    startPreview(payload: { meetingId: string }): Promise<{ available: boolean }>;
    /** 识别正在说的这一块（16 kHz 单声道采样），只在本机进行，不写入会议。 */
    preview(payload: { meetingId: string; samples: Float32Array }): Promise<{ text: string }>;
    /** 录音开始时询问能不能边录边分清谁在说话（装了可选的发言人模型才行）。 */
    startSpeakers(payload: { meetingId: string; track: "microphone" | "system" }): Promise<{ available: boolean }>;
    /** 送一小段刚录到的声音；atMs 是它在会议时间轴上的起点，final 表示录音结束。 */
    pushSpeakers(payload: { meetingId: string; samples: Float32Array; atMs: number; final?: boolean }): Promise<{ active: boolean }>;
    /** 会上给一个人写了名字，之后的转写直接用它。 */
    nameSpeaker(payload: { meetingId: string; speakerId: string; name: string; remember: boolean }): Promise<void>;
    /** 谁在说话的最新判断。 */
    onSpeakerActivity(callback: (activity: SpeakerActivity) => void): () => void;
    processChunk(payload: {
      profileId: string;
      data: ArrayBuffer;
      fileName: string;
      language: string;
      startMs: number;
      endMs: number;
      track: AudioTrackKind;
      /** 所属会议：线下模式下主进程据此做逐块说话人标注（线上模式忽略）。 */
      meetingId?: string;
      glossary?: string[];
      /** 该轨道最近已定稿的文本，作为 initial_prompt 的前文上下文。 */
      previousText?: string;
    }): Promise<TranscriptionChunkResult>;
    /** 受控 LLM 语义纠错：结合动态热词与上下文修复同音错别字/专有名词，保留原始 rawText。 */
    correct(payload: {
      meetingId: string;
      profileId?: string;
    }): Promise<{
      meeting: Meeting;
      correctedCount: number;
      rejectedCount: number;
      phoneticHitCount?: number;
      llmCalls: number;
      durationMs: number;
    }>;
    /** 局部低置信段落重识别：只裁剪该段落对应的归档音频区间，带热词与前文上下文重新转写。 */
    retranscribeSegment(payload: {
      meetingId: string;
      segmentId: string;
      sttProfileId?: string;
    }): Promise<{
      meeting: Meeting;
      segment: TranscriptSegment;
    }>;
  };
  /**
   * 纪要生成：final=false 为录音中滚动增量，true 为会后最终总结；由用户手动触发的最终总结不跟随录音停止自动执行。
   * degraded=true 表示结果来自本地规则引擎回退（未配置或在线失败），degradedReason 为给用户的说明。
   */
  /** 收录的画面：投屏、截图和白板照片。图片只存在本机。 */
  pages: {
    list(meetingId: string): Promise<MeetingPage[]>;
    /** 可以收录的窗口。没有录屏权限时只返回 denied，不会弹出系统授权。 */
    sources(): Promise<CaptureSources>;
    /** 开始或停止收录：主进程据此预热认字、并让后台的采样不被系统降速。 */
    capture(meetingId: string, active: boolean): Promise<void>;
    add(input: AddPageInput): Promise<AddPageResult>;
    delete(pageId: string): Promise<void>;
    /** 把这一页的图片发给模型，读出文字后存下。发送前必须已记录对这个服务的同意。 */
    readImage(pageId: string, profileId: string): Promise<MeetingPage>;
    cancelReading(pageId: string): Promise<void>;
    /** 用内置样图测试模型能不能看图，通过后记在档案里。 */
    testImageInput(profileId: string): Promise<ModelProfile>;
    search(query: string): Promise<PageSearchHit[]>;
  };
  summary: {
    generate(payload: {
      meetingId: string;
      importJobId?: string;
      profileId?: string;
      final: boolean;
      input: {
        title: string;
        participants?: string[];
        goals: string[];
        notes: string[];
        transcript: TranscriptSegment[];
        previousSummary: MeetingSummary;
      };
    }, onOutput?: () => void): Promise<MeetingSummary & {
      degraded?: boolean;
      degradedReason?: string;
      visualDegraded?: boolean;
      visualDegradedReason?: string;
    }>;
    /**
     * AI 深度提炼关键结论：读整份纪要 + 转录，只重炼关键结论这一节。
     * 成功即在线结果；失败直接抛错，不回退本机规则（那正是粗劣结论的来源）。
     */
    refineKeyPoints(payload: {
      meetingId: string;
      profileId?: string;
      input: {
        title: string;
        participants?: string[];
        goals: string[];
        notes: string[];
        transcript: TranscriptSegment[];
        previousSummary: MeetingSummary;
      };
    }): Promise<{
      keyPoints: string[];
      keyPointTimes: (number | null)[];
      keyPointHeadlines: (string | null)[];
      pageEvidence?: { text: string; pageId: string }[];
      generationMode: "online";
      updatedAt: string;
    }>;
    /** 仅根据已经保存的普通纪要重试视觉版，不再次上传完整转录。 */
    generateVisual(payload: {
      meetingId: string;
      profileId?: string;
      title: string;
      participants: string[];
      summary: MeetingSummary;
    }): Promise<VisualSummary>;
    /** 局部重生成单个讨论议题章节，不影响其他已核对章节与锁定条目。 */
    /** 按一句话修改纪要：返回逐条修改，由用户接受后才写入。 */
    edit(payload: { meetingId: string; instruction: string; summary: MeetingSummary; profileId?: string }): Promise<SummaryEditResult>;
    /** 给要发出去的话换个说法；added 是原文没有的数字、人名和被改过的原话，dropped 是漏掉的数字。 */
    rephrase(payload: { message: string; instruction: string; people?: string[]; profileId?: string }): Promise<{ text: string; added: string[]; dropped: string[] }>;
    /** 这场会议留下的纪要版本，新的在前。 */
    revisions(meetingId: string): Promise<SummaryRevision[]>;
    regenerateSection(payload: {
      meetingId: string;
      sectionIndex: number;
      profileId?: string;
    }): Promise<{
      meeting: Meeting;
      section: NonNullable<MeetingSummary["discussionSections"]>[number];
    }>;
    /** 取消一场会议进行中的总结请求（中止主进程侧的 AbortController）。 */
    cancel(meetingId: string): Promise<{ ok: true }>;
  };
  /** AI 问答：围绕当前会议（右栏）或某个主题 / 全部会议（跨会议）向启用的在线大模型提问。 */
  chat: {
    send(
      question: string,
      history: Array<{ role: "user" | "assistant"; text: string }>,
      context: {
        title: string;
        participants: string[];
        goals: string[];
        notes: string[];
        summary: MeetingSummary;
        meetingId?: string;
        /** 提问时界面上的画面；内容由主进程从本机读取。 */
        pageIds?: string[];
        /** 「刚才说到哪了」：只讲录音时间轴上截止 toMs 的最近几分钟。 */
        recent?: { minutes: number; toMs: number };
        /** 整场转写：带多少由主进程按模型窗口决定。 */
        transcript: TranscriptSegment[];
      },
      /** 流式增量回调：content/reasoning 为可直接渲染的追加片段（思考过程先于正文）。 */
      onDelta?: (delta: ChatDelta) => void,
      /** 本条消息使用的 LLM 档案 id（任务时勾选）；缺省走默认档。 */
      profileId?: string,
      /** 调用方生成的流 id：传了才能用 cancel(streamId) 中途停止本次回答。 */
      streamId?: string
    ): Promise<{
      /** Markdown 回答正文（渲染层用安全管线渲染）。 */
      answer: string;
      /** 模型返回的思维链/思考过程（reasoning_content / thinking 块 / thought 片段 / 内联 <think>），无则省略。 */
      reasoning?: string;
      reading?: ChatReading;
      profileName?: string;
    }>;
    /** 围绕一个主题或整个会议库提问；内容会发给所选服务，需先取得同意。 */
    askLibrary(
      input: {
        question: string;
        history: Array<{ role: "user" | "assistant"; text: string }>;
        scope: LibraryChatScope;
        profileId?: string;
        streamId: string;
      },
      onDelta: (delta: ChatDelta) => void
    ): Promise<{
      answer: string;
      sources: ChatSourceIndex;
      meetings: LibraryChatMeeting[];
      /** 找到的内容超出模型窗口，只读了一部分。 */
      partial: boolean;
      profileName?: string;
    }>;
    /** 停止进行中的回答：主进程中止该 stream 的请求，已生成的部分保留。 */
    cancel(streamId: string): Promise<{ cancelled: boolean }>;
  };
  models: {
    list(): Promise<ModelProfile[]>;
    save(profile: ModelProfile, apiKey?: string): Promise<ModelProfile>;
    /** 把某类档案设为默认档（同类互斥）；未显式选模的任务走默认档。 */
    setDefault(kind: ModelProfile["kind"], id: string): Promise<void>;
    /** 删除档案并清理其凭据；默认档删除后同类按名称序自动补位。 */
    delete(id: string): Promise<{ id: string; kind: ModelProfile["kind"]; secretId: string | null; nextDefaultId: string | null }>;
    test(profile: ModelProfile, apiKey?: string): Promise<{
      ok: boolean;
      message: string;
      visualSummaryVerifiedAt?: string;
      visualSummaryVerifiedFingerprint?: string;
    }>;
    /** 拉取在线服务的可用模型列表（OpenAI 兼容与 Ollama）；原生协议返回 null 表示不支持。
     *  Ollama 额外带回模型名 → 磁盘字节的 sizes 表（/api/tags，尽力而为），供按内存标注适配建议。 */
    listModels(profile: ModelProfile, apiKey?: string): Promise<{ models: string[] | null; sizes?: Record<string, number> }>;
    deleteSecret(secretId: string): Promise<void>;
    scanLocal(): Promise<LocalModelScanResult>;
    /** 扫描本机已有的说话人分离/声纹 ONNX 模型（声纹设置「检测本机」入口）。 */
    scanDiarization(): Promise<DiarizationScanResult>;
    chooseLocal(kind?: "diarization"): Promise<LocalModelFile | null>;
    catalog(): Promise<DownloadableModel[]>;
    downloaded(): Promise<DownloadedTranscriptionModel[]>;
    trashDownloaded(file: string): Promise<void>;
    download(modelId: string): Promise<LocalModelFile>;
    /** 从自定义直链下载模型（.pt/.bin/.gguf；无官方摘要，跳过完整性校验）。 */
    downloadFromUrl(url: string): Promise<LocalModelFile>;
    onDownloadProgress(callback: (progress: ModelDownloadProgress) => void): () => void;
  };
  /** 笔记导入：打开文件选择器读取 Markdown 源文本（渲染层保持 Markdown 可编辑）。 */
  notes: {
    importMarkdown(): Promise<{ filePath: string; content: string } | null>;
  };
  imports: {
    choose(): Promise<ImportCandidate[]>;
    fromDropped(files: File[]): Promise<ImportCandidate[]>;
    enqueue(items: ImportCandidate[], options: {
      sttProfileId?: string;
      llmProfileId?: string;
      language?: string;
      transcriptionTerms?: string[];
      diarizationEnabled?: boolean;
      autoSummarize?: boolean;
    }): Promise<ImportJob[]>;
    list(): Promise<ImportJob[]>;
    retry(id: string, sttProfileId?: string, llmProfileId?: string): Promise<ImportJob>;
    cancel(id: string): Promise<ImportJob>;
    /** 跳过说话人识别：保留已完成的转写并继续生成纪要。 */
    skipDiarization(id: string): Promise<ImportJob>;
    /** 重新转录会议：用已归档录音重跑转写/识别/纪要（无录音或正在录音时报可读错误）。 */
    retranscribe(meetingId: string): Promise<ImportJob>;
    /** 从队列移除终态/等待态任务记录（进行中任务需先取消；不影响已创建的会议）。 */
    remove(id: string): Promise<{ removed: true }>;
    onJobUpdated(callback: (job: ImportJob) => void): () => void;
    /** 导入队列每完成一个音频分段后推送最新会议快照。 */
    onMeetingUpdated(callback: (meeting: Meeting) => void): () => void;
    /** 点击系统通知时要求打开对应会议（仅桌面端触发）。 */
    onOpenMeeting(callback: (meetingId: string) => void): () => void;
  };
  /** 导出：把会议另存为指定格式（主进程弹出系统保存框）。 */
  exports: {
    /** 导出为指定格式；options 只对 md/txt/docx/pdf（范围、时间戳、发言人）与字幕（发言人）生效。 */
    save(meeting: Meeting, format: string, options?: ExportOptions): Promise<{
      canceled: boolean;
      filePath?: string;
      /** 音频导出：多轨会议会写出多个文件，这里是全部落盘路径（首项同 filePath）。 */
      filePaths?: string[];
    }>;
  };
  preferences: {
    get(): Promise<MeetingPreferences>;
    save(preferences: MeetingPreferences): Promise<MeetingPreferences>;
  };
  /** 授权：查询/激活/停用许可证，打开购买结账页（密钥校验只在主进程与服务端进行）。 */
  licensing: {
    getStatus(refresh?: boolean): Promise<LicenseStatus>;
    activate(licenseKey: string): Promise<LicenseStatus>;
    deactivate(): Promise<LicenseStatus>;
    /** 折扣码试算：服务端复算应付金额，不下单。 */
    quoteDiscount(discountCode: string): Promise<DiscountQuote>;
    /** 打开官网购买页；已试算的折扣码会随地址带入并自动套用。 */
    openCheckout(discountCode?: string): Promise<{ opened: true }>;
    openRecover(): Promise<{ opened: true }>;
  };
  updates: {
    getState(): Promise<AppUpdateCheckResult>;
    check(): Promise<AppUpdateCheckResult>;
    openDownload(): Promise<{ opened: true }>;
    /** 在应用内下载并打开经校验的安装包（不静默替换当前应用）。 */
    download(): Promise<
      | { opened: boolean; path: string; fileName: string }
      | { autoUpdate: true; version: string }
      | { cancelled: true; version: string }
    >;
    /** macOS 自动更新：原地替换并重启到已下载就绪的新版本（录音期间由 UI 禁用）。 */
    restartToUpdate(): Promise<{ installing: true }>;
    cancelDownload(): Promise<{ cancelled: boolean }>;
    onDownloadProgress(callback: (progress: AppUpdateDownloadProgress) => void): () => void;
    onAvailable(callback: (result: AppUpdateCheckResult) => void): () => void;
    /** macOS 自动更新已下载就绪：全局 toast（重启安装）与系统通知的入口。 */
    onReady(callback: (result: { version: string }) => void): () => void;
    /** 系统通知点击：直达「设置 → 软件更新」。 */
    onOpenSettings(callback: () => void): () => void;
  };
  /** 系统能力：平台标识、权限查询/申请路由到系统设置、系统睡眠/唤醒事件订阅。 */
  /** 让 Claude、Codex 这类外部助手只读会议。 */
  assistant: {
    status(): Promise<AssistantStatus>;
    save(access: AssistantAccess): Promise<AssistantStatus>;
    /** 生成安装包并交给 Claude 桌面版。 */
    installClaude(): Promise<void>;
  };
  system: {
    platform: "darwin" | "win32" | "linux" | "web";
    /** 本机芯片与内存（本地模型推荐用）；浏览器预览返回演示设备信息。 */
    hardware(): Promise<HardwareInfo>;
    getPermissions(): Promise<SystemPermissionStatus>;
    requestMicrophone(): Promise<SystemPermissionValue>;
    openSettings(kind?: "microphone" | "screen"): Promise<void>;
    /** macOS：在访达中定位当前 .app，供列表下方的“+”文件选择器添加。 */
    revealApplication(): Promise<void>;
    /** 用默认邮件应用打开草稿，收件人留空；copied 表示正文太长，已放进剪贴板。 */
    composeMail(payload: { subject: string; body: string }): Promise<{ copied: boolean }>;
    /** macOS 系统分享面板。 */
    shareText(text: string): Promise<void>;
    /** macOS：持久化权限引导恢复标记后安全重启应用。 */
    relaunchForPermissionSetup(): Promise<{ relaunching: true }>;
    /** 关闭系统设置上方的权限引导浮层。 */
    closePermissionHelper(): void;
    onSuspend(callback: () => void): () => void;
    onResume(callback: () => void): () => void;
    /** 原生应用菜单动作（menu:action 事件）订阅，浏览器预览为空实现。 */
    onMenuAction(callback: (action: string) => void): () => void;
    /** 主进程退出前请求冲刷编辑与逐字稿；回调收到握手 token。 */
    onFlushBeforeQuit(callback: (token: string) => void): () => void;
    /** 冲刷完成后回执，主进程收到后才真正 app.exit()。 */
    notifyFlushComplete(token: string): void;
  };
  /** 存储空间：占用统计与安全清理（录音、会议目录、模型均移到废纸篓）。 */
  storage: {
    usage(): Promise<StorageReport>;
    trashMeetingAudio(meetingId: string): Promise<StorageCleanupResult>;
    /** 不传 id 即清空全部「最近删除」。 */
    purgeDeleted(meetingIds?: string[] | null): Promise<StorageCleanupResult & { purged: number; failed: number }>;
    clearCache(): Promise<StorageCleanupResult>;
    trashModel(modelPath: string): Promise<StorageCleanupResult>;
    deleteOllamaModel(profileId: string, modelName: string): Promise<StorageCleanupResult>;
  };
  /** 窗口：迷你录音窗开关与状态同步。 */
  window: {
    toggleMini(enabled: boolean): Promise<boolean>;
    onMiniChanged(callback: (enabled: boolean) => void): () => void;
  };
}

// 把可选的 meetingAPI 声明到全局 Window 上：Electron 中由 preload 注入；浏览器中保持 undefined，api.ts 据此切换兜底实现。
declare global {
  interface Window {
    meetingAPI?: MeetingAPI;
  }
}
