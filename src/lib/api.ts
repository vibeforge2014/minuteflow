/**
 * 后端桥接层：按运行环境切换 MeetingAPI 的真实实现。
 * Electron 中 preload 已把 IPC 代理挂到 window.meetingAPI，直接使用（本地磁盘/主进程能力）；
 * 纯浏览器/演示模式下回落到下面的 browserApi——用 localStorage 持久化会议/档案/偏好，
 * 转写与总结返回占位结果，仅供 UI 预览，不产生真实模型调用。
 *
 * 所属层：渲染层桥接（环境探测 + 浏览器兜底实现）。
 * 主要导出：api（当前生效的 MeetingAPI 实例）、isElectronRuntime（是否 Electron 环境）。
 */
import { DIARIZATION_SETUP_MODELS, DIARIZATION_TURN_MODEL } from "./diarization-setup";
import { LOCAL_ASR_SETUP_MODELS } from "./local-asr-setup";
import { demoMeetings } from "../data/demo";
import type { CreateMeetingInput, DownloadableModel, ImportCandidate, ImportJob, Meeting, MeetingAPI, MeetingPreferences, MeetingSummary, MeetingTopic, ModelProfile, SpeakerActivity, StorageReport, SummaryRevision, VocabularyEntry } from "../types";
import { browserPages, pagesOfMeeting } from "./browser-pages";
import { simplifyChinese, simplifySummary } from "./chinese";
import { openItemsOf } from "../../shared/carried-over.mjs";
import { markdown } from "../../shared/export-formatters.mjs";
import { buildChatLines, buildChatSources, questionTerms, recentLines, scoreTexts } from "../../shared/meeting-chat.mjs";
import { filterAndRankMeetings } from "../../shared/meeting-search.mjs";
import { SUMMARY_REVISION_LIMIT, revisionToKeep } from "../../shared/summary-revisions.mjs";

// —— 浏览器兜底实现的 localStorage 键位与内存事件总线 ——
const storageKey = "meeting-assistant-demo-state-v5";
const profileKey = "meeting-assistant-demo-profiles-v1";
const preferencesKey = "meeting-assistant-demo-preferences-v1";
const importJobsKey = "meeting-assistant-demo-import-jobs-v1";
const voiceprintsKey = "meeting-assistant-demo-voiceprints-v1";
const vocabularyKey = "minuteflow:vocabulary:v1";
const assistantKey = "minuteflow:assistant-access:v1";
const revisionsKey = "minuteflow:summary-revisions:v1";
const loadBrowserRevisions = (): Record<string, SummaryRevision[]> => JSON.parse(localStorage.getItem(revisionsKey) || "{}");
type StoredVocabularyEntry = VocabularyEntry & { active: boolean };
const loadBrowserVocabulary = (): StoredVocabularyEntry[] => JSON.parse(localStorage.getItem(vocabularyKey) || "[]");
// 浏览器端没有主进程推送，用内存监听器集合模拟 imports.onJobUpdated 事件流。
const importListeners = new Set<(job: ImportJob) => void>();
const PREVIEW_LINE = "浏览器预览未连接转录模型，Electron 运行时会处理真实音频。";
/** 浏览器预览里谁从几点说到几点，每 20 秒重复一轮：含一次抢话和一声短应答。 */
const PREVIEW_ROUND_MS = 20_000;
const PREVIEW_TURNS: [string, number, number][] = [
  ["voice-1", 300, 5_200], ["voice-2", 6_000, 10_400], ["voice-1", 9_600, 10_800],
  ["voice-3", 11_600, 16_000], ["voice-2", 16_600, 17_100], ["voice-1", 17_600, 19_600]
];
const previewSpeakers = { throughMs: 0, names: {} as Record<string, string> };

function previewTurns(fromMs: number, toMs: number) {
  const turns = [];
  for (let round = Math.floor(fromMs / PREVIEW_ROUND_MS); round * PREVIEW_ROUND_MS < toMs; round += 1) {
    for (const [id, start, end] of PREVIEW_TURNS) {
      const startMs = Math.max(fromMs, round * PREVIEW_ROUND_MS + start);
      const endMs = Math.min(toMs, round * PREVIEW_ROUND_MS + end);
      if (endMs - startMs >= 80) turns.push({ id, startMs, endMs });
    }
  }
  return turns;
}
const defaultPreferences: MeetingPreferences = {
  summaryIntervalSeconds: 60,
  appearance: "system",
  summaryCadenceVersion: 1,
  defaultMode: "online",
  glossary: [],
  hotwordDomains: [],
  audioEnhancement: true,
  silenceSkip: true,
  livePreview: true,
  postMeetingRefine: true,
  vocabularyLearning: true,
  libraryChatConsent: [],
  imageReadingConsent: [],
  retentionDays: null,
  onboardingCompleted: false,
  systemPermissionsCompleted: false,
  permissionsVersion: 0,
  permissionSetupResume: false,
  modelDownloadSourceKind: "official",
  modelDownloadCustomBase: "",
  processingQuality: "standard",
  correctionProfileId: "",
  reviewProfileId: "",
  liveProfileId: "",
  autoDownloadUpdates: true,
  lastLaunchedVersion: ""
};

/**
 * 浏览器预览与桌面端保持相同的模型目录；预览只展示，真实下载由 Electron 主进程执行。
 * 三组：multilingual 多语言推荐 / quantized 轻量量化 / english 英文专用（体积与桌面端 catalog 一致）。
 */
const browserWhisperCatalog: DownloadableModel[] = [
  ["ggml-tiny", "Whisper Tiny（GGML）", "最快、占用最低，适合快速草稿和低配置设备。", 77_691_713, "ggml-tiny.bin", "multilingual"],
  ["ggml-base", "Whisper Base（GGML）", "轻量日常转写，速度和准确率优于 Tiny。", 147_951_465, "ggml-base.bin", "multilingual"],
  ["ggml-small", "Whisper Small（GGML）", "中英混合表现均衡，推荐大多数会议使用。", 487_601_967, "ggml-small.bin", "multilingual"],
  ["ggml-medium", "Whisper Medium（GGML）", "更重视中文和复杂音频准确率，推荐 16GB 内存。", 1_533_763_059, "ggml-medium.bin", "multilingual"],
  ["ggml-large-v3-turbo-q5_0", "Whisper Large v3 Turbo Q5（GGML）", "Turbo 的 5-bit 量化版，约 0.55GB，中低配设备的准确率优选。", 574_041_195, "ggml-large-v3-turbo-q5_0.bin", "multilingual"],
  ["ggml-large-v3-turbo", "Whisper Large v3 Turbo（GGML）", "高准确率与速度兼顾，适合性能较好的新款电脑。", 1_624_555_275, "ggml-large-v3-turbo.bin", "multilingual"],
  ["ggml-large-v3", "Whisper Large v3（GGML）", "最高准确率，下载和运行占用较高，推荐 24GB 以上内存。", 3_095_033_483, "ggml-large-v3.bin", "multilingual"],
  ["ggml-medium-q5_0", "Whisper Medium Q5（GGML）", "Medium 的 5-bit 量化版，约 0.52GB，存储紧张时的中文优选。", 539_212_467, "ggml-medium-q5_0.bin", "quantized"],
  ["ggml-medium-q8_0", "Whisper Medium Q8（GGML）", "Medium 的 8-bit 量化版，约 0.8GB，接近原版准确率。", 823_369_779, "ggml-medium-q8_0.bin", "quantized"],
  ["ggml-large-v3-q5_0", "Whisper Large v3 Q5（GGML）", "Large v3 的 5-bit 量化版，约 1GB，以更小体积获得旗舰准确率。", 1_081_140_203, "ggml-large-v3-q5_0.bin", "quantized"],
  ["ggml-large-v3-turbo-q8_0", "Whisper Large v3 Turbo Q8（GGML）", "Turbo 的 8-bit 量化版，约 0.86GB，速度与准确率更均衡。", 874_188_075, "ggml-large-v3-turbo-q8_0.bin", "quantized"],
  ["ggml-tiny.en", "Whisper Tiny.en（GGML）", "仅英文。占用最低的英文会议速记。", 77_704_715, "ggml-tiny.en.bin", "english"],
  ["ggml-base.en", "Whisper Base.en（GGML）", "仅英文。轻量英文转写，速度和准确率优于 Tiny.en。", 147_964_211, "ggml-base.en.bin", "english"],
  ["ggml-small.en", "Whisper Small.en（GGML）", "仅英文。英文会议的均衡之选。", 487_614_201, "ggml-small.en.bin", "english"],
  ["ggml-medium.en", "Whisper Medium.en（GGML）", "仅英文。复杂英文音频的准确率优选。", 1_533_774_781, "ggml-medium.en.bin", "english"]
].map(([id, name, description, sizeBytes, fileName, group]) => ({
  id: id as string,
  name: name as string,
  description: description as string,
  engine: "whisper-cpp" as const,
  format: "GGML",
  group: group as "multilingual" | "quantized" | "english",
  sizeBytes: sizeBytes as number,
  fileName: fileName as string,
  source: "ggerganov/whisper.cpp",
  license: "MIT",
  installed: false
}));

const browserModelCatalog: DownloadableModel[] = [
  ...browserWhisperCatalog,
  // ASR bundle 目录与 Electron 共享同一份 JSON（shared/local-asr-models.json），
  // 预览只展示：下载/扫描/启用等本机动作由 Electron 主进程执行。
  ...LOCAL_ASR_SETUP_MODELS,
  ...DIARIZATION_SETUP_MODELS,
  DIARIZATION_TURN_MODEL
];

// 深拷贝：把演示数据克隆后再返回，避免调用方修改直接污染模块内的 demoMeetings 常量。
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 读取 localStorage 中的会议列表；首次访问时写入演示数据，损坏时回落到演示数据。 */
function loadBrowserMeetings(): Meeting[] {
  const stored = localStorage.getItem(storageKey);
  if (!stored) {
    localStorage.setItem(storageKey, JSON.stringify(demoMeetings));
    return clone(demoMeetings).map(normalizeBrowserMeetingAiText);
  }
  try {
    return (JSON.parse(stored) as Meeting[]).map(normalizeBrowserMeetingAiText);
  } catch {
    return clone(demoMeetings).map(normalizeBrowserMeetingAiText);
  }
}

function normalizeBrowserMeetingAiText(meeting: Meeting): Meeting {
  return {
    ...meeting,
    transcript: meeting.transcript.map((segment) => ({ ...segment, text: simplifyChinese(segment.text) })),
    summary: simplifySummary(meeting.summary)
  };
}

/** 把会议列表整体写回 localStorage（浏览器端的“持久化”）。 */
function saveBrowserMeetings(meetings: Meeting[]) {
  localStorage.setItem(storageKey, JSON.stringify(meetings.map(normalizeBrowserMeetingAiText)));
}

const topicsStorageKey = "minuteflow:topics:v1";
const demoTopics: MeetingTopic[] = [
  { id: "topic-product", name: "产品迭代", color: "coral", createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z" },
  { id: "topic-design", name: "体验评审", color: "sky", createdAt: "2026-12-02T09:00:00.000Z", updatedAt: "2026-12-02T09:00:00.000Z" }
];

function loadBrowserTopics(): MeetingTopic[] {
  const stored = localStorage.getItem(topicsStorageKey);
  if (!stored) {
    localStorage.setItem(topicsStorageKey, JSON.stringify(demoTopics));
    return clone(demoTopics);
  }
  try {
    return JSON.parse(stored) as MeetingTopic[];
  } catch {
    return clone(demoTopics);
  }
}

function saveBrowserTopics(topics: MeetingTopic[]) {
  localStorage.setItem(topicsStorageKey, JSON.stringify(topics));
}

/** 把浏览器 File 转成导入候选描述（浏览器端无法读绝对路径，用文件名代替 sourcePath）。 */
const describeBrowserFiles = (files: File[]): ImportCandidate[] => files.map((file) => {
  const extension = file.name.split(".").pop()?.toUpperCase() || "AUDIO";
  return {
    sourcePath: file.name,
    name: file.name,
    title: file.name.replace(/\.[^.]+$/, ""),
    extension,
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    lastModifiedAt: new Date(file.lastModified).toISOString()
  };
});

function loadBrowserImportJobs(): ImportJob[] {
  return JSON.parse(localStorage.getItem(importJobsKey) || "[]") as ImportJob[];
}

/** 保存一个导入任务：按 id 去重后写回 localStorage，并同步广播给所有 onJobUpdated 监听器。 */
function saveBrowserImportJob(job: ImportJob) {
  const jobs = [job, ...loadBrowserImportJobs().filter((item) => item.id !== job.id)];
  localStorage.setItem(importJobsKey, JSON.stringify(jobs));
  importListeners.forEach((listener) => listener(job));
}

/**
 * 浏览器/演示模式的 MeetingAPI 兜底实现：接口签名与 Electron preload 桥完全一致。
 * 数据落在 localStorage；文件/录音/下载等本地能力要么用 <input> 模拟，要么直接抛出引导用户回到桌面端。
 */
/**
 * 浏览器预览用的存储空间数据：按演示会议生成录音体积，清理操作只改这份内存数据。
 */
let demoStorage: StorageReport | null = null;
function demoStorageReport(): StorageReport {
  if (demoStorage) return demoStorage;
  const mb = 1024 * 1024;
  const meetings = demoMeetings.map((meeting, index) => ({
    id: meeting.id,
    title: meeting.title,
    scheduledAt: meeting.scheduledAt,
    status: meeting.status,
    audioBytes: Math.round((meeting.durationSeconds || 1800) * 24_000 * (index % 3 === 0 ? 2 : 1)),
    pageBytes: index === 1 ? 420_000 : 0,
    textBytes: 40_000 + index * 9_000,
    busy: false
  }));
  meetings.push({ id: "demo-deleted-1", title: "旧版周会草稿", scheduledAt: "2026-10-08T02:00:00.000Z", status: "complete", deletedAt: "2026-12-01T08:00:00.000Z", audioBytes: 86 * mb, pageBytes: 0, textBytes: 32_000, busy: false } as typeof meetings[number]);
  meetings.push({ id: "demo-deleted-2", title: "供应商电话（重复）", scheduledAt: "2026-11-20T06:30:00.000Z", status: "complete", deletedAt: "2026-12-12T08:00:00.000Z", audioBytes: 41 * mb, pageBytes: 0, textBytes: 18_000, busy: false } as typeof meetings[number]);
  demoStorage = {
    generatedAt: new Date().toISOString(),
    totalBytes: 0,
    databaseBytes: 18 * mb,
    meetings,
    models: [
      { path: "/demo/models/whisper/ggml-large-v3-turbo.bin", name: "Whisper Large v3 Turbo（GGML）", kind: "whisper", sizeBytes: 1_624_555_275, usedBy: ["会后精修"], downloading: false },
      { path: "/demo/models/asr/paraformer-zh-2023-09-14-int8", name: "Paraformer（中文 / 英文 · int8）", kind: "asr", sizeBytes: 232 * mb, usedBy: ["FunASR"], downloading: false },
      { path: "/demo/models/whisper/ggml-small.bin", name: "Whisper Small（GGML）", kind: "whisper", sizeBytes: 487_601_967, usedBy: [], downloading: false },
      { path: "/demo/models/whisper/3dspeaker.onnx", name: "声纹识别模型（3D-Speaker 中文）", kind: "diarization", sizeBytes: 71_441_526, usedBy: ["说话人分离"], downloading: false },
      { path: "/demo/models/whisper/pyannote.onnx", name: "说话人分离模型（Pyannote）", kind: "diarization", sizeBytes: 1_540_506, usedBy: ["说话人分离"], downloading: false }
    ],
    ollama: [
      { profileId: "demo-ollama", name: "qwen3:8b", sizeBytes: 5_225_377_536, usedBy: ["本机 Ollama"], removable: true },
      { profileId: "demo-ollama", name: "llama3.2:3b", sizeBytes: 2_019_393_189, usedBy: [], removable: true }
    ],
    cache: {
      parts: [
        { key: "temp", sizeBytes: 64 * mb },
        { key: "orphans", sizeBytes: 0 },
        { key: "updates", sizeBytes: 212 * mb },
        { key: "logs", sizeBytes: 3 * mb },
        { key: "browser", sizeBytes: 12 * mb }
      ],
      blockedReason: null
    }
  };
  return demoStorage;
}

function demoStorageSnapshot(): StorageReport {
  const report = demoStorageReport();
  report.totalBytes = report.databaseBytes
    + report.meetings.reduce((sum, item) => sum + item.audioBytes + (item.pageBytes ?? 0), 0)
    + report.models.reduce((sum, item) => sum + item.sizeBytes, 0)
    + report.cache.parts.reduce((sum, item) => sum + item.sizeBytes, 0);
  return structuredClone(report);
}

const demoStorageApi: MeetingAPI["storage"] = {
  async usage() {
    await new Promise((resolve) => setTimeout(resolve, 260));
    return demoStorageSnapshot();
  },
  async trashMeetingAudio(meetingId) {
    const meeting = demoStorageReport().meetings.find((item) => item.id === meetingId);
    const freedBytes = meeting?.audioBytes ?? 0;
    if (meeting) meeting.audioBytes = 0;
    return { freedBytes };
  },
  async purgeDeleted(meetingIds) {
    const report = demoStorageReport();
    const targets = report.meetings.filter((item) => item.deletedAt && (!meetingIds || meetingIds.includes(item.id)));
    report.meetings = report.meetings.filter((item) => !targets.includes(item));
    return { purged: targets.length, failed: 0, freedBytes: targets.reduce((sum, item) => sum + item.audioBytes, 0) };
  },
  async clearCache() {
    const report = demoStorageReport();
    const freedBytes = report.cache.parts.reduce((sum, item) => sum + item.sizeBytes, 0);
    report.cache.parts = report.cache.parts.map((item) => ({ ...item, sizeBytes: 0 }));
    return { freedBytes };
  },
  async trashModel(modelPath) {
    const report = demoStorageReport();
    const model = report.models.find((item) => item.path === modelPath);
    if (model?.usedBy.length) throw new Error(`「${model.usedBy.join("、")}」正在使用这个模型，请先更换模型。`);
    report.models = report.models.filter((item) => item.path !== modelPath);
    return { freedBytes: model?.sizeBytes ?? 0 };
  },
  async deleteOllamaModel(_profileId, modelName) {
    const report = demoStorageReport();
    const model = report.ollama.find((item) => item.name === modelName);
    report.ollama = report.ollama.filter((item) => item.name !== modelName);
    return { freedBytes: model?.sizeBytes ?? 0 };
  }
};

const browserApi: MeetingAPI = {
  pages: browserPages,
  meetings: {
    async list(query = "", includeDeleted = false) {
      const visible = loadBrowserMeetings().filter((meeting) => includeDeleted || !meeting.deletedAt);
      if (!query.trim()) return filterAndRankMeetings(visible, query);
      const found = filterAndRankMeetings(visible.map((meeting) => ({ ...meeting, pages: pagesOfMeeting(meeting.id) })), query);
      return found.map((hit) => visible.find((meeting) => meeting.id === hit.id)!);
    },
    async get(id) {
      return loadBrowserMeetings().find((meeting) => meeting.id === id) ?? null;
    },
    async create(input: CreateMeetingInput) {
      const meeting: Meeting = {
        id: crypto.randomUUID(),
        title: input.title || "未命名会议",
        scheduledAt: input.scheduledAt || new Date().toISOString(),
        durationSeconds: 0,
        status: "draft",
        mode: input.mode,
        favorite: false,
        topicId: input.topicId ?? null,
        participants: input.participants,
        tags: input.tags ?? [],
        goals: input.goals,
        notes: [],
        notesMarkdown: "",
        summary: {
          topics: [], keyPoints: [], decisions: [], actionItems: [],
          openQuestions: [], risks: [], nextSteps: [], stale: false
        },
        transcript: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      saveBrowserMeetings([meeting, ...loadBrowserMeetings()]);
      return meeting;
    },
    async save(meeting) {
      const meetings = loadBrowserMeetings();
      const kept = revisionToKeep(meetings.find((item) => item.id === meeting.id), meeting);
      if (kept) {
        const all = loadBrowserRevisions();
        all[meeting.id] = [{ id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...kept }, ...(all[meeting.id] ?? [])]
          .slice(0, SUMMARY_REVISION_LIMIT);
        localStorage.setItem(revisionsKey, JSON.stringify(all));
      }
      const next = meetings.some((item) => item.id === meeting.id)
        ? meetings.map((item) => item.id === meeting.id ? meeting : item)
        : [meeting, ...meetings];
      saveBrowserMeetings(next);
      return meeting;
    },
    async delete(id) {
      const meetings = loadBrowserMeetings().map((meeting) =>
        meeting.id === id ? { ...meeting, deletedAt: new Date().toISOString() } : meeting);
      saveBrowserMeetings(meetings);
      return true;
    },
    async restore(id) {
      const meetings = loadBrowserMeetings();
      const meeting = meetings.find((item) => item.id === id);
      if (!meeting) throw new Error("会议不存在");
      const restored = { ...meeting, deletedAt: undefined };
      saveBrowserMeetings(meetings.map((item) => item.id === id ? restored : item));
      return restored;
    },
    async setTopic(id, topicId) {
      const meetings = loadBrowserMeetings();
      const meeting = meetings.find((item) => item.id === id);
      if (!meeting) throw new Error("会议不存在");
      const updated: Meeting = { ...meeting, topicId: topicId ?? undefined, updatedAt: new Date().toISOString() };
      saveBrowserMeetings(meetings.map((item) => item.id === id ? updated : item));
      return updated;
    },
    async openItems(id) {
      const meetings = loadBrowserMeetings();
      const current = meetings.find((item) => item.id === id);
      const previous = current?.topicId && meetings
        .filter((item) => item.topicId === current.topicId && item.id !== id && !item.deletedAt && item.scheduledAt < current.scheduledAt && item.summary.keyPoints.length > 0)
        .sort((left, right) => right.scheduledAt.localeCompare(left.scheduledAt))[0];
      const items = previous ? openItemsOf(previous) : [];
      return previous && items.length ? { from: { id: previous.id, title: previous.title, scheduledAt: previous.scheduledAt }, items } : null;
    }
  },
  topics: {
    async list() {
      return loadBrowserTopics();
    },
    async create(input) {
      const name = input.name.trim().slice(0, 32);
      if (!name) throw new Error("请输入主题名称。");
      const now = new Date().toISOString();
      const topic: MeetingTopic = {
        id: crypto.randomUUID(),
        name,
        color: input.color ?? "coral",
        createdAt: now,
        updatedAt: now
      };
      saveBrowserTopics([...loadBrowserTopics(), topic]);
      return topic;
    },
    async update(id, input) {
      const topics = loadBrowserTopics();
      const existing = topics.find((item) => item.id === id);
      if (!existing) throw new Error("主题不存在。");
      const updated: MeetingTopic = {
        ...existing,
        ...(input.name !== undefined ? { name: input.name.trim().slice(0, 32) || existing.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        updatedAt: new Date().toISOString()
      };
      saveBrowserTopics(topics.map((item) => item.id === id ? updated : item));
      return updated;
    },
    async delete(id) {
      saveBrowserTopics(loadBrowserTopics().filter((item) => item.id !== id));
      const meetings = loadBrowserMeetings().map((item) => (item.topicId === id ? { ...item, topicId: undefined } : item));
      saveBrowserMeetings(meetings);
      return true;
    }
  },
  vocabulary: {
    // 浏览器预览没有主进程：规则模块按需加载，与桌面端走同一套判断。
    async learn(payload) {
      const preferences: MeetingPreferences = { ...defaultPreferences, ...JSON.parse(localStorage.getItem(preferencesKey) || "{}") };
      const meeting = loadBrowserMeetings().find((item) => item.id === payload.meetingId);
      if (!meeting || preferences.vocabularyLearning === false) return { learned: [] };
      const rules = await import("../../electron/services/vocabulary-learning.mjs");
      const topicId = meeting.topicId ?? null;
      const pairs = payload.source === "edit"
        ? rules.extractCorrectionPairs(payload.before, payload.after, {
            knownTerms: [...meeting.participants, ...meeting.transcript.map((segment) => segment.speakerName)]
          })
        : [{ wrong: payload.source === "speaker" ? "" : payload.wrong, right: payload.right }];
      const observations = pairs.map(rules.qualifyCorrection).filter((item) => item !== null);
      const all = loadBrowserVocabulary();
      const inScope = all.filter((entry) => entry.topicId === topicId);
      const result = rules.applyObservations(inScope, observations, {
        explicit: payload.source === "replace-all" || payload.source === "speaker"
      });
      const updatedAt = new Date().toISOString();
      const stamp = (entry: (typeof result.entries)[number]): StoredVocabularyEntry => ({
        id: "id" in entry ? entry.id : crypto.randomUUID(), topicId, term: entry.term, wrong: entry.wrong,
        count: entry.count, active: entry.active, updatedAt
      });
      const next = result.entries.map(stamp);
      localStorage.setItem(vocabularyKey, JSON.stringify([...all.filter((entry) => entry.topicId !== topicId), ...next]));
      return { learned: next.filter((entry) => result.learned.some((item) => item.term === entry.term && item.wrong === entry.wrong)) };
    },
    async list(topicId) {
      return loadBrowserVocabulary().filter((entry) => entry.active && entry.topicId === (topicId ?? null))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    },
    async counts() {
      const totals = new Map<string | null, number>();
      for (const entry of loadBrowserVocabulary()) if (entry.active) totals.set(entry.topicId, (totals.get(entry.topicId) ?? 0) + 1);
      return [...totals].map(([topicId, count]) => ({ topicId, count }));
    },
    async forget(ids) {
      // 与桌面端一致：同一个词在该主题下的全部记录一起忘掉。
      const all = loadBrowserVocabulary();
      const targets = all.filter((entry) => ids.includes(entry.id));
      const next = all.filter((entry) => !targets.some((target) => target.topicId === entry.topicId && target.term === entry.term));
      localStorage.setItem(vocabularyKey, JSON.stringify(next));
      return new Set(targets.map((target) => `${target.topicId}\u0000${target.term}`)).size;
    }
  },
  voiceprints: {
    async list() {
      return JSON.parse(localStorage.getItem(voiceprintsKey) || "[]");
    },
    async enroll(payload) {
      const people = JSON.parse(localStorage.getItem(voiceprintsKey) || "[]") as Array<{
        name: string; sampleCount: number; updatedAt: string;
      }>;
      const existing = people.find((person) => person.name === payload.name);
      const learned = {
        name: payload.name,
        sampleCount: (existing?.sampleCount ?? 0) + 1,
        updatedAt: new Date().toISOString()
      };
      localStorage.setItem(voiceprintsKey, JSON.stringify([
        learned,
        ...people.filter((person) => person.name !== payload.name)
      ]));
      return { learned: true, name: learned.name, sampleCount: learned.sampleCount };
    },
    async rename(fromName, toName) {
      const people = JSON.parse(localStorage.getItem(voiceprintsKey) || "[]") as Array<{
        name: string; sampleCount: number; updatedAt: string;
      }>;
      const renamed = people.find((person) => person.name === fromName);
      if (!renamed) return { renamed: 0, sampleCount: 0 };
      const merged = people.filter((person) => person.name !== fromName && person.name !== toName);
      const sampleCount = renamed.sampleCount
        + (people.find((person) => person.name === toName)?.sampleCount ?? 0);
      merged.unshift({ name: toName, sampleCount, updatedAt: new Date().toISOString() });
      localStorage.setItem(voiceprintsKey, JSON.stringify(merged));
      return { renamed: 1, sampleCount };
    },
    async forget(name) {
      const people = JSON.parse(localStorage.getItem(voiceprintsKey) || "[]") as Array<{ name: string }>;
      const next = people.filter((person) => person.name !== name);
      localStorage.setItem(voiceprintsKey, JSON.stringify(next));
      return { deleted: people.length - next.length };
    }
  },
  recordings: {
    // 浏览器端没有主进程会话，仅返回占位会话 id；append/stop 全部直接成功，stop 无产物文件。
    async start() {
      return { sessionId: crypto.randomUUID(), startedAt: Date.now() };
    },
    async append() {
      return { ok: true };
    },
    async stop() {
      return {};
    },
    async abort() {
      return { ok: true };
    },
    async open() {
      throw new Error("浏览器预览无法打开本地录音。");
    },
    async assets() { return []; },
    async waveform() { return null; },
    onWriteError() { return () => {}; },
    async refineStatus() { return null; },
    onRefineState() { return () => {}; },
    onAssetsUpdated() { return () => {}; }
  },
  transcription: {
    async startPreview() {
      return { available: true };
    },
    // 模拟边说边出字：每秒约 4 个字，最后两个字先认错，再听一秒改对。
    async preview({ samples }) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      const text = PREVIEW_LINE.slice(0, Math.floor((samples.length / 16_000) * 4));
      return { text: text.length > 4 && text.length < PREVIEW_LINE.length ? `${text.slice(0, -2)}的是` : text };
    },
    async startSpeakers() {
      previewSpeakers.throughMs = 0;
      return { available: true };
    },
    // 模拟分清谁在说话：按固定的轮流，每攒满约 2 秒声音给一次判断。
    async pushSpeakers({ meetingId, samples, atMs }) {
      const endMs = atMs + samples.length / 16;
      if (endMs - previewSpeakers.throughMs < 2_000) return { active: true };
      const throughMs = Math.floor(endMs / 80) * 80;
      const turns = previewTurns(previewSpeakers.throughMs, throughMs);
      previewSpeakers.throughMs = throughMs;
      const people = [...new Set(PREVIEW_TURNS.filter(([, from]) => from < throughMs).map(([id]) => id))].sort()
        .map((id, _, all) => ({ id, name: previewSpeakers.names[id] ?? (all.length === 1 ? "我" : `发言人${id.slice(-1)}`) }));
      setTimeout(() => window.dispatchEvent(new CustomEvent("preview-speakers", { detail: { meetingId, track: "microphone", throughMs, people, turns } })), 200);
      return { active: true };
    },
    async nameSpeaker({ speakerId, name }) {
      previewSpeakers.names[speakerId] = name;
    },
    onSpeakerActivity(callback) {
      const listener = (event: Event) => callback((event as CustomEvent<SpeakerActivity>).detail);
      window.addEventListener("preview-speakers", listener);
      return () => window.removeEventListener("preview-speakers", listener);
    },
    // 模拟 700ms 转写延迟后返回原子片段：本地麦克风轨记为“我”，其余记为远端发言人。
    async processChunk(payload) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const spoken = payload.track === "microphone" ? previewTurns(payload.startMs, payload.endMs) : [];
      if (spoken.length) {
        return {
          segments: spoken.map((turn) => {
            const short = turn.endMs - turn.startMs < 700;
            return {
              id: `preview-${payload.startMs}-${turn.startMs}`,
              startMs: turn.startMs,
              endMs: turn.endMs,
              speakerId: short ? "unsure" : turn.id,
              speakerName: short ? "不确定" : previewSpeakers.names[turn.id] ?? `发言人${turn.id.slice(-1)}`,
              text: short ? "好，我来。" : PREVIEW_LINE,
              status: "final" as const,
              track: payload.track
            };
          })
        };
      }
      return {
        segments: [{
          id: `preview-${payload.track}-${payload.startMs}`,
          startMs: payload.startMs,
          endMs: payload.endMs,
          speakerId: payload.track === "microphone" ? "me" : "remote",
          speakerName: payload.track === "microphone" ? "我" : "远端发言人",
          text: PREVIEW_LINE,
          status: "final",
          track: payload.track
        }]
      };
    },
    async correct() {
      throw new Error("请在桌面版配置 AI 总结模型后执行转写校对。");
    },
    async retranscribeSegment() {
      throw new Error("请在桌面版对已归档录音执行单段局部重识别。");
    }
  },
  summary: {
    // 模拟 900ms 生成延迟后返回本地拼装的伪纪要。
    async generate() {
      throw new Error("请在桌面版配置 AI 总结模型后生成纪要。");
    },
    async refineKeyPoints() {
      throw new Error("请在桌面版配置 AI 总结模型后提炼关键结论。");
    },
    async generateVisual() {
      throw new Error("请在桌面版配置 AI 总结模型后生成视觉纪要。");
    },
    async regenerateSection() {
      throw new Error("请在桌面版配置 AI 总结模型后重新生成章节。");
    },
    async edit() {
      throw new Error("请在桌面版配置 AI 总结模型后修改纪要。");
    },
    async rephrase() {
      throw new Error("请在桌面版配置 AI 总结模型后换说法。");
    },
    async revisions(meetingId) {
      return loadBrowserRevisions()[meetingId] ?? [];
    },
    async cancel() {
      return { ok: true };
    }
  },
  chat: {
    // 浏览器预览没有真实模型：从传入的纪要上下文拼一个占位回答（含示例思考过程），
    // 并按小块模拟流式输出（先思考、后正文），让对话框可演示真实节奏。
    async send(question, _history, context, onDelta, profileId) {
      const spoken = buildChatLines(context.transcript);
      const points = context.recent ? [] : context.summary.keyPoints.slice(0, 3);
      const lines = ["**（浏览器预览模式，未调用真实模型）**", "", `关于「${question}」：`];
      if (points.length) {
        lines.push(...points.map((point) => `- ${point}`));
      } else if (!context.recent) {
        lines.push("- 这场会议还没有生成纪要，先在中央文档生成后再提问效果更好。");
      }
      const quoted = context.recent ? recentLines(spoken, context.recent).slice(-4) : spoken.slice(0, 2);
      lines.push(...quoted.map((line) => `- ${line.speaker}：${line.raw.slice(0, 40)} [${line.label}]`));
      if (!context.recent) lines.push(`- 会议共有 ${context.participants.length} 位参与者，转写${quoted.length ? "已就绪" : "暂无"}。`);
      const answer = lines.join("\n");
      const reasoning = `（示例思考过程）用户问的是“${question}”。先查会议纪要的结论与行动项，再核对转写里有没有对应发言，最后用简短的列表组织答案，会议中没有提到的信息要说明。`;
      const stream = async (text: string, field: "content" | "reasoning", size: number, gapMs: number) => {
        for (let index = 0; index < text.length; index += size) {
          const chunk = text.slice(index, index + size);
          onDelta?.(field === "reasoning" ? { reasoning: chunk } : { content: chunk });
          await new Promise((resolve) => setTimeout(resolve, gapMs));
        }
      };
      // 到达节奏对标真实 API（约 50 字/秒）：先思考、后正文，演示观感与真实使用一致。
      await stream(reasoning, "reasoning", 4, 70);
      await stream(answer, "content", 3, 65);
      const profileName = profileId
        ? (JSON.parse(localStorage.getItem(profileKey) || "[]") as ModelProfile[]).find((item) => item.id === profileId)?.name
        : undefined;
      const total = spoken.length;
      return { answer, reasoning, reading: { included: total, total, partial: false }, profileName: profileName ?? "浏览器预览" };
    },
    // 预览版的跨会议问答：在示例会议里按关键词挑几场，照真实节奏给出查找、阅读和引用。
    async askLibrary({ question, scope }, onDelta) {
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const inScope = (JSON.parse(localStorage.getItem(storageKey) || "null") as Meeting[] | null ?? demoMeetings)
        .filter((meeting) => !meeting.deletedAt && (scope.kind === "all" || meeting.topicId === scope.topicId));
      if (!inScope.length) throw new Error(scope.kind === "all" ? "会议库里还没有会议。" : "这个主题下还没有会议。");
      const terms = questionTerms(question);
      const scores = scoreTexts(inScope.map((meeting) => [meeting.title, ...meeting.transcript.map((segment) => segment.text)].join(" ")), terms);
      const ranked = inScope.map((meeting, index) => ({ meeting, score: scores[index] })).sort((left, right) => right.score - left.score).slice(0, 4);
      onDelta({ activity: `正在查找「${question.slice(0, 24)}」` });
      await wait(700);
      const read: Array<{ id: string; title: string; scheduledAt: string }> = [];
      const answer = ["**（浏览器预览模式，未调用真实模型）**", ""];
      const sources: ReturnType<typeof buildChatSources> = {};
      for (const [index, { meeting }] of ranked.entries()) {
        read.push({ id: meeting.id, title: meeting.title, scheduledAt: meeting.scheduledAt });
        onDelta({ activity: `正在读《${meeting.title}》`, meetings: [...read] });
        await wait(650);
        const lines = buildChatLines(meeting.transcript, `M${index + 1}-`);
        const lineScores = scoreTexts(lines.map((line) => line.raw), terms);
        const best = lines[lineScores.indexOf(Math.max(...lineScores))];
        if (index > 1 || !best) continue;
        Object.assign(sources, { [best.label]: buildChatSources([best], { meetingId: meeting.id, meetingTitle: meeting.title, meetingDate: meeting.scheduledAt })[best.label] });
        answer.push(`- ${meeting.title}：${best.raw.slice(0, 40)} [${best.label}]`);
      }
      onDelta({ sources });
      const text = answer.join("\n");
      for (let index = 0; index < text.length; index += 3) {
        onDelta({ content: text.slice(index, index + 3) });
        await wait(40);
      }
      return { answer: text, sources, meetings: read, partial: false, profileName: "浏览器预览" };
    },
    // 浏览器预览没有真实流可中止：返回 false，界面按「已停止」收尾即可。
    async cancel() { return { cancelled: false }; }
  },
  models: {
    // 档案读写同样落在 localStorage；test 仅模拟 500ms 后返回成功。
    async list() {
      return JSON.parse(localStorage.getItem(profileKey) || "[]") as ModelProfile[];
    },
    async save(profile, apiKey) {
      const profiles = JSON.parse(localStorage.getItem(profileKey) || "[]") as ModelProfile[];
      const saved = { ...profile, enabled: true, id: profile.id || crypto.randomUUID(), secretId: apiKey?.trim() ? (profile.secretId || `preview-secret-${crypto.randomUUID()}`) : profile.secretId };
      // 浏览器预览与主进程同语义：同类还没有默认档时保存即默认，同类互不停用。
      const hasOtherDefault = profiles.some((item) => item.id !== saved.id && item.kind === saved.kind && item.isDefault);
      saved.isDefault = profile.isDefault === true || !hasOtherDefault;
      const next = profiles.some((item) => item.id === saved.id)
        ? profiles.map((item) => item.id === saved.id ? saved : (item.kind === saved.kind && saved.isDefault ? { ...item, isDefault: false } : item))
        : [...profiles, saved];
      localStorage.setItem(profileKey, JSON.stringify(next));
      return saved;
    },
    async setDefault(kind, id) {
      const profiles = JSON.parse(localStorage.getItem(profileKey) || "[]") as ModelProfile[];
      localStorage.setItem(profileKey, JSON.stringify(
        profiles.map((item) => item.kind === kind ? { ...item, isDefault: item.id === id } : item)
      ));
    },
    async delete(id) {
      const profiles = JSON.parse(localStorage.getItem(profileKey) || "[]") as ModelProfile[];
      const target = profiles.find((item) => item.id === id);
      if (!target) throw new Error("档案不存在，无法删除。");
      let rest = profiles.filter((item) => item.id !== id);
      // 预览与主进程同语义：删掉默认档时，同类剩余第一条补位。
      const successor = target.isDefault ? rest.find((item) => item.kind === target.kind) : undefined;
      if (successor) rest = rest.map((item) => item.id === successor.id ? { ...item, isDefault: true } : item);
      localStorage.setItem(profileKey, JSON.stringify(rest));
      return {
        id,
        kind: target.kind,
        secretId: target.secretId ?? null,
        nextDefaultId: successor?.id ?? null
      };
    },
    async test(profile) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (profile.options.visualSummaryEnabled) {
        return {
          ok: true,
          message: "浏览器预览已模拟通过视觉纪要结构验证；Electron 中会发起真实请求。",
          visualSummaryVerifiedAt: new Date().toISOString(),
          visualSummaryVerifiedFingerprint: JSON.stringify({
            transport: profile.transport,
            baseUrl: profile.baseUrl.trim().replace(/\/+$/, ""),
            model: profile.model.trim(),
            apiFlavor: profile.options.apiFlavor ?? "openai",
            chatEndpoint: profile.options.chatEndpoint ?? ""
          })
        };
      }
      return { ok: true, message: "浏览器预览配置有效；Electron 中会发起真实连接测试。" };
    },
    async listModels(profile) {
      // 预览孪生：返回与该档案预设相称的示例列表（含当前模型），让下拉交互可演示。
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (profile.options.apiFlavor === "anthropic") {
        return { models: ["claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5"] };
      }
      if (profile.options.apiFlavor === "gemini") {
        return { models: ["gemini-3.6-flash", "gemini-3.6-pro", "gemini-3.6-flash-lite"] };
      }
      const seed = profile.model ? [profile.model] : [];
      if (profile.transport === "ollama") {
        // 预览孪生：Ollama 原生 /api/tags 带体积，这里同样返回 sizes 让设置页按内存标注适配。
        const gb = 1024 ** 3;
        return {
          models: [...new Set([...seed, "qwen3.5:9b", "qwen3-vl:4b", "deepseek-r1:8b", "llama3.2:3b"])],
          sizes: { "qwen3.5:9b": 6.1 * gb, "qwen3-vl:4b": 3.1 * gb, "deepseek-r1:8b": 4.9 * gb, "llama3.2:3b": 2.0 * gb }
        };
      }
      return { models: [...new Set([...seed, "gpt-6.1-terra", "deepseek-flash", "qwen-plus", "kimi-k3.1-pro"])] };
    },
    async deleteSecret() {},
    async scanLocal() {
      return { models: [], runtimes: {} };
    },
    async scanDiarization() {
      throw new Error("浏览器预览无法扫描本机模型，请在 MinuteFlow 桌面版中检测。");
    },
    async chooseLocal() {
      throw new Error("浏览器预览无法读取本机模型路径，请在 MinuteFlow 桌面版中选择模型文件。");
    },
    async catalog() {
      return browserModelCatalog;
    },
    async downloaded() { return []; },
    async trashDownloaded() {
      throw new Error("请在 MinuteFlow 桌面版中管理本地模型文件。");
    },
    async download() {
      throw new Error("浏览器预览无法安装本地模型，请在 MinuteFlow 桌面版中下载并配置。");
    },
    async downloadFromUrl() {
      throw new Error("浏览器预览无法安装本地模型，请在 MinuteFlow 桌面版中下载并配置。");
    },
    onDownloadProgress() { return () => {}; }
  },
  notes: {
    // 浏览器没有系统文件对话框，用隐藏 <input type="file"> 模拟 Markdown 导入。
    async importMarkdown() {
      return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".md,.markdown,.mdown,.txt,text/markdown,text/plain";
        input.addEventListener("change", async () => {
          const file = input.files?.[0];
          resolve(file ? { filePath: file.name, content: await file.text() } : null);
        }, { once: true });
        input.click();
      });
    }
  },
  imports: {
    // 同样用 <input multiple> 模拟系统文件选择器。
    async choose() {
      return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.accept = ".mp3,.m4a,.wav,.flac,.ogg,.webm,.mp4,.mov,audio/*,video/mp4,video/quicktime";
        input.addEventListener("change", () => resolve(describeBrowserFiles(Array.from(input.files || []))), { once: true });
        input.addEventListener("cancel", () => resolve([]), { once: true });
        input.click();
      });
    },
    async fromDropped(files) {
      return describeBrowserFiles(files);
    },
    async enqueue(items, options) {
      const now = new Date().toISOString();
      // 入队即归档：浏览器端没有后台 Worker，直接为每个候选创建占位会议与任务记录；
      // 未选转写档案时任务停在 waiting_for_model，与桌面端的可恢复等待语义保持一致。
      const meetings = loadBrowserMeetings();
      const jobs = items.map((item): ImportJob => {
        const meetingId = crypto.randomUUID();
        meetings.unshift({
          id: meetingId, title: item.title, scheduledAt: now, durationSeconds: 0,
          status: "draft", mode: "offline", favorite: false, participants: ["待识别"],
          tags: ["导入"], goals: ["转录并整理导入的录音"], notes: [`已归档：${item.name}`],
          notesMarkdown: `已归档：${item.name}`, transcript: [], createdAt: now, updatedAt: now,
          summary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false }
        });
        return {
          id: crypto.randomUUID(), meetingId, type: "import", title: item.title, sourceName: item.name,
          status: options.sttProfileId ? "queued" : "waiting_for_model", stage: options.sttProfileId ? "copying" : "transcribing",
          progress: options.sttProfileId ? 0.08 : 0.2, language: options.language || "auto",
          sttProfileId: options.sttProfileId, llmProfileId: options.llmProfileId,
          diarizationEnabled: options.diarizationEnabled !== false, autoSummarize: options.autoSummarize !== false,
          createdAt: now, updatedAt: now
        };
      });
      saveBrowserMeetings(meetings);
      jobs.forEach(saveBrowserImportJob);
      return jobs;
    },
    async list() { return loadBrowserImportJobs(); },
    async retry(id, sttProfileId, llmProfileId) {
      const current = loadBrowserImportJobs().find((job) => job.id === id);
      if (!current) throw new Error("导入任务不存在。");
      const profiles = current.stage === "summarizing" ? await browserApi.models.list() : [];
      const preferred = profiles.find((profile) => profile.kind === "llm" && profile.isDefault
        && profile.enabled !== false && profile.transport !== "local-summary");
      const job = {
        ...current,
        status: "queued" as const,
        sttProfileId: sttProfileId ?? current.sttProfileId,
        llmProfileId: llmProfileId ?? preferred?.id ?? current.llmProfileId,
        progress: 0,
        error: undefined,
        transcriptionRetryAttempts: 0,
        summaryStartedAt: undefined,
        summaryReceiving: undefined,
        summaryPhase: undefined,
        diarizationPhase: undefined,
        diarizationStartedAt: undefined,
        diarizationAudioDurationMs: undefined,
        updatedAt: new Date().toISOString()
      };
      saveBrowserImportJob(job);
      return job;
    },
    async cancel(id) {
      const current = loadBrowserImportJobs().find((job) => job.id === id);
      if (!current) throw new Error("导入任务不存在。");
      const job = { ...current, status: "cancelled" as const, updatedAt: new Date().toISOString() };
      saveBrowserImportJob(job);
      return job;
    },
    async skipDiarization(id) {
      const current = loadBrowserImportJobs().find((job) => job.id === id);
      if (!current) throw new Error("导入任务不存在。");
      if (current.diarizationComplete || current.diarizationSkipped) return current;
      // 浏览器演示没有后台 worker：跳过即把断点推进到纪要阶段，与桌面语义一致。
      const job = {
        ...current,
        diarizationSkipped: true,
        diarizationComplete: true,
        diarizationPhase: undefined,
        diarizationStartedAt: undefined,
        diarizationAudioDurationMs: undefined,
        status: "summarizing" as const,
        stage: "summarizing" as const,
        progress: Math.max(current.progress, 0.8),
        updatedAt: new Date().toISOString()
      };
      saveBrowserImportJob(job);
      return job;
    },
    async retranscribe(meetingId) {
      const meetings = loadBrowserMeetings();
      const meeting = meetings.find((item) => item.id === meetingId);
      if (!meeting) throw new Error("会议不存在，可能已被删除。");
      if (meeting.status === "recording" || meeting.status === "paused") {
        throw new Error("这场会议正在录音，请先结束录音再重新转录。");
      }
      const busy = loadBrowserImportJobs().find((job) => job.meetingId === meetingId
        && !["complete", "cancelled", "failed"].includes(job.status));
      if (busy) throw new Error("这场会议已有处理中的任务，请等它完成或先暂停。");
      const now = new Date().toISOString();
      const job: ImportJob = {
        id: crypto.randomUUID(), meetingId, type: "import", title: meeting.title,
        sourceName: `${meeting.title}（重新转录）`, retranscribe: true,
        status: "queued", stage: "transcribing", progress: 0.2, language: "auto",
        diarizationEnabled: true, autoSummarize: true,
        totalChunks: 12, completedChunks: 0, createdAt: now, updatedAt: now
      };
      saveBrowserImportJob(job);
      // 预览没有真实音频：用定时器把任务推进到完成，并把纪要标记为待更新；
      // 会议文档由存储层在本地的快照负责，重载页面即可看到一致的终态。
      const advance = (patch: Partial<ImportJob>) => {
        const latest = loadBrowserImportJobs().find((item) => item.id === job.id);
        if (!latest || ["cancelled", "failed"].includes(latest.status)) return;
        saveBrowserImportJob({ ...latest, ...patch, updatedAt: new Date().toISOString() });
      };
      window.setTimeout(() => advance({ status: "transcribing", completedChunks: 4, progress: 0.45 }), 1400);
      window.setTimeout(() => advance({ completedChunks: 9, progress: 0.62 }), 2800);
      window.setTimeout(() => advance({
        status: "diarizing", stage: "diarizing", transcriptionComplete: true,
        completedChunks: 12, progress: 0.73,
        diarizationStartedAt: new Date().toISOString(), diarizationPhase: "preparing"
      }), 4200);
      window.setTimeout(() => advance({
        status: "summarizing", stage: "summarizing", diarizationComplete: true,
        diarizationPhase: undefined, diarizationStartedAt: undefined, progress: 0.85
      }), 6400);
      window.setTimeout(() => {
        advance({ status: "complete", stage: "complete", summaryComplete: true, progress: 1 });
        const fresh = loadBrowserMeetings();
        const target = fresh.find((item) => item.id === meetingId);
        if (target) saveBrowserMeetings(fresh.map((item) => item.id === meetingId
          ? { ...item, summary: { ...item.summary, stale: true }, updatedAt: new Date().toISOString() }
          : item));
      }, 7800);
      return job;
    },
    async remove(id) {
      const current = loadBrowserImportJobs().find((job) => job.id === id);
      if (!current) throw new Error("导入任务不存在。");
      if (!["complete", "cancelled", "failed", "waiting_for_model", "waiting_for_summary_model", "waiting_for_audio_tool", "waiting_for_network"].includes(current.status)) {
        throw new Error("任务正在处理中，请先取消再删除。");
      }
      localStorage.setItem(importJobsKey, JSON.stringify(loadBrowserImportJobs().filter((job) => job.id !== id)));
      return { removed: true as const };
    },
    onJobUpdated(callback) {
      importListeners.add(callback);
      return () => importListeners.delete(callback);
    },
    onMeetingUpdated() { return () => {}; },
    onOpenMeeting() { return () => {}; }
  },
  exports: {
    // 无系统保存框，用 Blob + <a download> 触发浏览器下载。
    // 浏览器预览只支持文本类导出：范围/时间戳/发言人按桌面端同一套语义裁剪。
    async save(meeting, format, options) {
      const content = format === "json"
        ? JSON.stringify(meeting, null, 2)
        : markdown(meeting, options);
      const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${meeting.title}.${format === "json" ? "json" : "md"}`;
      link.click();
      URL.revokeObjectURL(url);
      return { canceled: false, filePath: link.download };
    }
  },
  preferences: {
    async get() {
      const stored = JSON.parse(localStorage.getItem(preferencesKey) || "{}");
      const preferences = {
        ...defaultPreferences,
        ...stored,
        summaryIntervalSeconds: Number(stored.summaryCadenceVersion) >= 1
          ? Number(stored.summaryIntervalSeconds) || 60
          : 60,
        summaryCadenceVersion: 1
      };
      // 视觉验收入口：浏览器预览显式带 onboarding=1 时重现首启模型向导，
      // 并跳过无法在浏览器完成的桌面系统权限墙。
      if (new URLSearchParams(window.location.search).get("onboarding") === "1") {
        return {
          ...preferences,
          onboardingCompleted: false,
          systemPermissionsCompleted: true,
          permissionsVersion: 2,
          permissionSetupResume: false
        };
      }
      // 权限视觉验收入口：无需清空浏览器已有偏好即可稳定复现 macOS
      // 首次授权墙；只在本地 ?preview=desktop 开发预览中生效。
      if (new URLSearchParams(window.location.search).get("permissionPreview") === "mac") {
        return {
          ...preferences,
          onboardingCompleted: true,
          systemPermissionsCompleted: false,
          permissionsVersion: 0,
          permissionSetupResume: false
        };
      }
      localStorage.setItem(preferencesKey, JSON.stringify(preferences));
      return preferences;
    },
    async save(preferences) {
      const validated = { ...preferences, summaryCadenceVersion: 1 };
      localStorage.setItem(preferencesKey, JSON.stringify(validated));
      return validated;
    }
  },
  licensing: {
    // ?preview=desktop 的本地预览视为已授权，方便完整走通付费功能；正式激活必须回到桌面端。
    // ?preview=desktop&paywall=1 保留未授权态，用于付费墙的视觉与交互验收。
    async getStatus() {
      const params = new URLSearchParams(window.location.search);
      const previewLicensed = params.get("preview") === "desktop" && params.get("paywall") !== "1";
      return {
        state: previewLicensed ? "licensed" as const : "unlicensed" as const,
        productId: "minuteflow-desktop",
        offline: false,
        verificationConfigured: false,
        checkoutConfigured: false,
        insecureStorage: false
      };
    },
    async activate() {
      throw new Error("请在 MinuteFlow 桌面应用中激活授权。");
    },
    async deactivate() {
      return {
        state: "unlicensed" as const,
        productId: "minuteflow-desktop",
        offline: false,
        verificationConfigured: false,
        checkoutConfigured: false,
        insecureStorage: false
      };
    },
    async quoteDiscount(discountCode: string) {
      // 浏览器预览经 Vite dev 代理直连官网试算接口（生产静态预览不启用此路径），
      // 价格仍由服务端裁决。
      try {
        const response = await fetch("/api/license/quote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ discountCode }),
          signal: AbortSignal.timeout(12_000)
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload?.code || !Number.isFinite(payload?.amountFen)) {
          throw new Error(payload?.error ?? "折扣码校验失败，请稍后重试。");
        }
        return {
          code: String(payload.code),
          listAmountFen: Number(payload.listAmountFen ?? payload.amountFen),
          amountFen: Number(payload.amountFen),
          discountFen: Number(payload.discountFen ?? 0)
        };
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") throw new Error("折扣码校验超时，请稍后重试。");
        if (error instanceof Error && error.message !== "Failed to fetch") throw error;
        throw new Error("暂时无法连接折扣码服务，请稍后重试。");
      }
    },
    async openCheckout(discountCode?: string) {
      const url = new URL("https://zensoft.top/minuteflow/buy/");
      const code = String(discountCode ?? "").trim().toUpperCase();
      if (code) url.searchParams.set("discount", code);
      window.open(url.toString(), "_blank", "noopener,noreferrer");
      return { opened: true as const };
    },
    async openRecover() {
      window.open("https://zensoft.top/minuteflow/recover/", "_blank", "noopener,noreferrer");
      return { opened: true as const };
    }
  },
  updates: {
    // 浏览器端不支持应用内更新，仅提供跳转官网下载页。
    async getState() {
      return {
        status: "unsupported",
        currentVersion: "网页预览",
        checkedAt: "",
        message: "请在 macOS 或 Windows 桌面应用中检查更新。"
      };
    },
    async check() {
      return {
        status: "unsupported",
        currentVersion: "网页预览",
        checkedAt: new Date().toISOString(),
        message: "请在 macOS 或 Windows 桌面应用中检查更新。"
      };
    },
    async openDownload() {
      window.open("https://zensoft.top/minuteflow/downloads/macos/latest/", "_blank", "noopener,noreferrer");
      return { opened: true } as const;
    },
    async download() {
      // 浏览器预览无法安装桌面应用：明确报错，而不是假装下载成功。
      throw new Error("浏览器预览无法安装桌面更新，请在 macOS 或 Windows 应用中使用。");
    },
    async restartToUpdate() {
      throw new Error("浏览器预览无法安装桌面更新，请在 macOS 应用中使用。");
    },
    async cancelDownload() { return { cancelled: false }; },
    onDownloadProgress() { return () => {}; },
    onAvailable() { return () => {}; },
    onReady() { return () => {}; },
    onOpenSettings() { return () => {}; }
  },
  assistant: {
    // 浏览器预览没有本机服务：开关和主题照常可点，命令是示例。
    async status() {
      const access = JSON.parse(localStorage.getItem(assistantKey) || "null") ?? { enabled: false, topicIds: [] };
      const command = "/Applications/MinuteFlow.app/Contents/MacOS/MinuteFlow --mcp";
      return {
        supported: true, access, reads: [],
        commands: { claudeCode: `claude mcp add --scope user minuteflow -- ${command}`, codex: `codex mcp add minuteflow -- ${command}` }
      };
    },
    async save(access) {
      localStorage.setItem(assistantKey, JSON.stringify(access));
      return this.status();
    },
    async installClaude() { throw new Error("请在桌面版安装。"); }
  },
  system: {
    // 浏览器端伪装权限已授予、无睡眠事件，保证 UI 流程可预览。
    platform: "web",
    // 演示设备信息（M4 Max / 36GB）让本地模型推荐在预览里有真实观感。
    async hardware() { return { chipName: "Apple M4 Max", memoryBytes: 36 * 1024 ** 3, platform: "web" as const }; },
    async getPermissions() { return { microphone: "granted", screen: "granted", systemAudioRequired: false, systemAudioPickerHint: false }; },
    async requestMicrophone() { return "granted"; },
    async openSettings() {},
    async revealApplication() {},
    async composeMail({ subject, body }) {
      window.open(`mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`, "_self");
      return { copied: false };
    },
    async shareText() { throw new Error("请在桌面版使用系统分享。"); },
    async relaunchForPermissionSetup() { return { relaunching: true as const }; },
    closePermissionHelper() {},
    onSuspend() { return () => {}; },
    onResume() { return () => {}; },
    onMenuAction() { return () => {}; },
    onFlushBeforeQuit() { return () => {}; },
    notifyFlushComplete() {}
  },
  storage: demoStorageApi,
  window: {
    async toggleMini() { return false; },
    onMiniChanged() { return () => {}; }
  }
};

// 环境切换点：Electron 下 window.meetingAPI（preload 注入的 IPC 桥）存在则优先使用，否则用浏览器兜底。
export const api = window.meetingAPI ?? browserApi;
// 是否运行在 Electron 桌面端（决定 main.tsx 渲染桌面工作台还是官网）。
export const isElectronRuntime = Boolean(window.meetingAPI);
