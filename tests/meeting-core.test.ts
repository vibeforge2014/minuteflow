/**
 * 核心单元测试（vitest，npm test）：覆盖主进程纯函数与渲染层纯逻辑——
 * formatters（Markdown/字幕）、providers（端点解析/总结/转写/校验/重试策略/JSON 提取）、
 * local-models（模型识别与目录）、diarization（轮次回填）、updates（版本比较与清单校验）、
 * lib/transcript（段落合并/说话人合并）、lib/summary（纪要锁/解锁与修订合并）、
 * database（转录段差量持久化，electron 以临时目录 mock）。
 * 网络与子进程调用均以 vi.fn()/vi.stubGlobal() 模拟，不产生真实请求。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { markdown, subtitle } from "../electron/services/formatters.mjs";
import {
  buildSummaryPrompt,
  buildKeyPointsPrompt,
  buildVisualSummaryPrompt,
  extractJson,
  isVisualSummaryProfileVerified,
  resolveProviderEndpoint,
  buildChatSystemPrompt,
  chatWithMeetingContext,
  createChatStreamAccumulator,
  extractChatResponse,
  friendlyHttpError,
  generateVisualSummaryWithOpenAICompatible,
  listRemoteModels,
  parseModelListPayload,
  summarizeWithOpenAICompatible,
  summarizeLocally,
  parseEvidenceTimeMs,
  testModelProfile,
  nextTranscriptionResumeDelayMs,
  transcribeRemote,
  validateSummary,
  validateVisualSummary,
  visualSummaryProfileFingerprint
} from "../electron/services/providers.mjs";
import {
  buildModelDownloadUrl,
  describeLocalModel,
  downloadFromUrl,
  downloadModel,
  listDownloadableModels,
  looksLikeWhisperModel
} from "../electron/services/local-models.mjs";
import {
  applyDiarization,
  cosineSimilarity,
  matchVoiceprint,
  mergeDiarizationClusters,
  voiceprintModelKey
} from "../electron/services/diarization.mjs";
import {
  checkForAppUpdate,
  compareVersions,
  compareSystemVersions,
  downloadUpdateInstaller,
  normalizeGitHubRelease,
  resolveUpdateAsset,
  sha256File,
  updateManifestUrls,
  validateUpdateManifest
} from "../electron/services/updates.mjs";
import { displayParticipants, groupTranscriptSegments, mergeSpeakerLabels, mergeTranscriptSegments, splitTimedTranscriptText } from "../src/lib/transcript";
import { groupLibraryMeetings, splitHighlight } from "../src/lib/library";
import { simplifyChinese, simplifySummary } from "../src/lib/chinese";
import {
  describeRuntimeMemory,
  formatHardwareLine,
  formatModelBytes,
  ollamaGuidance,
  ollamaModelFit,
  recommendWhisperModelId,
  whisperModelFit
} from "../src/lib/model-recommendation";
import { derivePermissionSetupPhase, finishPermissionSetup, isMicrophonePermissionError, isScreenPermissionError, shouldOpenPermissionSetup, shouldRequestMicrophone } from "../src/lib/permissions";
import { lockSummaryField, mergeSummaryRevision, removeSummaryListItem, toggleSummaryLock, unlockSummaryField } from "../src/lib/summary";
import { buildBasicKeyPoints, KEY_POINT_MAX_CHARS } from "../electron/services/chinese.mjs";
import { cancelImport, enqueueRetranscription, finalizePendingSpeakerLabels, normalizeImportChunkSegments, removeImportJob, resolveImportedParticipants, retryImport, wakeImportQueue } from "../electron/services/import-queue.mjs";
import {
  describeDiarizationPhase,
  describeImportProcessing,
  describeImportProgressDetail,
  describeReviewProcessing,
  isActiveImportJob,
  isImportDiarizationInProgress,
  isRetryableImportJob,
  mergeImportJob,
  mergeImportJobs,
  selectMeetingImportJob,
  shouldRollImportSummary
} from "../src/lib/import-status";
import type { ImportJob } from "../src/types";
import { parseSilenceMidpoints, planTranscriptionChunkBoundaries } from "../electron/services/chunk-planning.mjs";
import { plannedCharacters, punctuationCut, typewriterStep } from "../src/lib/typewriter";
import {
  absorbTranscriptSegments,
  emptyRevealState,
  revealPending,
  revealTick,
  seedTranscriptReveal
} from "../src/lib/transcript-reveal";
import { audioContentType, parseByteRange } from "../electron/services/media.mjs";
import { isTrustedPermissionRequest, isTrustedRendererUrl } from "../electron/services/permissions.mjs";
import {
  needsRemoteTranscriptionNormalization,
  normalizeRemoteTranscriptionAudio
} from "../electron/services/transcription-audio.mjs";
import { buildRecordingReadiness, deriveWorkspaceStage, findPlayingSegment, isImportedMeeting, shouldAutoOpenRightPanel, shouldUseTranscriptionWorkspace } from "../src/lib/workspace";
import { isOnboardingSummaryReady, isOnboardingTranscriptionReady } from "../src/lib/onboarding";
import {
  buildSummaryContentMotion,
  classifyListChanges,
  classifyStringListChanges,
  classifyTextChange,
  findEnteringItemIds,
  stringOccurrenceIdentity
} from "../src/lib/content-motion";
import type { RecorderPhase, WorkspaceStage } from "../src/lib/workspace";
import type { Meeting, MeetingStatus, ModelProfile, TranscriptSegment } from "../src/types";

// database.mjs 只依赖 electron 的 app.getPath；用进程隔离的临时目录 mock 掉，
// 使差量持久化测试可以真实跑 node:sqlite（不依赖 Electron 运行时）。
vi.mock("electron", () => ({
  app: { getPath: () => `/tmp/minuteflow-db-test-${process.pid}` }
}));
// 模型下载测试需要"托管运行时就绪"：把 whisper.node 与内置 FFmpeg 替换为
// 进程内可加载的替身（process.execPath 一定是可执行文件），避免探测真实二进制。
vi.mock("@fugood/whisper.node", () => ({
  loadWhisperModule: async () => ({ WhisperContext: class WhisperContext {} }),
  initWhisper: async () => ({})
}));

describe("首次模型配置向导", () => {
  const profile = (changes: Partial<ModelProfile>): ModelProfile => ({
    name: "测试配置",
    kind: "stt",
    transport: "whisper-cpp",
    baseUrl: "",
    model: "small",
    options: {},
    enabled: true,
    ...changes
  });

  it("only marks a local Whisper profile ready after a model is selected", () => {
    expect(isOnboardingTranscriptionReady(profile({}))).toBe(false);
    expect(isOnboardingTranscriptionReady(profile({ options: { modelPath: "/models/ggml-small.bin" } }))).toBe(true);
    expect(isOnboardingTranscriptionReady(profile({ enabled: false, options: { modelPath: "/models/ggml-small.bin" } }))).toBe(false);
  });

  it("accepts configured remote transcription and excludes basic summaries from LLM readiness", () => {
    expect(isOnboardingTranscriptionReady(profile({ transport: "openai-audio", baseUrl: "https://api.example.com/v1", model: "whisper-1" }))).toBe(true);
    expect(isOnboardingSummaryReady(profile({ kind: "llm", transport: "local-summary", model: "", baseUrl: "" }))).toBe(false);
    expect(isOnboardingSummaryReady(profile({ kind: "llm", transport: "openai-chat", baseUrl: "https://api.example.com/v1", model: "qwen-plus" }))).toBe(true);
  });

  it("macOS 出厂默认的 Apple 语音识别档案零配置即视为就绪", () => {
    expect(isOnboardingTranscriptionReady(profile({ transport: "apple-speech", model: "", baseUrl: "" }))).toBe(true);
    expect(isOnboardingTranscriptionReady(profile({ transport: "apple-speech", enabled: false }))).toBe(false);
  });
});
vi.mock("@ffmpeg-installer/ffmpeg", () => ({
  default: { path: process.execPath }
}));
import {
  deleteJob,
  deleteVoiceprintPerson,
  listMeetings,
  listModelProfiles,
  listVoiceprintPeople,
  listVoiceprintSamples,
  loadJob,
  loadMeeting,
  normalizeExclusiveModelProfiles,
  openDatabase,
  saveAudioAsset,
  saveJob,
  saveMeeting,
  saveModelProfile,
  softDeleteMeeting,
  setDefaultModelProfile,
  deleteModelProfile,
  saveVoiceprintSample
} from "../electron/database.mjs";

/** 构造一条定稿转写段的测试工厂（默认 speaker-1/刘婷/system 轨）。 */
const segment = (
  id: string,
  startMs: number,
  endMs: number,
  text: string,
  status: TranscriptSegment["status"] = "final"
): TranscriptSegment => ({
  id,
  startMs,
  endMs,
  speakerId: "speaker-1",
  speakerName: "刘婷",
  text,
  status,
  track: "system"
});

const meeting: Meeting = {
  id: "meeting-1",
  title: "产品同步会",
  scheduledAt: "2026-07-30T10:00:00+08:00",
  durationSeconds: 65,
  status: "complete",
  mode: "online",
  favorite: false,
  participants: ["我", "刘婷"],
  tags: ["产品"],
  goals: ["确认发布方案"],
  notes: ["关注上线风险"],
  notesMarkdown: "## 我的判断\n\n- 关注上线风险",
  transcript: [segment("s1", 1_250, 4_500, "决定周四完成灰度发布。")],
  summary: {
    topics: ["发布方案"],
    keyPoints: ["灰度比例为 5%"],
    decisions: ["周四完成灰度发布"],
    actionItems: [{
      id: "a1",
      title: "准备灰度检查表",
      owner: "刘婷",
      dueDate: "08-03",
      status: "todo",
      done: false
    }],
    openQuestions: ["是否需要法务复核？"],
    risks: ["排期较紧"],
    nextSteps: ["发布后复盘"],
    stale: false
  },
  createdAt: "2026-07-30T09:50:00+08:00",
  updatedAt: "2026-07-30T11:05:00+08:00"
};

afterEach(() => vi.restoreAllMocks());

describe("content change motion classification", () => {
  it("distinguishes a growing paragraph from a recognition correction", () => {
    expect(classifyTextChange("我们先确认目标。", "我们先确认目标。接下来讨论范围。"))
      .toEqual({ kind: "appended", prefix: "我们先确认目标。", suffix: "接下来讨论范围。" });
    expect(classifyTextChange("周四上线。", "调整为周五上线。").kind).toBe("updated");
    expect(classifyTextChange("", "第一段内容").kind).toBe("added");
    expect(classifyTextChange("保持不变", "保持不变").kind).toBe("unchanged");
  });

  it("handles duplicate summary strings without marking old copies as new", () => {
    expect(classifyListChanges(
      ["保留", "保留"],
      ["保留", "保留", "新增"],
      stringOccurrenceIdentity,
      (item) => item
    )).toEqual(["unchanged", "unchanged", "added"]);
    expect(classifyStringListChanges(["旧结论"], ["改写后的结论"])).toEqual(["updated"]);
  });

  it("marks only the changed summary fields and stable action ids", () => {
    const previous = { ...meeting.summary, updatedAt: "2026-08-31T10:00:00.000Z" };
    const next = {
      ...previous,
      keyPoints: [...previous.keyPoints, "补充验收指标"],
      decisions: ["周五完成灰度发布"],
      actionItems: [
        { ...previous.actionItems[0], owner: "周哲" },
        { id: "a2", title: "补充验收记录", owner: "我", dueDate: "09-02", status: "todo" as const, done: false }
      ],
      updatedAt: "2026-08-31T10:01:00.000Z"
    };
    const motion = buildSummaryContentMotion(previous, next);
    expect(motion.lists.keyPoints).toEqual(["unchanged", "added"]);
    expect(motion.lists.decisions).toEqual(["updated"]);
    expect(motion.actions).toEqual({ a1: "updated", a2: "added" });
  });

  it("suppresses initial and meeting-switch animations but detects same-meeting inserts", () => {
    expect(findEnteringItemIds("meeting-a", "meeting-b", new Set(["old"]), ["new"]).size).toBe(0);
    expect(findEnteringItemIds("meeting-a", "meeting-a", new Set(["old"]), ["old", "new"]))
      .toEqual(new Set(["new"]));
  });
});

describe("phase-aware desktop workspace", () => {
  it("recognizes imported meetings independently of the active queue entry", () => {
    expect(isImportedMeeting({ tags: [] }, { retranscribe: false })).toBe(true);
    expect(isImportedMeeting({ tags: ["导入"] })).toBe(true);
    expect(isImportedMeeting({ tags: ["导入"] }, { retranscribe: true })).toBe(true);
    expect(isImportedMeeting({ tags: [] }, { retranscribe: true })).toBe(false);
  });

  it("returns imported meetings to the post-meeting workspace once transcription is complete", () => {
    const base = { stage: "review" as const, imported: true, jobsLoaded: true };
    expect(shouldUseTranscriptionWorkspace({ ...base, job: { status: "transcribing" } })).toBe(true);
    // 转写完但后台还在识别发言人/生成纪要：已经属于会后整理，不再停留转写工作台。
    expect(shouldUseTranscriptionWorkspace({ ...base, job: { status: "diarizing", transcriptionComplete: true } })).toBe(false);
    expect(shouldUseTranscriptionWorkspace({ ...base, job: { status: "complete" } })).toBe(false);
    expect(shouldUseTranscriptionWorkspace({ ...base, job: undefined })).toBe(false);
    // 队列尚未回填时沿用旧布局，避免首帧闪动。
    expect(shouldUseTranscriptionWorkspace({ ...base, jobsLoaded: false, job: { status: "complete" } })).toBe(true);
    expect(shouldUseTranscriptionWorkspace({ stage: "live", imported: false, job: undefined, jobsLoaded: true })).toBe(true);
    expect(shouldUseTranscriptionWorkspace({ stage: null, imported: true, job: undefined, jobsLoaded: true })).toBe(false);
  });

  it("fills imported participants from identified speaker labels without overwriting manual names", () => {
    const transcript = [
      { speakerName: "发言人1" },
      { speakerName: "发言人2" },
      { speakerName: "发言人1" }
    ];
    expect(resolveImportedParticipants({ participants: ["待识别"], transcript })).toEqual(["发言人1", "发言人2"]);
    expect(resolveImportedParticipants({ participants: [], transcript })).toEqual(["发言人1", "发言人2"]);
    expect(resolveImportedParticipants({ participants: ["老王", "小陈"], transcript })).toEqual(["老王", "小陈"]);
  });

  it("derives prepare, live, and review without adding persisted UI state", () => {
    const statuses: MeetingStatus[] = ["draft", "recording", "paused", "complete", "interrupted"];
    const phases: RecorderPhase[] = ["idle", "starting", "recording", "paused", "stopping"];
    const expectedIdle: Record<MeetingStatus, WorkspaceStage> = {
      draft: "prepare",
      recording: "live",
      paused: "live",
      complete: "review",
      interrupted: "prepare"
    };

    for (const status of statuses) {
      for (const phase of phases) {
        expect(deriveWorkspaceStage(status, phase), `${status}/${phase}`).toBe(
          phase === "idle" ? expectedIdle[status] : "live"
        );
      }
    }
  });

  it("keeps recording available when transcription is not configured", () => {
    const readiness = buildRecordingReadiness({
      mode: "online",
      microphone: "not-determined"
    });
    expect(readiness.hasTranscription).toBe(false);
    expect(readiness.microphoneNeedsAttention).toBe(false);
    expect(readiness.items.find((item) => item.id === "capture")?.value).toBe("麦克风 + 系统音频");
    expect(readiness.items.find((item) => item.id === "transcription")).toMatchObject({
      value: "尚未配置",
      tone: "attention"
    });
  });

  it("surfaces blocked microphone access separately from model readiness", () => {
    const readiness = buildRecordingReadiness({
      mode: "offline",
      microphone: "denied",
      transcriptionProfileName: "本机 Whisper Small"
    });
    expect(readiness.hasTranscription).toBe(true);
    expect(readiness.microphoneNeedsAttention).toBe(true);
    expect(readiness.items.find((item) => item.id === "microphone")?.value).toBe("需要处理");
  });

  it("opens the right panel only when the current stage has useful live or review content", () => {
    expect(shouldAutoOpenRightPanel({ stage: "prepare", transcriptCount: 12 })).toBe(false);
    // 会中不再自动展开空的 AI 问答，转写列保持全宽（入口按钮仍在）。
    expect(shouldAutoOpenRightPanel({ stage: "live", transcriptCount: 0 })).toBe(false);
    expect(shouldAutoOpenRightPanel({ stage: "review", transcriptCount: 0 })).toBe(false);
    expect(shouldAutoOpenRightPanel({ stage: "review", transcriptCount: 2 })).toBe(true);
    expect(shouldAutoOpenRightPanel({ stage: "review", transcriptCount: 0, hasProcessingStatus: true })).toBe(true);
  });
});

describe("microphone permission routing", () => {
  it("allows the packaged main frame when Chromium reports an opaque file origin", () => {
    expect(isTrustedRendererUrl("file:///Applications/MinuteFlow.app/Contents/Resources/app.asar/dist/client/index.html")).toBe(true);
    expect(isTrustedPermissionRequest({
      webContentsUrl: "file:///Applications/MinuteFlow.app/Contents/Resources/app.asar/dist/client/index.html",
      requestingOrigin: "null",
      requestingUrl: "file:///Applications/MinuteFlow.app/Contents/Resources/app.asar/dist/client/index.html",
      isMainFrame: true
    })).toBe(true);
    expect(isTrustedPermissionRequest({
      webContentsUrl: "file:///Applications/MinuteFlow.app/Contents/Resources/app.asar/dist/client/index.html",
      requestingOrigin: "null",
      requestingUrl: "",
      isMainFrame: true
    })).toBe(true);
  });

  it("allows only the configured development origin", () => {
    const developmentServerUrl = "http://127.0.0.1:5173";
    expect(isTrustedRendererUrl("http://127.0.0.1:5173/?preview=desktop", developmentServerUrl)).toBe(true);
    expect(isTrustedRendererUrl("http://127.0.0.1:5174/", developmentServerUrl)).toBe(false);
    expect(isTrustedRendererUrl("http://127.0.0.1:5173.evil.example/", developmentServerUrl)).toBe(false);
  });

  it("rejects embedded or explicitly untrusted media request frames", () => {
    const packagedWindow = "file:///Applications/MinuteFlow.app/Contents/Resources/app.asar/dist/client/index.html";
    expect(isTrustedPermissionRequest({
      webContentsUrl: packagedWindow,
      requestingUrl: "https://malicious.example/frame",
      isMainFrame: false
    })).toBe(false);
    expect(isTrustedPermissionRequest({
      webContentsUrl: packagedWindow,
      requestingUrl: "https://malicious.example/",
      isMainFrame: true
    })).toBe(false);
  });

  it("requests access for stale or undecided states but not for granted", () => {
    expect(shouldRequestMicrophone("unknown")).toBe(true);
    expect(shouldRequestMicrophone("not-determined")).toBe(true);
    expect(shouldRequestMicrophone("denied")).toBe(true);
    expect(shouldRequestMicrophone("granted")).toBe(false);
  });

  it("recognizes Chromium permission failures", () => {
    const denied = new Error("denied");
    denied.name = "NotAllowedError";
    expect(isMicrophonePermissionError(denied)).toBe(true);
    expect(isMicrophonePermissionError(new Error("device missing"))).toBe(false);
  });

  it("advances first-run authorization through deterministic phases", () => {
    const input = { screen: "denied" as const, systemAudioRequired: true, capturePrepared: false };
    expect(derivePermissionSetupPhase({ ...input, microphone: "not-determined" })).toBe("microphone");
    expect(derivePermissionSetupPhase({ ...input, microphone: "denied" })).toBe("microphone");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted" })).toBe("screen-settings");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted", returnedFromScreenSettings: true })).toBe("restart");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted", screen: "granted" })).toBe("verify");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted", screen: "granted", restartRequired: true })).toBe("restart");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted", screen: "granted", capturePrepared: true })).toBe("success");
    expect(derivePermissionSetupPhase({ ...input, microphone: "granted", systemAudioRequired: false })).toBe("success");
  });

  it("recognizes screen-permission failures that should return to restart guidance", () => {
    for (const name of ["NotAllowedError", "PermissionDeniedError", "SecurityError"]) {
      const error = new Error("screen denied");
      error.name = name;
      expect(isScreenPermissionError(error)).toBe(true);
    }
    expect(isScreenPermissionError({ name: "NotAllowedError" })).toBe(true);
    expect(isScreenPermissionError(new Error("no audio track"))).toBe(false);
  });

  it("reopens after a relaunch marker even when the prior flow was already complete", () => {
    expect(shouldOpenPermissionSetup({
      permissionSetupResume: true,
      systemPermissionsCompleted: true,
      permissionsVersion: 2
    })).toBe(true);
    expect(shouldOpenPermissionSetup({
      permissionSetupResume: false,
      systemPermissionsCompleted: true,
      permissionsVersion: 2
    })).toBe(false);
    expect(shouldOpenPermissionSetup({
      permissionSetupResume: false,
      systemPermissionsCompleted: false,
      permissionsVersion: 2
    })).toBe(true);
  });

  it("clears the relaunch marker when setup is completed or skipped", () => {
    const preferences = {
      summaryIntervalSeconds: 60,
      summaryCadenceVersion: 1,
      defaultMode: "online" as const,
      glossary: [],
      retentionDays: null,
      onboardingCompleted: false,
      systemPermissionsCompleted: false,
      permissionsVersion: 0,
      permissionSetupResume: true,
      modelDownloadSourceKind: "official" as const,
      modelDownloadCustomBase: ""
    };
    expect(finishPermissionSetup(preferences)).toMatchObject({
      systemPermissionsCompleted: true,
      permissionsVersion: 2,
      permissionSetupResume: false
    });
  });
});

describe("meeting library grouping", () => {
  const now = Date.now();
  const libraryMeeting = (id: string, hoursAgo: number, favorite = false) => ({
    id,
    favorite,
    scheduledAt: new Date(now - hoursAgo * 3_600_000).toISOString()
  });

  it("pins favorites above the time groups and excludes them from time buckets", () => {
    const groups = groupLibraryMeetings([
      libraryMeeting("today", 2),
      libraryMeeting("fav-week", 30, true),
      libraryMeeting("week", 50),
      libraryMeeting("fav-today", 3, true),
      libraryMeeting("earlier", 24 * 10)
    ], false);
    expect(groups.map((group) => group.key)).toEqual(["favorites", "today", "week", "earlier"]);
    expect(groups[0].meetings.map((item) => item.id)).toEqual(["fav-week", "fav-today"]);
    expect(groups[1].meetings.map((item) => item.id)).toEqual(["today"]);
    expect(groups[3].meetings.map((item) => item.id)).toEqual(["earlier"]);
  });

  it("falls back to plain time groups while searching so results stay ordered", () => {
    const groups = groupLibraryMeetings([
      libraryMeeting("fav-today", 3, true),
      libraryMeeting("today", 2)
    ], true);
    expect(groups.map((group) => group.key)).toEqual(["today"]);
    expect(groups[0].meetings.map((item) => item.id)).toEqual(["fav-today", "today"]);
  });

  it("emits no favorites header when nothing is starred", () => {
    expect(groupLibraryMeetings([libraryMeeting("today", 1)], false).map((group) => group.key)).toEqual(["today"]);
  });
});

describe("meeting library search highlight", () => {
  it("splits case-insensitive matches into highlighted parts", () => {
    expect(splitHighlight("产品团队周会 Kickoff", "kick")).toEqual([
      { text: "产品团队周会 ", match: false },
      { text: "Kick", match: true },
      { text: "off", match: false }
    ]);
  });

  it("highlights repeated hits and keeps CJK substring matching", () => {
    expect(splitHighlight("周会与复盘周会", "周会")).toEqual([
      { text: "周会", match: true },
      { text: "与复盘", match: false },
      { text: "周会", match: true }
    ]);
  });

  it("returns a single plain part for empty queries or no match", () => {
    expect(splitHighlight("团队周会", "   ")).toEqual([{ text: "团队周会", match: false }]);
    expect(splitHighlight("团队周会", "访谈").every((part) => !part.match)).toBe(true);
  });
});

describe("progressive import transcript", () => {
  it("offsets chunk timestamps and discards content wholly inside the overlap", () => {
    const result = normalizeImportChunkSegments({
      segments: [
        { startMs: 100, endMs: 800, text: "上一段重复" },
        { startMs: 900, endMs: 2_500, text: "新的内容" }
      ]
    }, 59_000, 60_000, 120_000, "job:chunk:1:", []);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ startMs: 60_000, endMs: 61_500, text: "新的内容" });
  });

  it("keeps user-visible order and removes an exact boundary duplicate", () => {
    const result = normalizeImportChunkSegments({
      segments: [
        { startMs: 1_100, endMs: 2_000, text: " 已经出现。 " },
        { startMs: 2_100, endMs: 3_000, text: "继续讨论" }
      ]
    }, 59_000, 60_000, 120_000, "job:chunk:1:", [segment("old", 59_000, 60_200, "已经出现")]);
    expect(result.map((item) => item.text)).toEqual(["继续讨论"]);
    expect(result[0].startMs).toBe(61_100);
  });

  it("keeps real repetitions after the boundary", () => {
    const result = normalizeImportChunkSegments({
      segments: [{ startMs: 1_400, endMs: 2_200, text: "已经出现。" }]
    }, 59_000, 60_000, 70_000, "job:chunk:1:", [segment("old", 59_000, 60_200, "已经出现。")]);
    expect(result.map((item) => item.text)).toEqual(["已经出现。"]);
  });
});

describe("adaptive import chunk planning", () => {
  it("falls back to the nominal 10s grid when no silence is available", () => {
    expect(planTranscriptionChunkBoundaries(35_000)).toEqual([0, 10_000, 20_000, 30_000]);
    expect(planTranscriptionChunkBoundaries(5_000)).toEqual([0]);
  });

  it("snaps each boundary to the nearest silence midpoint inside the search window", () => {
    const boundaries = planTranscriptionChunkBoundaries(40_000, [30_500, 11_200, 19_000]);
    expect(boundaries).toEqual([0, 11_200, 19_000, 30_500]);
    for (let index = 1; index < boundaries.length; index += 1) {
      const length = boundaries[index] - boundaries[index - 1];
      expect(length).toBeGreaterThanOrEqual(7_000);
      expect(length).toBeLessThanOrEqual(13_000);
    }
  });

  it("ignores silences below the minimum chunk length or outside the snap window", () => {
    expect(planTranscriptionChunkBoundaries(30_000, [5_000, 14_000, 25_000])).toEqual([0, 10_000, 20_000]);
  });

  it("pairs silencedetect events in order and drops unclosed or tail-adjacent silences", () => {
    const stderr = [
      "[silencedetect @ 0x1] silence_start: 3.2",
      "[silencedetect @ 0x1] silence_end: 3.9 | silence_duration: 0.7",
      "[silencedetect @ 0x1] silence_start: -0.01",
      "[silencedetect @ 0x1] silence_end: 0.5 | silence_duration: 0.51",
      "[silencedetect @ 0x1] silence_start: 12.05",
      "[silencedetect @ 0x1] silence_end: 12.45 | silence_duration: 0.4",
      "[silencedetect @ 0x1] silence_start: 59.8"
    ].join("\n");
    expect(parseSilenceMidpoints(stderr, 60_000)).toEqual([245, 3_550, 12_250]);
    expect(parseSilenceMidpoints("no events here", 60_000)).toEqual([]);
  });
});

describe("typewriter pacing", () => {
  it("scales the per-take character budget with the backlog within 40..160 cps", () => {
    expect(plannedCharacters("")).toBe(0);
    expect(plannedCharacters("五个字")).toBeGreaterThanOrEqual(1);
    expect(plannedCharacters("六".repeat(400))).toBe(Math.round((160 * 40) / 1000));
  });

  it("cuts at sentence and comma punctuation with proportional pauses", () => {
    expect(punctuationCut("然后我们继续。之后")).toEqual({ emit: "然后我们继续。", pauseTicks: 3 });
    expect(punctuationCut("首先，")).toEqual({ emit: "首先，", pauseTicks: 1 });
    expect(punctuationCut("没有任何标点符号出现")).toBeNull();
    // 每拍字数按缓冲长度计（40 字/秒 × 40ms ≈ 2 字/拍）：标点落在拍内即切分。
    const step = typewriterStep("一。后面的内容还在缓冲里慢慢排队");
    expect(step?.emit).toBe("一。");
    expect(step?.pauseTicks).toBe(3);
  });
});

describe("transcript streaming reveal", () => {
  const drainAll = (state: ReturnType<typeof emptyRevealState>) => {
    const emitted: string[] = [];
    for (let guard = 0; guard < 5_000; guard += 1) {
      const tick = revealTick(state);
      if (!tick) {
        if (!revealPending(state)) break;
        continue;
      }
      emitted.push(tick.emit);
    }
    return emitted.join("");
  };

  it("seeds existing content as fully revealed and hides queued segments until their first characters emerge", () => {
    const segments = [
      segment("a", 0, 5_000, "已有内容"),
      segment("b", 6_000, 12_000, "新到达的句子。"),
      segment("c", 13_000, 18_000, "第二段还没轮到。")
    ];
    const state = seedTranscriptReveal([segments[0]], emptyRevealState(), true);
    expect(revealPending(state)).toBe(false);
    absorbTranscriptSegments(segments, state, true);
    expect(state.queue).toEqual(["b", "c"]);
    expect(state.revealed.has("a")).toBe(false);
    expect(state.revealed.get("b")).toBe(0);
    expect(state.revealed.get("c")).toBe(0);
    const firstTick = revealTick(state);
    expect(firstTick?.id).toBe("b");
    expect(state.revealed.get("b")).toBeGreaterThan(0);
    expect(state.revealed.get("c")).toBe(0);
    const rest = drainAll(state);
    expect((firstTick?.emit ?? "") + rest).toBe("新到达的句子。第二段还没轮到。");
    expect(revealPending(state)).toBe(false);
  });

  it("accelerates typewriter pacing when multiple import segments backlog in the queue", () => {
    const segments = Array.from({ length: 12 }, (_, idx) =>
      segment(`imp-${idx}`, idx * 4_000, (idx + 1) * 4_000, "这是一段导入音频连续识别出来的正常中文句子内容。")
    );
    const state = seedTranscriptReveal([], emptyRevealState(), true);
    absorbTranscriptSegments(segments, state, true);
    const first = revealTick(state);
    // 12 段约 276 字积压时，单拍出字应明显快于单段起步速率（2 字/拍），跟紧导入进度。
    expect((first?.emit ?? "").length).toBeGreaterThanOrEqual(4);
  });

  it("queues appended text on an already-revealed segment and reveals segments in arrival order", () => {
    const state = seedTranscriptReveal([segment("a", 0, 5_000, "开头")], emptyRevealState(), true);
    absorbTranscriptSegments([segment("a", 0, 8_000, "开头继续补充的半句话，")], state, true);
    absorbTranscriptSegments([segment("a", 0, 8_000, "开头继续补充的半句话，"), segment("b", 9_000, 15_000, "下一段。")], state, true);
    expect(state.queue).toEqual(["a", "b"]);
    const firstTick = revealTick(state);
    expect(firstTick?.id).toBe("a");
    expect(firstTick?.emit).toBe("继续");
    const drained = (firstTick?.emit ?? "") + drainAll(state);
    expect(drained).toBe("继续补充的半句话，下一段。");
  });

  it("snaps shortened rewrites into place instead of retyping", () => {
    const state = seedTranscriptReveal([segment("a", 0, 5_000, "很长的一段临时转写文本")], emptyRevealState(), true);
    absorbTranscriptSegments([segment("a", 0, 5_000, "修正后的文本")], state, true);
    expect(state.queue).toEqual([]);
    expect(state.revealed.has("a")).toBe(false);
    absorbTranscriptSegments([segment("a", 0, 5_000, "另一次更长的转写修正不会排队")], state, true);
    expect(state.queue).toEqual([]);
    expect(state.revealed.has("a")).toBe(false);
  });

  it("reveals final text when it replaces a provisional segment with the same id", () => {
    const placeholder = segment("a", 0, 5_000, "……", "provisional");
    const state = seedTranscriptReveal([placeholder], emptyRevealState(), true);
    absorbTranscriptSegments([segment("a", 0, 5_000, "正式转写结果。", "final")], state, true);
    expect(state.revealed.get("a")).toBe(0);
    expect(drainAll(state)).toBe("正式转写结果。");
    expect(state.revealed.has("a")).toBe(false);
  });

  it("passes everything through once the session is no longer active", () => {
    const state = seedTranscriptReveal([segment("a", 0, 5_000, "已有内容")], emptyRevealState(), true);
    absorbTranscriptSegments([segment("a", 0, 5_000, "已有内容追加"), segment("b", 9_000, 15_000, "新句子。")], state, true);
    absorbTranscriptSegments([segment("a", 0, 5_000, "已有内容追加"), segment("b", 9_000, 15_000, "新句子。")], state, false);
    expect(revealPending(state)).toBe(false);
    expect(state.revealed.size).toBe(0);
  });

  it("seeds inactive sessions fully so history never typewrites", () => {
    const state = seedTranscriptReveal([segment("a", 0, 5_000, "历史内容")], emptyRevealState(), false);
    absorbTranscriptSegments([segment("a", 0, 9_000, "历史内容新增了尾巴")], state, false);
    expect(revealPending(state)).toBe(false);
    expect(state.revealed.size).toBe(0);
  });
});

describe("Simplified Chinese normalization", () => {
  it("converts Traditional characters and contextual Taiwan wording to Mainland Simplified Chinese", () => {
    expect(simplifyChinese("繁體中文與會議記錄，新增一個段落，這件事我管不著。"))
      .toBe("繁体中文与会议记录，添加一个段落，这件事我管不着。");
  });
});

describe("local audio streaming", () => {
  it("parses open, bounded, and suffix byte ranges", () => {
    expect(parseByteRange("bytes=100-", 1_000)).toEqual({ start: 100, end: 999 });
    expect(parseByteRange("bytes=100-199", 1_000)).toEqual({ start: 100, end: 199 });
    expect(parseByteRange("bytes=-50", 1_000)).toEqual({ start: 950, end: 999 });
    expect(parseByteRange("bytes=1000-", 1_000)).toBeUndefined();
  });

  it("returns browser-compatible content types for recorded and imported audio", () => {
    expect(audioContentType("meeting.webm")).toBe("audio/webm");
    expect(audioContentType("meeting.m4a")).toBe("audio/mp4");
    expect(audioContentType("meeting.mp3")).toBe("audio/mpeg");
  });
});

describe("remote live transcription audio", () => {
  it("normalizes browser WebM chunks to 16 kHz mono PCM WAV before upload", async () => {
    const source = Buffer.from("standalone-webm-chunk");
    let invoked = false;
    const prepared = await normalizeRemoteTranscriptionAudio(
      source,
      "microphone-8000.webm",
      "/managed/ffmpeg",
      undefined,
      async (command: string, args: string[]) => {
        invoked = true;
        expect(command).toBe("/managed/ffmpeg");
        expect(args).toEqual(expect.arrayContaining([
          "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav"
        ]));
        const inputPath = args[args.indexOf("-i") + 1];
        expect(await readFile(inputPath)).toEqual(source);
        const wave = Buffer.alloc(48);
        wave.write("RIFF", 0, "ascii");
        await writeFile(args.at(-1)!, wave);
      }
    );
    expect(invoked).toBe(true);
    expect(prepared.fileName).toBe("microphone-8000.wav");
    expect(prepared.audio.subarray(0, 4).toString("ascii")).toBe("RIFF");
  });

  it("does not transcode an existing WAV transcription chunk", async () => {
    const source = Buffer.from("RIFF-ready-wave");
    expect(needsRemoteTranscriptionNormalization("chunk.webm")).toBe(true);
    expect(needsRemoteTranscriptionNormalization("chunk.wav")).toBe(false);
    await expect(normalizeRemoteTranscriptionAudio(source, "chunk.wav", undefined))
      .resolves.toEqual({ audio: source, fileName: "chunk.wav" });
  });
});

describe("transcript window merge", () => {
  it("replaces an overlapping provisional window with the final segment", () => {
    const provisional = segment("p1", 0, 8_000, "临时文本", "provisional");
    const final = segment("f1", 200, 7_900, "最终文本");
    expect(mergeTranscriptSegments([provisional], final)).toEqual([final]);
  });

  it("keeps final segments and orders new segments by time", () => {
    const late = segment("late", 9_000, 12_000, "后一句");
    const early = segment("early", 0, 4_000, "前一句");
    expect(mergeTranscriptSegments([late], early).map((item) => item.id))
      .toEqual(["early", "late"]);
  });

  it("groups adjacent short turns but breaks on questions and long pauses", () => {
    const grouped = groupTranscriptSegments([
      segment("one", 0, 4_000, "先确认目标。"),
      segment("two", 4_300, 8_000, "然后评估方案。"),
      segment("question", 8_200, 10_000, "今天能完成吗？"),
      segment("later", 12_000, 14_000, "明天继续。")
    ]);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toMatchObject({ id: "one", startMs: 0, endMs: 8_000, text: "先确认目标。然后评估方案。" });
    expect(grouped[1].text).toBe("今天能完成吗？");
  });

  it("merges one utterance across transport windows and breaks on a topic opener", () => {
    const grouped = groupTranscriptSegments([
      segment("chunk-0", 0, 8_000, "我们先确认目标，"),
      segment("chunk-1", 8_000, 16_000, "再看执行路径。"),
      segment("chunk-2", 16_000, 24_000, "接下来讨论风险。")
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      id: "chunk-0",
      startMs: 0,
      endMs: 16_000,
      text: "我们先确认目标，再看执行路径。"
    });
    expect(grouped[1].text).toBe("接下来讨论风险。");
  });

  it("breaks natural paragraphs on speaker changes, 1.5 second pauses, and hard punctuation", () => {
    const changedSpeaker = { ...segment("speaker-2", 4_000, 6_000, "我补充一点。"), speakerId: "speaker-2" };
    const grouped = groupTranscriptSegments([
      segment("question", 0, 2_000, "这个方案可行吗？"),
      segment("answer", 2_000, 3_500, "可以。"),
      changedSpeaker,
      { ...segment("after-pause", 7_500, 9_000, "继续。"), speakerId: "speaker-2" }
    ]);
    expect(grouped.map((item) => item.id)).toEqual(["question", "answer", "speaker-2", "after-pause"]);
  });

  it("uses two sentences as a soft boundary and preserves the first fragment id", () => {
    const grouped = groupTranscriptSegments([
      segment("first", 0, 2_000, "第一句。"),
      segment("second", 2_000, 4_000, "第二句。"),
      segment("third", 4_000, 6_000, "第三句。")
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ id: "first", text: "第一句。第二句。" });
    expect(grouped[1].id).toBe("third");
  });

  it("splits a flat provider response into proportional timestamped sentences", () => {
    const fragments = splitTimedTranscriptText("先确认。然后继续！最后收尾", 10_000, 20_000);
    expect(fragments.map((item) => item.text)).toEqual(["先确认。", "然后继续！", "最后收尾"]);
    expect(fragments[0].startMs).toBe(10_000);
    expect(fragments.at(-1)?.endMs).toBe(20_000);
    expect(fragments.every((item, index) => index === 0 || item.startMs === fragments[index - 1].endMs)).toBe(true);
  });

  it("merges speaker labels without changing other turns", () => {
    const other = { ...segment("s2", 5_000, 7_000, "好的"), speakerId: "speaker-2", speakerName: "周哲" };
    const merged = mergeSpeakerLabels(meeting.transcript.concat(other), "speaker-2", "speaker-1", "刘婷");
    expect(merged[1]).toMatchObject({ speakerId: "speaker-1", speakerName: "刘婷" });
  });

  it("shows identified speakers while participants are still a placeholder", () => {
    const transcript = [
      { ...segment("p1", 0, 1_000, "你好"), speakerName: "发言人1" },
      { ...segment("p2", 1_000, 2_000, "在"), speakerName: "发言人2" },
      { ...segment("p3", 2_000, 3_000, "开始吧"), speakerName: "发言人1" }
    ];
    expect(displayParticipants(["待识别"], transcript)).toEqual(["发言人1", "发言人2"]);
    expect(displayParticipants([], transcript)).toEqual(["发言人1", "发言人2"]);
    expect(displayParticipants(["老王", "小陈"], transcript)).toEqual(["老王", "小陈"]);
  });

  it("applies stable diarization turns by transcript midpoint", () => {
    const turns = [
      { startMs: 0, endMs: 4_000, speakerId: "speaker-1" },
      { startMs: 4_001, endMs: 9_000, speakerId: "speaker-2" }
    ];
    const result = applyDiarization([
      segment("first", 500, 2_500, "第一位发言"),
      segment("second", 5_000, 7_000, "第二位发言")
    ], turns);
    // 未匹配声纹库的聚类用「发言人N」占位，等用户在转写里改名注册声纹。
    expect(result.map((item) => item.speakerName)).toEqual(["发言人1", "发言人2"]);
  });

  it("assigns gap segments to the temporally nearest turn instead of keeping a colliding legacy label", () => {
    const turns = [
      { startMs: 0, endMs: 4_000, speakerId: "speaker-1" },
      { startMs: 8_000, endMs: 12_000, speakerId: "speaker-2" }
    ];
    // 4000–8000 是轮次间隙：靠前段归 speaker-1、靠后段归 speaker-2，
    // 不能沿用旧的 speaker-1（会与分离出的 speaker-1 撞 id 出现双名）。
    const result = applyDiarization([
      segment("gap-late", 4_200, 6_000, "间隙偏后"),
      segment("gap-early", 6_100, 7_900, "间隙偏前"),
      segment("second", 9_000, 10_000, "第二位发言")
    ], turns);
    expect(result[0].speakerId).toBe("speaker-1");
    expect(result[1].speakerId).toBe("speaker-2");
    expect(result[2].speakerId).toBe("speaker-2");
    expect(new Set(result.map((item) => item.speakerId)).size).toBe(2);
  });

  it("applies a confidently identified voiceprint name without changing the speaker id", () => {
    const result = applyDiarization([
      segment("known", 500, 2_500, "已识别发言")
    ], [{ startMs: 0, endMs: 4_000, speakerId: "speaker-1", speakerName: "刘婷" }]);
    expect(result[0]).toMatchObject({ speakerId: "speaker-1", speakerName: "刘婷" });
  });

  it("only labels covered transcript segments during progressive diarization", () => {
    const covered = segment("covered", 500, 1_500, "已分析");
    const later = segment("later", 2_500, 3_500, "尚未分析");
    const result = applyDiarization([covered, later], [
      { startMs: 0, endMs: 2_000, speakerId: "pending-speaker-2" }
    ], { requireOverlap: true });
    expect(result[0]).toMatchObject({ speakerId: "pending-speaker-2", text: covered.text });
    expect(result[1]).toEqual(later);
  });

  it("splits a merged paragraph when a sudden interrupter overlaps part of its span", () => {
    const mergedParagraph = segment(
      "merged-1",
      0,
      12_000,
      "我们先把登录流程定下来。下周安排评审。等等，登录失败的埋点还没补齐。"
    );
    const turns = [
      { startMs: 0, endMs: 7_200, speakerId: "speaker-1", speakerName: "刘婷" },
      { startMs: 7_200, endMs: 12_000, speakerId: "speaker-2", speakerName: "周哲" }
    ];
    const result = applyDiarization([mergedParagraph], turns);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: "merged-1",
      speakerId: "speaker-1",
      speakerName: "刘婷",
      text: "我们先把登录流程定下来。下周安排评审。"
    });
    expect(result[1]).toMatchObject({
      id: "merged-1:turn:1",
      speakerId: "speaker-2",
      speakerName: "周哲",
      text: "等等，登录失败的埋点还没补齐。"
    });
  });

  it("falls back to clause boundaries when an interruption shares a comma-only segment", () => {
    const commaSegment = segment(
      "comma-1",
      0,
      9_000,
      "我先同步一下移动端进展，等一下，这个方案还没跟法务对齐"
    );
    const turns = [
      { startMs: 0, endMs: 4_000, speakerId: "speaker-1" },
      { startMs: 4_000, endMs: 9_000, speakerId: "speaker-2" }
    ];
    const result = applyDiarization([commaSegment], turns);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ speakerId: "speaker-1", text: "我先同步一下移动端进展，" });
    expect(result[1]).toMatchObject({ speakerId: "speaker-2", text: "等一下，这个方案还没跟法务对齐" });
  });

  it("does not split a segment on tiny boundary overlap from an adjacent turn", () => {
    const single = segment("edge-1", 0, 5_000, "先过一遍主流程。然后看数据。");
    const turns = [
      { startMs: 0, endMs: 4_750, speakerId: "speaker-1" },
      { startMs: 4_750, endMs: 9_000, speakerId: "speaker-2" }
    ];
    const result = applyDiarization([single], turns);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: "edge-1", speakerId: "speaker-1", text: single.text });
  });

  it("keeps the original paragraph intact during provisional diarization", () => {
    const original = segment("p", 0, 5_000, "先过一遍主流程。然后看数据。", "final");
    const turns = [
      { startMs: 0, endMs: 3_000, speakerId: "pending-speaker-1" },
      { startMs: 3_000, endMs: 5_000, speakerId: "pending-speaker-2" }
    ];
    expect(applyDiarization([original], turns, { requireOverlap: true })).toEqual([
      { ...original, speakerId: "pending-speaker-1", speakerName: "发言人1" }
    ]);
  });

  it("preserves manually renamed speakers when preserveManualLabels is enabled", () => {
    const manual = { ...segment("m-1", 0, 4_000, "我已经改名了"), speakerId: "live-speaker-2", speakerName: "张三" };
    const placeholder = { ...segment("m-2", 4_500, 8_000, "默认占位"), speakerId: "me", speakerName: "我" };
    const turns = [
      { startMs: 0, endMs: 4_200, speakerId: "speaker-1" },
      { startMs: 4_200, endMs: 8_500, speakerId: "speaker-2" }
    ];
    const result = applyDiarization([manual, placeholder], turns, { preserveManualLabels: true });
    expect(result[0]).toMatchObject({ speakerId: "live-speaker-2", speakerName: "张三" });
    expect(result[1]).toMatchObject({ speakerId: "speaker-2", speakerName: "发言人2" });
  });

  it("clears unconfirmed window numbers when skipping import diarization", () => {
    const pending = [
      { ...segment("p-1", 0, 3_000, "第一人"), speakerId: "pending-speaker-1", speakerName: "发言人1" },
      { ...segment("p-2", 3_500, 6_000, "第二人"), speakerId: "pending-speaker-2", speakerName: "林女士" },
      { ...segment("p-3", 6_500, 9_000, "第三人"), speakerId: "pending-speaker-3", speakerName: "发言人3 · 待校准" }
    ];
    const finalized = finalizePendingSpeakerLabels(pending);
    expect(finalized.map((item) => ({ speakerId: item.speakerId, speakerName: item.speakerName }))).toEqual([
      { speakerId: "speaker-1", speakerName: "发言人1" },
      { speakerId: "manual-speaker-2", speakerName: "林女士" },
      { speakerId: "speaker-1", speakerName: "发言人1" }
    ]);
    expect(finalized.map((item) => item.text)).toEqual(pending.map((item) => item.text));
  });

  it("matches voiceprints conservatively and rejects ambiguous or weak candidates", () => {
    const samples = [
      { name: "刘婷", embedding: new Float32Array([1, 0, 0]) },
      { name: "周哲", embedding: new Float32Array([0, 1, 0]) }
    ];
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([2, 0]))).toBeCloseTo(1);
    expect(matchVoiceprint(new Float32Array([0.98, 0.03, 0]), samples))
      .toMatchObject({ name: "刘婷", sampleCount: 1 });
    expect(matchVoiceprint(new Float32Array([0.7, 0.7, 0]), samples)).toBeNull();
    expect(matchVoiceprint(new Float32Array([0, 0, 1]), samples)).toBeNull();
  });

  it("keys voiceprints by embedding model filename so moved models stay compatible", () => {
    expect(voiceprintModelKey({ options: { embeddingModelPath: "/models/3d-speaker-v1.onnx" } }))
      .toBe("3d-speaker-v1.onnx");
    expect(voiceprintModelKey({ options: {} })).toBe("");
  });
});

describe("diarization cluster merging", () => {
  const turn = (startMs: number, endMs: number, speakerId: string) => ({ startMs, endMs, speakerId });
  const sameVoice = Float32Array.from([1, 0]);
  const sameVoiceDrifted = Float32Array.from([0.95, 0.05]);
  const otherVoice = Float32Array.from([0, 1]);

  it("merges same-speaker clusters above the similarity threshold and relabels densely by first appearance", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(95_000, 150_000, "b"), turn(160_000, 170_000, "c")],
      new Map([["a", sameVoice], ["b", sameVoiceDrifted], ["c", otherVoice]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(2);
    expect(merged[0].speakerId).toBe("speaker-1");
    expect(merged[1].speakerId).toBe("speaker-1");
    expect(merged[2].speakerId).toBe("speaker-2");
  });

  it("keeps distinct speakers separate", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(95_000, 150_000, "b")],
      new Map([["a", sameVoice], ["b", otherVoice]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(2);
  });

  it("folds short fragments into the most similar cluster", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(95_000, 150_000, "b"), turn(151_000, 154_000, "f")],
      new Map([["a", sameVoice], ["b", otherVoice], ["f", sameVoiceDrifted]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(2);
    expect(merged.find((item) => item.startMs === 151_000)?.speakerId).toBe("speaker-1");
  });

  it("folds unembeddable fragments into the time-adjacent cluster", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(95_000, 150_000, "b"), turn(150_500, 151_500, "n")],
      new Map([["a", sameVoice], ["b", otherVoice], ["n", null]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(2);
    expect(merged.find((item) => item.startMs === 150_500)?.speakerId)
      .toBe(merged.find((item) => item.startMs === 95_000)?.speakerId);
  });

  it("preserves a short interrupter cluster whose voiceprint is clearly distinct", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(40_000, 44_000, "interrupter")],
      new Map([["a", sameVoice], ["interrupter", otherVoice]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(2);
    expect(merged.find((item) => item.startMs === 40_000)?.speakerId).toBe("speaker-2");
  });

  it("resolves chained merges through cluster roots", () => {
    const merged = mergeDiarizationClusters(
      [turn(0, 90_000, "a"), turn(95_000, 150_000, "b"), turn(150_200, 150_800, "f")],
      new Map([["a", sameVoice], ["b", sameVoiceDrifted], ["f", null]])
    );
    expect(new Set(merged.map((item) => item.speakerId)).size).toBe(1);
  });
});

describe("structured meeting summary", () => {
  it("rebuilds local sections from meeting text instead of carrying an earlier draft forward", () => {
    const summary = summarizeLocally({
      title: "评审",
      goals: [],
      notes: [],
      previousSummary: {
        risks: ["录音转录内容简短且语义不完整，难以形成可靠会议结论。"],
        nextSteps: ["补充或重听录音，确认签约事项。"]
      },
      transcript: [
        segment("q", 0, 1_000, "你确认过这个日期了吗？"),
        segment("r", 1_000, 3_000, "接口尚未就绪，周五上线有延期风险。")
      ]
    });
    expect(summary.nextSteps).toEqual([]);
    expect(summary.decisions).toEqual([]);
    expect(summary.risks).toEqual(["接口尚未就绪，周五上线有延期风险。"]);
  });

  it("extracts decisions, actions, and questions with valid defaults", () => {
    const summary = summarizeLocally({
      title: "评审",
      goals: ["完成评审"],
      notes: [],
      previousSummary: {
        topics: [], keyPoints: [], decisions: [], actionItems: [],
        openQuestions: [], risks: [], nextSteps: []
      },
      transcript: [
        segment("d", 0, 1_000, "决定采用 A 方案。"),
        segment("a", 1_000, 2_000, "刘婷负责整理发布清单。"),
        segment("q", 2_000, 3_000, "上线日期是否确定？")
      ]
    });
    expect(summary.decisions).toContain("决定采用 A 方案。");
    expect(summary.actionItems[0]).toMatchObject({ owner: "刘婷", status: "todo" });
    expect(summary.openQuestions).toContain("上线日期是否确定？");
    expect(summary.keyPoints).not.toContain("决定采用 A 方案。");
    // 类别由 decisions/risks 等独立字段承载；关键结论行是干净的结论文本，
    // 不再携带「会议决定/讨论重点」这类会在卡片里反复出现的前缀小标题。
    expect(summary.keyPoints.length).toBeGreaterThan(0);
    expect(summary.keyPoints.every((item) => /^(会议决定|后续安排|风险提示|讨论重点)：/.test(item) === false)).toBe(true);
    // 保留同一事项必要的上下文，各事项单独成条。
    expect(summary.keyPoints.every((item) => !item.includes("；"))).toBe(true);
    expect(summary.keyPoints.every((item) => item.replace(/…$/, "").length <= KEY_POINT_MAX_CHARS)).toBe(true);
    // 证据时间与文本逐位对齐，可回链到转写原文。
    expect(summary.keyPointTimes?.length).toBe(summary.keyPoints.length);
    expect(summary.keyPointTimes?.every((time) => typeof time === "number")).toBe(true);
  });

  it("rejects structurally invalid responses", () => {
    expect(() => validateSummary({ topics: "not-an-array" })).toThrow();
  });

  it("heals legacy key-point label prefixes on the read path", () => {
    const healed = simplifySummary({
      topics: [],
      keyPoints: ["讨论重点：旧版本烤进文本的标签", "会议决定：也是标签", "干净的结论不需要处理"],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    });
    expect(healed.keyPoints).toEqual(["旧版本烤进文本的标签", "也是标签", "干净的结论不需要处理"]);
  });

  it("heals markdown bullets and realigns key-point evidence times on the read path", () => {
    const healed = simplifySummary({
      topics: [],
      keyPoints: ["- 讨论重点：带符号的标签", "2. 编号列表符号", "• 圆点列表", "干净的结论"],
      // 比 keyPoints 长（截断）、含 NaN/负数（归 null）。
      keyPointTimes: [12_000, Number.NaN, -5, 34_000, 56_000],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    });
    expect(healed.keyPoints).toEqual(["带符号的标签", "编号列表符号", "圆点列表", "干净的结论"]);
    expect(healed.keyPointTimes).toEqual([12_000, null, null, 34_000]);
  });

  it("keeps key-point times absent for legacy summaries without them", () => {
    const healed = simplifySummary({
      topics: [], keyPoints: ["旧数据结论"], decisions: [], actionItems: [],
      openQuestions: [], risks: [], nextSteps: []
    });
    expect(healed.keyPointTimes).toBeUndefined();
  });

  it("keeps the subject with the metric and drops context-dependent fragments", () => {
    const drafts = buildBasicKeyPoints([
      segment("s1", 0, 6_000, "我们先对齐整体节奏，本季度完成核心功能交付并且启动灰度验证。"),
      segment("s2", 8_000, 14_000, "能力复用得分为78.7，比上次增加4.2分。"),
      segment("s3", 14_000, 16_000, "目前是60.8。")
    ]);
    expect(drafts).toContainEqual({ text: "能力复用得分为78.7，比上次增加4.2分", timeMs: 8_000 });
    for (const draft of drafts) {
      expect(draft.text.includes("；")).toBe(false);
      expect(draft.text.length).toBeLessThanOrEqual(KEY_POINT_MAX_CHARS);
    }
    // 证据时间指向来源段落的开始时刻。
    expect(drafts.every((draft) => draft.timeMs === 0 || draft.timeMs === 8_000)).toBe(true);
  });

  it("accepts mixed key-point shapes and parses evidenceTime and headlines", () => {
    const summary = validateSummary({
      topics: [],
      keyPoints: [
        "框架先行｜纯字符串里的标题正文约定",
        { text: "显式字段｜带时间戳证据的结论", headline: "证据可回链", evidenceTime: "12:34" },
        "无竖线纯字符串要点",
        { text: "带毫秒证据的结论", timeMs: 90_000 },
        { text: "证据格式非法的结论", evidenceTime: "oops" },
        { text: "标题与正文重复的结论", headline: "标题与正文重复的结论" },
        { text: "超长标题的结论", headline: "这一段标题远远超过二十四个字符的合理上限应当被截断处理掉" },
        "这一段标题远远超过二十四个字符的合理上限还有很多字｜竖线前超长则不拆分"
      ],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    });
    expect(summary.keyPoints).toEqual([
      "纯字符串里的标题正文约定",
      "带时间戳证据的结论",
      "无竖线纯字符串要点",
      "带毫秒证据的结论",
      "证据格式非法的结论",
      "标题与正文重复的结论",
      "超长标题的结论",
      "这一段标题远远超过二十四个字符的合理上限还有很多字｜竖线前超长则不拆分"
    ]);
    expect(summary.keyPointTimes).toEqual([null, 754_000, null, 90_000, null, null, null, null]);
    // 标题层：「标题｜正文」约定拆分、显式 headline 字段优先（且截到 24 字）、重复丢弃。
    expect(summary.keyPointHeadlines).toEqual([
      "框架先行", "证据可回链", null, null, null, null,
      "这一段标题远远超过二十四个字符的合理上限应当被截", null
    ]);
    expect(parseEvidenceTimeMs("1:02:03")).toBe(3_723_000);
    expect(parseEvidenceTimeMs("61:00")).toBeNull();
    expect(parseEvidenceTimeMs("12:99")).toBeNull();
  });

  it("coerces object-wrapped list items and localized action-item fields", () => {
    const summary = validateSummary({
      topics: [{ title: "经营体系" }, null, "预算"],
      keyPoints: [],
      decisions: [{ text: "先定框架再填内容" }, { content: "统计口径区分对内对外" }],
      actionItems: [
        { task: "重设计分析模板", 负责人: "研发负责人", 期限: "本周", state: "进行中" },
        { title: "三段式汇报", status: "已完成" },
        { no_title_field: true }
      ],
      openQuestions: [{ summary: "算力投入多少" }],
      risks: [null, { description: "口径不一致导致重复统计" }],
      nextSteps: [{ item: "按四维度拆解" }]
    });
    expect(summary.topics).toEqual(["经营体系", "预算"]);
    expect(summary.decisions).toEqual(["先定框架再填内容", "统计口径区分对内对外"]);
    expect(summary.openQuestions).toEqual(["算力投入多少"]);
    expect(summary.risks).toEqual(["口径不一致导致重复统计"]);
    expect(summary.nextSteps).toEqual(["按四维度拆解"]);
    // 无标题的行动项被丢弃；中英文状态/负责人/期限别名归一到枚举与默认值。
    expect(summary.actionItems).toHaveLength(2);
    expect(summary.actionItems[0]).toMatchObject({ title: "重设计分析模板", owner: "研发负责人", dueDate: "本周", status: "in_progress" });
    expect(summary.actionItems[1]).toMatchObject({ title: "三段式汇报", status: "done" });
  });

  it("rejects schema-valid but all-empty online summaries", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] }) } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
      const pending = summarizeWithOpenAICompatible({
        baseUrl: "https://gateway.example/v1", model: "m", options: { responseFormat: undefined }
      }, "secret", { title: "t", goals: [], notes: [], participants: [], transcript: [], previousSummary: {} }, true);
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).rejects.toThrow(/空纪要/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("heals and aligns key-point headlines on the read path", () => {
    const healed = simplifySummary({
      topics: [],
      keyPoints: ["结论一", "结论二", "结论三"],
      keyPointHeadlines: ["重点甲", "  ", "重点乙", "多余"],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    });
    expect(healed.keyPoints).toEqual(["结论一", "结论二", "结论三"]);
    // 空白归 null、长度截齐、多余丢弃。
    expect(healed.keyPointHeadlines).toEqual(["重点甲", null, "重点乙"]);
  });

  it("local basic summaries carry no headline layer", () => {
    const summary = summarizeLocally({
      title: "本地",
      goals: [],
      notes: [],
      previousSummary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] },
      transcript: [segment("d", 0, 2_000, "决定采用 A 方案并确认时间。")]
    });
    expect(summary.keyPointHeadlines).toBeUndefined();
  });

  it("removes a key point and reindexes its locks and evidence times", () => {
    const summary = removeSummaryListItem(lockSummaryField(lockSummaryField(lockSummaryField({
      topics: [],
      keyPoints: ["结论一", "结论二", "结论三"],
      keyPointTimes: [1_000, 2_000, 3_000],
      keyPointHeadlines: ["标题一", null, "标题三"],
      manualLocks: ["action:keep", "keyPoints:0"],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    }, "keyPoints:2"), "keyPoints:2"), "keyPoints:1"), "keyPoints", 1);
    expect(summary.keyPoints).toEqual(["结论一", "结论三"]);
    expect(summary.keyPointTimes).toEqual([1_000, 3_000]);
    expect(summary.keyPointHeadlines).toEqual(["标题一", "标题三"]);
    // 删掉的行锁消失，其后索引左移；跨字段锁不受影响。
    expect(summary.manualLocks).toEqual(["action:keep", "keyPoints:0", "keyPoints:1"]);
  });

  it("merges key-point evidence times and headlines in parallel with locked rows", () => {
    const current = lockSummaryField({
      topics: [], keyPoints: ["人工锁定的结论", "旧的第二条"], keyPointTimes: [111_000, 222_000],
      keyPointHeadlines: ["人工标题", "旧标题"],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    }, "keyPoints:0");
    const incoming = {
      topics: [], keyPoints: ["AI 新结论", "AI 第二条"], keyPointTimes: [333_000, null],
      keyPointHeadlines: ["AI 标题", null],
      decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: []
    };
    const merged = mergeSummaryRevision(current, incoming);
    expect(merged.keyPoints).toEqual(["人工锁定的结论", "AI 第二条"]);
    // 锁定行沿用 current 的证据时间与标题，其余行取 incoming。
    expect(merged.keyPointTimes).toEqual([111_000, null]);
    expect(merged.keyPointHeadlines).toEqual(["人工标题", null]);
  });

  it("backfills unique ids for AI action items that omit them", () => {
    const summary = validateSummary({
      topics: ["上线准备"],
      actionItems: [
        { title: "输出发布清单", owner: "刘婷", dueDate: "周五", status: "todo", done: false },
        { title: "回归核心链路", owner: "周哲", dueDate: "周四", status: "todo", done: false },
        { id: "keep-me", title: "通知客服团队", owner: "王敏", dueDate: "周四", status: "done", done: true }
      ]
    });
    expect(summary.actionItems.map((item) => item.id)).toEqual(
      [expect.any(String), expect.any(String), "keep-me"]);
    expect(summary.actionItems[0].id).not.toBe(summary.actionItems[1].id);
  });

  it("preserves manually locked summary blocks across AI revisions", () => {
    const current = lockSummaryField({
      ...meeting.summary,
      keyPoints: ["人工确认的结论"]
    }, "keyPoints:0");
    const incoming = {
      ...meeting.summary,
      keyPoints: ["模型生成的新结论", "新增进展"]
    };
    expect(mergeSummaryRevision(current, incoming).keyPoints)
      .toEqual(["人工确认的结论", "新增进展"]);
  });

  it("keeps locked list entries in place even when the AI list shrinks", () => {
    const current = lockSummaryField(lockSummaryField({
      ...meeting.summary,
      decisions: ["决策一", "决策二"]
    }, "decisions:0"), "decisions:1");
    const incoming = { ...meeting.summary, decisions: [] };
    // AI 返回空列表时，被锁定的两条按原顺序保留，不丢失也不重排。
    expect(mergeSummaryRevision(current, incoming).decisions).toEqual(["决策一", "决策二"]);
  });

  it("replaces locked action items in place and appends ones the AI dropped", () => {
    // UI 中手动新增/编辑行动项都会自动加锁（action:<id>），这里模拟同样的状态。
    const current = lockSummaryField(lockSummaryField({
      ...meeting.summary,
      actionItems: [
        meeting.summary.actionItems[0],
        { id: "a2", title: "用户手动补充的行动项", owner: "我", dueDate: "08-10", status: "todo", done: false }
      ]
    }, "action:a1"), "action:a2");
    const incoming = {
      ...meeting.summary,
      actionItems: [
        { id: "new-1", title: "AI 新行动项", owner: "刘婷", dueDate: "08-12", status: "todo", done: false },
        meeting.summary.actionItems[0]
      ]
    };
    const merged = mergeSummaryRevision(current, incoming).actionItems;
    // AI 结果中同 id 的行动项被用户锁定版本原位替换（位置不变）；
    // AI 结果里没有的锁定行动项补回到末尾，内容不丢失。
    expect(merged.map((item) => item.id)).toEqual(["new-1", "a1", "a2"]);
    expect(merged[1]).toEqual(current.actionItems[0]);
  });

  it("unlocks a field so AI revisions resume updating it", () => {
    const locked = lockSummaryField({ ...meeting.summary, keyPoints: ["人工结论"] }, "keyPoints:0");
    const unlocked = unlockSummaryField(toggleSummaryLock(locked, "keyPoints:0"), "keyPoints:0");
    const merged = mergeSummaryRevision(unlocked, { ...meeting.summary, keyPoints: ["AI 结论"] });
    expect(merged.keyPoints).toEqual(["AI 结论"]);
    expect(merged.manualLocks).toEqual([]);
  });

  it("keeps the whole topics list when it is locked", () => {
    const locked = lockSummaryField(meeting.summary, "topics");
    const merged = mergeSummaryRevision(locked, { ...meeting.summary, topics: ["AI 改写的主题"] });
    expect(merged.topics).toEqual(["发布方案"]);
  });

  it("refines only key conclusions without touching other sections or locked rows", () => {
    const current = {
      ...meeting.summary,
      overview: "人工写好的会议概览",
      decisions: ["原决策"],
      risks: ["原风险"],
      keyPoints: ["旧口语结论", "人工锁定的结论"],
      keyPointTimes: [1_000, 2_000],
      keyPointHeadlines: ["旧标题", "人工标题"]
    };
    const locked = lockSummaryField(current, "keyPoints:1");
    const refined = {
      ...locked,
      keyPoints: ["AI 深度结论", "被 AI 覆盖的锁定行"],
      keyPointTimes: [30_000, 40_000],
      keyPointHeadlines: ["AI 标题", "AI 覆盖标题"],
      generationMode: "online" as const
    };
    const merged = mergeSummaryRevision(locked, refined);
    expect(merged.keyPoints).toEqual(["AI 深度结论", "人工锁定的结论"]);
    expect(merged.keyPointTimes).toEqual([30_000, 2_000]);
    expect(merged.keyPointHeadlines).toEqual(["AI 标题", "人工标题"]);
    expect(merged.overview).toBe("人工写好的会议概览");
    expect(merged.decisions).toEqual(["原决策"]);
    expect(merged.risks).toEqual(["原风险"]);
    expect(merged.generationMode).toBe("online");
  });

  it("reads decisions and risks from earlier segments beyond the old 8-item window", () => {
    const transcript = Array.from({ length: 14 }, (_value, index) =>
      segment(`w${index}`, index * 1_000, index * 1_000 + 900, `第${index}句普通内容。`));
    transcript[2] = segment("w2", 2_000, 2_900, "决定采用离线方案。");
    transcript[3] = segment("w3", 3_000, 3_900, "这个排期有延期风险。");
    const summary = summarizeLocally({
      title: "长会议",
      goals: [],
      notes: [],
      previousSummary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] },
      transcript
    });
    expect(summary.decisions).toContain("决定采用离线方案。");
    expect(summary.risks).toContain("这个排期有延期风险。");
  });

  it("reports structurally invalid summaries with a readable message", () => {
    expect(() => validateSummary({ topics: "not-an-array" }))
      .toThrow(/纪要结构不合法/);
  });
});

describe("model response parsing", () => {
  it("strips code fences and surrounding prose from JSON replies", () => {
    const payload = JSON.stringify({ topics: [], keyPoints: ["要点"] });
    expect(extractJson("```json\n" + payload + "\n```")).toBe(payload);
    expect(extractJson(`好的，以下是纪要：${payload}`)).toBe(payload);
    // 尾部多出的第二个 JSON 块不应破坏第一个的解析。
    expect(JSON.parse(extractJson(`${payload}\n补充说明 {"another": true}`)))
      .toEqual({ topics: [], keyPoints: ["要点"] });
  });

  it("bounds the transcript portion of summary prompts for long meetings", () => {
    const longSegments = Array.from({ length: 2_000 }, (_value, index) =>
      segment(`s${index}`, index * 1_000, index * 1_000 + 999, "这是一段比较长的转录内容，用来撑爆提示词窗口。"));
    longSegments[0].text = "前段事项：确认项目范围";
    longSegments[1_000].text = "中段事项：付款接口仍缺白名单";
    longSegments.at(-1)!.text = "尾段事项：确定验收日期";
    const prompt = buildSummaryPrompt({
      title: "超长会议",
      goals: [],
      notes: [],
      transcript: longSegments,
      previousSummary: { keyPoints: ["旧版泛化措辞", "人工核对的事项"], manualLocks: ["keyPoints:1"] }
    }, true);
    expect(prompt).toContain("会议前、中、后各阶段摘录");
    expect(prompt).toContain("前段事项：确认项目范围");
    expect(prompt).toContain("中段事项：付款接口仍缺白名单");
    expect(prompt).toContain("尾段事项：确定验收日期");
    expect(prompt).toContain("人工核对的事项");
    expect(prompt).not.toContain("旧版泛化措辞");
    expect(prompt.length).toBeLessThan(45_000);
  });

  it("formats missing timestamps as 00:00 instead of NaN", () => {
    const prompt = buildSummaryPrompt({
      title: "时间缺失",
      goals: [],
      notes: [],
      transcript: [{ ...segment("bad", 0, 0, "内容"), startMs: undefined as unknown as number }],
      previousSummary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] }
    });
    expect(prompt).not.toContain("NaN");
  });

  it("builds a full-document key-point refinement prompt grounded in the existing summary", () => {
    const prompt = buildKeyPointsPrompt({
      title: "季度复盘",
      goals: ["确定验收口径"],
      notes: [],
      transcript: [
        segment("s1", 10_000, 12_000, "那没问题啊，这个反正先按老办法走"),
        segment("s2", 20_000, 22_000, "订单查询接口本周已通过八项测试，退款接口还缺白名单")
      ],
      previousSummary: {
        topics: ["接口联调"],
        keyPoints: ["旧的口语结论"],
        decisions: ["灰度按 5% 流量启动"],
        risks: ["退款接口白名单未开通"],
        actionItems: [{ id: "a1", title: "补齐白名单", owner: "张工", dueDate: "本周五", status: "todo", done: false, evidenceSegmentIds: [] }],
        discussionSections: [{ title: "接口联调", points: [{ heading: "订单查询", text: "已通过八项测试" }] }],
        openQuestions: [],
        nextSteps: []
      }
    });
    // 归纳背景必须带上整份纪要，而不是只靠逐句抽取。
    expect(prompt).toContain("灰度按 5% 流量启动");
    expect(prompt).toContain("退款接口白名单未开通");
    expect(prompt).toContain("补齐白名单");
    expect(prompt).toContain("已通过八项测试");
    expect(prompt).toContain("重炼这场会议的「关键结论」");
    // 明确禁止照抄口语、限定只输出 keyPoints 字段。
    expect(prompt).toContain("严禁直接照抄");
    expect(prompt).toContain('{"keyPoints"');
    expect(prompt).toContain("跨整场会议");
    expect(prompt).toContain("订单查询接口本周已通过八项测试");
  });

  it("keeps the refinement prompt bounded for long meetings", () => {
    const longSegments = Array.from({ length: 2_000 }, (_value, index) =>
      segment(`s${index}`, index * 1_000, index * 1_000 + 999, "一段足够长用来消耗提示词窗口的逐字稿内容。"));
    const prompt = buildKeyPointsPrompt({
      title: "超长会议",
      goals: [],
      notes: [],
      transcript: longSegments,
      previousSummary: {}
    });
    expect(prompt).toContain("会议前、中、后各阶段摘录");
    // 深度提炼必须比整篇纪要更克制：企业推理模型对长提示会撞 180 秒网关上限。
    expect(prompt.length).toBeLessThan(25_000);
  });
});

describe("model provider compatibility", () => {
  const summaryInput = {
    title: meeting.title,
    goals: meeting.goals,
    notes: meeting.notes,
    transcript: meeting.transcript,
    previousSummary: meeting.summary
  };
  const validSummaryPayload = JSON.stringify({
    topics: [], keyPoints: ["最小可用的关键结论"], decisions: [], actionItems: [],
    openQuestions: [], risks: [], nextSteps: []
  });

  it("links evidence to real transcript segments and ignores invented references", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        overview: "接口聯調已完成，後續提交驗收清單。",
        discussionSections: [{
          title: "交付驗收",
          table: { columns: ["項目", "狀態"], rows: [["聯調", "已完成"], ["清單", "待提交"], ["欄數不符"]] },
          points: [
            { heading: "聯調", text: "接口已完成聯調。", evidenceSegmentId: "S1" },
            { heading: "排期", text: "驗收排期仍待確認。", evidenceSegmentId: "S999" }
          ]
        }],
        keyPoints: [
          { text: "接口进展｜已经完成联调", evidenceTime: "1:01:32" },
          { text: "待验收｜验收排期需要确认", evidenceTime: "1:02:44" }
        ],
        actionItems: [{ title: "提交验收清单", owner: "待确认", evidenceSegmentIds: ["S1", "S999", "meeting-line"] }]
      }) } }]
    }), { headers: { "Content-Type": "application/json" } }));
    try {
      const summary = await summarizeWithOpenAICompatible({ baseUrl: "https://example.test", model: "test", options: {} }, "key", {
        ...summaryInput,
        transcript: [segment("meeting-line", 3_692_700, 3_697_000, "接口已经联调完成，需要提交清单。")]
      }, true);
      expect(summary.keyPointTimes).toEqual([3_692_700, null]);
      expect(summary.actionItems[0].evidenceSegmentIds).toEqual(["meeting-line"]);
      expect(summary.overview).toBe("接口联调已完成，后续提交验收清单。");
      expect(summary.discussionSections?.[0]).toEqual({
        title: "交付验收",
        table: { columns: ["项目", "状态"], rows: [["联调", "已完成"], ["清单", "待提交"]] },
        points: [
          { heading: "联调", text: "接口已完成联调。", evidenceSegmentId: "meeting-line" },
          { heading: "排期", text: "验收排期仍待确认。" }
        ]
      });
      expect(fetchMock.mock.calls[0][1]?.body).toContain("[S1 1:01:32]");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("normalizes New API base URLs with or without /v1", () => {
    const base = { baseUrl: "https://new-api.example", options: {} };
    expect(resolveProviderEndpoint(base, "chat/completions"))
      .toBe("https://new-api.example/v1/chat/completions");
    expect(resolveProviderEndpoint({ ...base, baseUrl: "https://new-api.example/v1/" }, "audio/transcriptions"))
      .toBe("https://new-api.example/v1/audio/transcriptions");
  });

  it("uses the standard transcription endpoint and unwraps gateway data", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { text: "测试转录" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }));
    const result = await transcribeRemote({
      baseUrl: "https://new-api.example",
      model: "whisper-1",
      options: { apiFlavor: "new-api" }
    }, "secret", new Uint8Array([1, 2, 3]), "sample.webm");
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://new-api.example/v1/audio/transcriptions"
    ]);
    expect(result.text).toBe("测试转录");
  });

  it("labels WAV transcription uploads with an audio MIME type", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: "测试转录" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }));
    await transcribeRemote({
      baseUrl: "https://new-api.example",
      model: "whisper-1",
      options: { apiFlavor: "new-api" }
    }, "secret", new Uint8Array([1, 2, 3]), "sample.wav");
    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect((form.get("file") as Blob).type).toBe("audio/wav");
  });

  it("tests a full transcription URL by uploading a built-in WAV instead of appending /models", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ text: "" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    const result = await testModelProfile({
      baseUrl: "https://gateway.example/v1/audio/transcriptions",
      kind: "stt",
      transport: "openai-audio",
      model: "whisper-1",
      options: { responseFormat: "json" }
    }, "secret");
    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://gateway.example/v1/audio/transcriptions");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeInstanceOf(FormData);
    expect((init?.body as FormData).get("file")).toBeInstanceOf(Blob);
  });

  it("keeps remote transcription alive beyond a 300-second reverse-proxy timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ text: "已转录" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    await transcribeRemote({
      baseUrl: "https://gateway.example/v1",
      model: "whisper-1",
      // 模拟升级前已保存的旧档案：运行时仍应自动提升到 330 秒。
      options: { timeoutMs: 120_000, responseFormat: "json" }
    }, "secret", new Uint8Array([1, 2, 3]), "sample.webm");
    expect(timeoutSpy).toHaveBeenCalledWith(330_000);
  });

  it("retries a transient gateway 5xx with backoff and succeeds", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({
          error: { code: "", message: "Database error, please contact the administrator (request id: 2026100114402994954)", type: "new_api_error" }
        }), { status: 500, headers: { "content-type": "application/json" } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ text: "重试后成功" }), {
          status: 200, headers: { "content-type": "application/json" }
        }));
      const pending = transcribeRemote({
        baseUrl: "https://new-api.example",
        model: "whisper-1",
        options: { responseFormat: "json" }
      }, "secret", new Uint8Array([1, 2, 3]), "chunk-76.wav", "zh");
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.text).toBe("重试后成功");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails with the gateway message and request id after exhausting transcription retries", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
        JSON.stringify({ error: { message: "upstream error" } }),
        { status: 502, headers: { "content-type": "application/json", "x-request-id": "req-abc-123" } }
      ));
      const pending = transcribeRemote({
        baseUrl: "https://new-api.example",
        model: "whisper-1",
        options: { responseFormat: "json" }
      }, "secret", new Uint8Array([1, 2, 3]), "chunk-0.wav", "zh");
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).rejects.toThrow(/502 upstream error（request id: req-abc-123）/);
      await expect(pending).rejects.toThrow(/已自动重试 2 次仍失败/);
      const failure = await pending.catch((error) => error);
      // retryable 标记驱动导入队列的 waiting_for_network 断点自动续跑。
      expect(failure?.retryable).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("grows the import auto-resume backoff and caps it at five minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(nextTranscriptionResumeDelayMs))
      .toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
  });

  it("does not retry transcription auth failures", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unauthorized", { status: 401 }));
    const pending = transcribeRemote({
      baseUrl: "https://gateway.example/v1",
      model: "whisper-1"
    }, "bad-secret", new Uint8Array([1, 2, 3]), "chunk-0.wav");
    // 4xx 配置类错误既不重试，也不带 retryable（导入队列应立即失败而非自动续跑）。
    await expect(pending).rejects.toThrow(/401 unauthorized/);
    const failure = await pending.catch((error) => error);
    expect(failure?.retryable).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries fast network failures before giving up", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ text: "网络恢复" }), {
          status: 200, headers: { "content-type": "application/json" }
        }));
      const pending = transcribeRemote({
        baseUrl: "https://gateway.example/v1",
        model: "whisper-1"
      }, "secret", new Uint8Array([1, 2, 3]), "chunk-1.wav", "zh");
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.text).toBe("网络恢复");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses Anthropic's native Messages API for Claude presets", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: "text", text: validSummaryPayload }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await summarizeWithOpenAICompatible({
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      options: { apiFlavor: "anthropic" }
    }, "anthropic-secret", summaryInput);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("anthropic-secret");
  });

  it("retries without response_format when the gateway rejects the field", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("response_format is not supported", { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: validSummaryPayload } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    await summarizeWithOpenAICompatible({
      baseUrl: "https://gateway.example/v1",
      model: "gpt-test"
    }, "secret", summaryInput);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(firstBody.response_format).toEqual({ type: "json_object" });
    expect(secondBody.response_format).toBeUndefined();
  });

  it("does not retry unrecoverable auth failures", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unauthorized", { status: 401 }));
    await expect(summarizeWithOpenAICompatible({
      baseUrl: "https://api.example/v1",
      model: "gpt-test"
    }, "bad-secret", summaryInput)).rejects.toThrow(/401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses Gemini's native generateContent API for Gemini presets", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: validSummaryPayload }] } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await summarizeWithOpenAICompatible({
      baseUrl: "https://generativelanguage.googleapis.com",
      model: "gemini-3.6-flash",
      options: { apiFlavor: "gemini" }
    }, "gemini-secret", summaryInput);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:streamGenerateContent?alt=sse");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("gemini-secret");
  });

  it("routes PT checkpoints to Python and GGML/GGUF to whisper.cpp", () => {
    expect(describeLocalModel("/models/small.pt")?.engine).toBe("whisper-python");
    expect(describeLocalModel("/models/ggml-small.bin")?.engine).toBe("whisper-cpp");
    expect(describeLocalModel("/models/model.gguf")?.engine).toBe("whisper-cpp");
    expect(describeLocalModel("/models/model.onnx")).toBeNull();
  });

  it("does not discover unrelated small .bin files as Whisper models", async () => {
    expect(looksLikeWhisperModel("/Downloads/data.bin", 5_000_000)).toBe(false);
    expect(looksLikeWhisperModel("/Downloads/ggml-small.bin", 488_000_000)).toBe(true);
    expect(looksLikeWhisperModel("/Downloads/small.pt", 461_000_000)).toBe(true);
  });

  it("offers the grouped Whisper catalog with sha256 digests", async () => {
    const catalog = await listDownloadableModels("/nonexistent/minuteflow-model-catalog");
    expect(catalog.map((model) => model.id)).toEqual([
      "ggml-tiny",
      "ggml-base",
      "ggml-small",
      "ggml-medium",
      "ggml-large-v3-turbo-q5_0",
      "ggml-large-v3-turbo",
      "ggml-large-v3",
      "ggml-medium-q5_0",
      "ggml-medium-q8_0",
      "ggml-large-v3-q5_0",
      "ggml-large-v3-turbo-q8_0",
      "ggml-tiny.en",
      "ggml-base.en",
      "ggml-small.en",
      "ggml-medium.en",
      "sense-voice-2024-07-17-int8",
      "paraformer-zh-2023-09-14-int8",
      "parakeet-tdt-v2-en-int8",
      "parakeet-tdt-v3-euro-int8",
      "qwen3-asr-0.6b",
      "diarization-pyannote-segmentation",
      "diarization-eres2netv2-zh"
    ]);
    // Whisper 项全部走 whisper-cpp 且单文件；ASR bundle 按族分组。
    expect(catalog.filter((model) => model.group !== "diarization" && !model.files?.length)
      .every((model) => model.engine === "whisper-cpp" && model.installed === false)).toBe(true);
    // 摘要算法必须是 sha256（体积与 HuggingFace 官方仓库逐一核对）。
    expect(catalog.every((model) => model.digestAlgorithm === "sha256")).toBe(true);
    // 三组展示：多语言推荐 7 款 + 轻量量化 4 款 + 英文专用 4 款。
    expect(catalog.filter((model) => model.group === "multilingual")).toHaveLength(7);
    expect(catalog.filter((model) => model.group === "quantized")).toHaveLength(4);
    expect(catalog.filter((model) => model.group === "english")).toHaveLength(4);
    expect(catalog.find((model) => model.id === "ggml-base")?.sizeBytes).toBe(147_951_465);
    expect(catalog.find((model) => model.id === "ggml-large-v3")?.sizeBytes).toBe(3_095_033_483);
    expect(catalog.find((model) => model.id === "ggml-medium-q5_0")?.sizeBytes).toBe(539_212_467);
    expect(catalog.find((model) => model.id === "ggml-medium.en")?.sizeBytes).toBe(1_533_774_781);
  });

  it("offers SenseVoice / Parakeet / Qwen3-ASR bundles with per-file digests", async () => {
    const catalog = await listDownloadableModels("/nonexistent/minuteflow-model-catalog");
    const senseVoice = catalog.find((model) => model.id === "sense-voice-2024-07-17-int8");
    const parakeetV2 = catalog.find((model) => model.id === "parakeet-tdt-v2-en-int8");
    const parakeetV3 = catalog.find((model) => model.id === "parakeet-tdt-v3-euro-int8");
    const qwen3 = catalog.find((model) => model.id === "qwen3-asr-0.6b");
    // SenseVoice：单模型 + 词表，摘要取自 HuggingFace LFS 元数据。
    expect(senseVoice).toMatchObject({
      engine: "sense-voice",
      group: "sense-voice",
      format: "ONNX",
      sizeBytes: 239_549_735,
      license: "Apache-2.0",
      installed: false
    });
    expect(senseVoice?.files?.map((file) => file.remoteFileName)).toEqual(["model.int8.onnx", "tokens.txt"]);
    expect(senseVoice?.files?.[0]).toMatchObject({
      sizeBytes: 239_233_841,
      digest: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"
    });
    // Parakeet v2/v3：NeMo TDT 三件套 + 词表；v2 纯英文，v3 覆盖欧洲语言。
    for (const [model, total] of [[parakeetV2, 661_287_426], [parakeetV3, 670_513_304]] as const) {
      expect(model?.engine).toBe("parakeet-tdt");
      expect(model?.group).toBe("parakeet");
      expect(model?.license).toBe("CC-BY-4.0");
      expect(model?.sizeBytes).toBe(total);
      expect(model?.files?.map((file) => file.remoteFileName).sort()).toEqual([
        "decoder.int8.onnx", "encoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"
      ]);
      expect(model?.files?.every((file) => /^[0-9a-f]{64}$/.test(file.digest))).toBe(true);
    }
    // Qwen3-ASR：PyTorch bundle，逐文件 sha256，模型权重单文件 ~1.9GB。
    expect(qwen3).toMatchObject({
      engine: "qwen3-asr",
      group: "qwen3",
      license: "Apache-2.0",
      sizeBytes: 1_880_558_733
    });
    expect(qwen3?.files?.find((file) => file.remoteFileName === "model.safetensors")).toMatchObject({
      sizeBytes: 1_876_091_704,
      digest: "79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea"
    });
  });

  it("offers verified diarization models with per-source direct URLs", async () => {
    const catalog = await listDownloadableModels("/nonexistent/minuteflow-model-catalog");
    const segmentation = catalog.find((model) => model.id === "diarization-pyannote-segmentation");
    const embedding = catalog.find((model) => model.id === "diarization-eres2netv2-zh");
    expect(segmentation).toMatchObject({
      group: "diarization",
      engine: "diarization",
      format: "ONNX",
      sizeBytes: 1_540_506,
      digest: "d582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d"
    });
    expect(embedding).toMatchObject({
      group: "diarization",
      sizeBytes: 71_441_526,
      // 摘要与 sherpa-onnx 官方 release checksum.txt 一致。
      digest: "bf1a75b9930474cf3389ef415e6e5d38ca96fea4a3a00f7e301d080a58ee2239"
    });
    // 分离模型远端文件名（model.int8.onnx）与本地存储名不同：模板替换必须用远端名。
    expect(buildModelDownloadUrl(segmentation!, "https://cdn.example.com/{fileName}")).toBe(
      "https://cdn.example.com/model.int8.onnx"
    );
  });

  it("builds download URLs from mirror hosts and {fileName} templates", () => {
    const item = { fileName: "ggml-base.bin", repo: "ggerganov/whisper.cpp" };
    // HF 兼容站点根地址：换域名即可用，路径与官方一致。
    expect(buildModelDownloadUrl(item, "https://hf-mirror.com")).toBe(
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true"
    );
    expect(buildModelDownloadUrl(item, "https://huggingface.co/")).toBe(
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true"
    );
    // 含 {fileName} 占位符的链接模板按字面替换。
    expect(buildModelDownloadUrl(item, "https://cdn.example.com/models/{fileName}")).toBe(
      "https://cdn.example.com/models/ggml-base.bin"
    );
    // 缺省 repo 回落到官方仓库名；空源返回 null。
    expect(buildModelDownloadUrl({ fileName: "ggml-tiny.bin" }, "https://hf.example.com")).toContain(
      "https://hf.example.com/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin"
    );
    expect(buildModelDownloadUrl(item, "   ")).toBeNull();
  });

  // 以下下载用例会触发真实的环境探测（spawn python 探包），放宽 vitest 默认 5 秒超时。
  it("falls back to the mirror source when the official source is unreachable", { timeout: 30_000 }, async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-source-"));
    await expect(downloadModel("ggml-base", directory)).rejects.toThrow("模型下载失败");
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true",
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true"
    ]);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("tries the selected custom source first, then the built-in presets", { timeout: 30_000 }, async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-custom-"));
    await expect(downloadModel("ggml-tiny", directory, () => {}, {
      sourceKind: "custom",
      customBase: "https://mirror.internal/whisper/{fileName}"
    })).rejects.toThrow("模型下载失败");
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://mirror.internal/whisper/ggml-tiny.bin",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin?download=true",
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin?download=true"
    ]);
  });

  it("rejects mismatched digests and cleans up temporary files across sources", { timeout: 30_000 }, async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-digest-"));
    await expect(downloadModel("ggml-base", directory)).rejects.toThrow("模型下载失败");
    // 两个预设源各尝试一次（摘要不符也视作该源失败并换源），且不留下 .download 半截文件。
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("downloads a model from a custom direct link without digest verification", { timeout: 30_000 }, async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes));
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-url-"));
    const events: Array<{ status: string; modelId: string }> = [];
    const model = await downloadFromUrl("https://example.com/models/my-whisper.bin", directory, (progress) => events.push(progress));
    expect(model.engine).toBe("whisper-cpp");
    expect(model.name).toBe("my-whisper.bin");
    await expect(readFile(path.join(directory, "my-whisper.bin"))).resolves.toEqual(Buffer.from(bytes));
    expect(events.some((event) => event.status === "ready")).toBe(true);
    expect(events.every((event) => event.modelId === "custom:my-whisper.bin")).toBe(true);
  });

  it("preserves the installed model when downloading a custom link with the same filename", { timeout: 30_000 }, async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes));
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-url-collision-"));
    const installed = path.join(directory, "ggml-base.bin");
    await writeFile(installed, "installed model");
    const model = await downloadFromUrl("https://example.com/models/ggml-base.bin", directory);
    expect(model.path).not.toBe(installed);
    await expect(readFile(installed, "utf8")).resolves.toBe("installed model");
    await expect(readFile(model.path)).resolves.toEqual(Buffer.from(bytes));
  });

  it("rejects custom links that do not point at a model file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-model-url-invalid-"));
    await expect(downloadFromUrl("https://example.com/models/notes.txt", directory)).rejects.toThrow(".pt、.bin 或 .gguf");
    await expect(downloadFromUrl("ftp://example.com/models/ggml-base.bin", directory)).rejects.toThrow("http(s)");
    await expect(downloadFromUrl("not-a-url", directory)).rejects.toThrow("下载链接无效");
  });
});

describe("desktop online updates", () => {
  const updateManifest = {
    schemaVersion: 1,
    version: "0.2.0",
    platform: "darwin",
    architectures: ["arm64"],
    publishedAt: "2026-08-02T06:20:37Z",
    notes: "更新说明",
    downloadUrl: "../downloads/macos/latest/",
    releasePageUrl: "https://github.com/vibeforge2014/minuteflow/releases/tag/v0.2.0",
    assetUrl: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/app.dmg",
    sha256: "abc"
  };

  const windowsManifest = {
    ...updateManifest,
    platform: "win32",
    architectures: ["x64"],
    downloadUrl: "../downloads/windows/latest/",
    assetUrl: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/MinuteFlow-Setup.exe"
  };

  it("compares stable and prerelease semantic versions", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("v0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("0.2.0-beta.2", "0.2.0-beta.1")).toBe(1);
    expect(compareVersions("0.2.0", "0.2.0-beta.2")).toBe(1);
  });

  it("compares macOS and Windows dotted system versions", () => {
    expect(compareSystemVersions("14.2.1", "14.2")).toBe(1);
    expect(compareSystemVersions("10.0.19045", "10.0.19045.0")).toBe(0);
    expect(compareSystemVersions("10.0.19044", "10.0.19045")).toBe(-1);
    expect(() => compareSystemVersions("14.2-beta", "14.2")).toThrow("系统版本号格式无效");
  });

  it("selects per-platform manifest sources and rejects other platforms", () => {
    expect(updateManifestUrls("darwin")[0]).toContain("latest-macos.json");
    expect(updateManifestUrls("win32")[0]).toContain("latest-windows.json");
    expect(updateManifestUrls("linux")).toEqual([]);
    expect(() => validateUpdateManifest(updateManifest, { platform: "win32" }))
      .toThrow("更新清单不是 Windows 版本。");
  });

  it("rejects update manifests that point outside official HTTPS hosts", () => {
    expect(() => validateUpdateManifest({
      ...updateManifest,
      downloadUrl: "https://example.com/app.dmg"
    })).toThrow("受信任");
    expect(() => validateUpdateManifest({
      ...windowsManifest,
      assetUrl: "http://example.com/MinuteFlow-Setup.exe"
    }, { platform: "win32" })).toThrow("受信任");
  });

  it("accepts the site-hosted dl/ asset URLs used by sync-release-assets", () => {
    const manifest = validateUpdateManifest({
      ...updateManifest,
      assetUrl: "https://zensoft.top/minuteflow/dl/v0.2.0/MinuteFlow-0.2.0-macOS-arm64.dmg"
    });
    expect(manifest.assetUrl).toBe("https://zensoft.top/minuteflow/dl/v0.2.0/MinuteFlow-0.2.0-macOS-arm64.dmg");
    expect(() => validateUpdateManifest({
      ...windowsManifest,
      assetUrl: "https://zensoft.top/minuteflow/dl/v0.2.0/MinuteFlow-Setup-0.2.0-Windows-x64.exe"
    }, { platform: "win32" })).not.toThrow();
  });

  it("detects a newer compatible macOS release from the website manifest", async () => {
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "darwin",
      arch: "arm64",
      fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify(updateManifest), {
        status: 200,
        headers: { "content-type": "application/json" }
      }))
    });
    expect(result).toMatchObject({
      status: "available",
      currentVersion: "0.1.1",
      update: { version: "0.2.0", platform: "darwin" }
    });
  });

  it("does not offer a release that requires a newer operating system", async () => {
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "darwin",
      arch: "arm64",
      systemVersion: "13.6.9",
      fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ...updateManifest,
        minimumSystemVersion: "14.2"
      }), { status: 200 }))
    });
    expect(result).toMatchObject({
      status: "unsupported",
      update: { version: "0.2.0", minimumSystemVersion: "14.2" }
    });
    expect(result.message).toContain("当前系统为 13.6.9");
  });

  it("falls back to the official GitHub release when the website manifest is unavailable", async () => {
    const githubRelease = {
      tag_name: "v0.2.0",
      published_at: "2026-08-03T00:00:00Z",
      html_url: "https://github.com/vibeforge2014/minuteflow/releases/tag/v0.2.0",
      body: "修复与改进",
      assets: [{
        name: "MinuteFlow-0.2.0-macOS-arm64.dmg",
        browser_download_url: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/MinuteFlow-0.2.0-macOS-arm64.dmg",
        digest: "sha256:1234"
      }]
    };
    expect(normalizeGitHubRelease(githubRelease, { platform: "darwin", arch: "arm64" })).toMatchObject({
      version: "0.2.0",
      architectures: ["arm64"],
      sha256: "1234"
    });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(githubRelease), { status: 200 }));
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "darwin",
      arch: "arm64",
      fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: "available", update: { version: "0.2.0" } });
  });

  it("detects a newer Windows release from the website manifest", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify(windowsManifest), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "win32",
      arch: "x64",
      fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://zensoft.top/minuteflow/releases/latest-windows.json",
      expect.anything()
    );
    expect(result).toMatchObject({
      status: "available",
      update: { version: "0.2.0", platform: "win32", architectures: ["x64"] }
    });
  });

  it("picks the squirrel setup executable from a GitHub release for Windows", async () => {
    const githubRelease = {
      tag_name: "v0.2.0",
      published_at: "2026-08-03T00:00:00Z",
      html_url: "https://github.com/vibeforge2014/minuteflow/releases/tag/v0.2.0",
      body: "修复与改进",
      assets: [
        { name: "RELEASES", browser_download_url: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/RELEASES" },
        { name: "minuteflow-0.2.0-full.nupkg", browser_download_url: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/minuteflow-0.2.0-full.nupkg" },
        {
          name: "MinuteFlow-Setup.exe",
          browser_download_url: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/MinuteFlow-Setup.exe",
          digest: "sha256:abcd"
        }
      ]
    };
    expect(normalizeGitHubRelease(githubRelease, { platform: "win32", arch: "x64" })).toMatchObject({
      version: "0.2.0",
      platform: "win32",
      architectures: ["x64"],
      assetUrl: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/MinuteFlow-Setup.exe"
    });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(githubRelease), { status: 200 }));
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "win32",
      arch: "x64",
      fetchImpl
    });
    expect(result).toMatchObject({
      status: "available",
      update: { assetUrl: "https://github.com/vibeforge2014/minuteflow/releases/download/v0.2.0/MinuteFlow-Setup.exe" }
    });
  });

  it("reports unsupported platforms without any network request", async () => {
    const fetchImpl = vi.fn();
    const result = await checkForAppUpdate({
      currentVersion: "0.1.1",
      platform: "linux",
      arch: "x64",
      fetchImpl
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "unsupported" });
  });

  it("picks only the platform installer from official HTTPS URLs", () => {
    expect(resolveUpdateAsset(updateManifest, "darwin")).toEqual({
      url: updateManifest.assetUrl,
      fileName: "app.dmg"
    });
    expect(resolveUpdateAsset(windowsManifest, "win32").fileName).toBe("MinuteFlow-Setup.exe");
    // 下载页地址不是安装包：不能拿它做应用内下载。
    expect(() => resolveUpdateAsset({
      ...updateManifest, assetUrl: "", downloadUrl: "https://zensoft.top/minuteflow/downloads/macos/latest/"
    }, "darwin")).toThrow("可下载的安装包地址");
    // 非官方宿主必须被拒绝。
    expect(() => resolveUpdateAsset({
      ...updateManifest, assetUrl: "https://evil.example.com/app.dmg"
    }, "darwin")).toThrow("可下载的安装包地址");
    // 平台与扩展名不匹配（Windows 的 exe 不能当 macOS 安装包）。
    expect(() => resolveUpdateAsset(windowsManifest, "darwin")).toThrow("可下载的安装包地址");
  });

  it("downloads the installer and verifies its sha256 before exposing it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-update-download-"));
    const payload = Buffer.from("signed-notarized-installer");
    const digest = createHash("sha256").update(payload).digest("hex");
    const progress: number[] = [];
    const fetchImpl = vi.fn(async () => new Response(payload, {
      status: 200,
      headers: { "content-length": String(payload.length) }
    }));
    const result = await downloadUpdateInstaller({
      update: { ...updateManifest, sha256: digest },
      platform: "darwin",
      directory,
      fetchImpl,
      onProgress: ({ receivedBytes }) => progress.push(receivedBytes)
    });
    expect(result).toMatchObject({ fileName: "app.dmg", sizeBytes: payload.length, verified: true });
    expect(await sha256File(result.path)).toBe(digest);
    expect(progress.at(-1)).toBe(payload.length);
    await rm(directory, { recursive: true, force: true });
  });

  it("deletes the partial download when the digest does not match", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-update-bad-digest-"));
    const fetchImpl = async () => new Response(Buffer.from("tampered"), {
      status: 200,
      headers: { "content-length": "8" }
    });
    await expect(downloadUpdateInstaller({
      update: { ...updateManifest, sha256: "0".repeat(64) },
      platform: "darwin",
      directory,
      fetchImpl
    })).rejects.toThrow("SHA-256 不匹配");
    expect(await readdir(directory)).toEqual([]);
    await rm(directory, { recursive: true, force: true });
  });

  it("refuses to expose an installer when the manifest has no digest", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "minuteflow-update-no-digest-"));
    const fetchImpl = async () => new Response(Buffer.from("payload"), {
      status: 200,
      headers: { "content-length": "7" }
    });
    await expect(downloadUpdateInstaller({
      update: { ...updateManifest, sha256: "" },
      platform: "darwin",
      directory,
      fetchImpl
    })).rejects.toThrow("缺少安装包校验值");
    expect(await readdir(directory)).toEqual([]);
    await rm(directory, { recursive: true, force: true });
  });
});

describe("visual summary schema and capability gates", () => {
  const visualPayload = {
    schemaVersion: 1,
    title: "產品週會視覺紀要",
    subtitle: "聚焦登入改版與灰度上線",
    sections: [
      {
        id: "decision-table",
        number: 4,
        title: "方案對比",
        tone: "amber",
        layout: "table",
        table: {
          columns: ["方案", "結論"],
          rows: [["A 方案", "優先驗證"], ["B 方案", "暫緩"]]
        }
      },
      {
        id: "final-callout",
        number: 5,
        title: "會議定調",
        tone: "green",
        layout: "callout",
        callout: "先以 5% 流量灰度，再根據資料決定擴量。"
      }
    ]
  } as const;

  it("validates, renumbers, and normalizes all generated copy to Simplified Chinese", () => {
    const result = validateVisualSummary(visualPayload, {
      sourceSummaryUpdatedAt: "2026-08-24T08:00:00.000Z",
      generatedAt: "2026-08-24T08:01:00.000Z"
    });
    expect(result.title).toBe("产品周会视觉纪要");
    expect(result.sections.map((section) => section.number)).toEqual([1, 2]);
    expect(result.sections[0].table?.columns).toEqual(["方案", "结论"]);
    expect(result.sections[1].callout).toContain("数据");
    expect(simplifyChinese("聚焦核心任务與核心結論")).toBe("聚焦核心任务与核心结论");
  });

  it("normalizes the ASR variant 什幺 to 什么 without touching standalone 幺", () => {
    expect(simplifyChinese("为什幺会出现这种情况，做什幺事")).toBe("为什么会出现这种情况，做什么事");
    expect(simplifyChinese("家里的老幺和幺妹")).toBe("家里的老幺和幺妹");
  });

  it("tolerates string-serialized section numbers and schemaVersion from compatible gateways", () => {
    const result = validateVisualSummary({
      ...visualPayload,
      schemaVersion: "1",
      sections: [
        { ...visualPayload.sections[0], number: "1" },
        { ...visualPayload.sections[1], number: "02" }
      ]
    });
    expect(result.sections.map((section) => section.number)).toEqual([1, 2]);
  });

  it("falls back gracefully when the model reports an unparsable section number", () => {
    const result = validateVisualSummary({
      ...visualPayload,
      sections: [
        { ...visualPayload.sections[0], number: "一" },
        { ...visualPayload.sections[1], number: null }
      ]
    });
    expect(result.sections.map((section) => section.number)).toEqual([1, 2]);
  });

  it("rejects markup, URLs, oversized tables, and mismatched row widths", () => {
    expect(() => validateVisualSummary({
      ...visualPayload,
      subtitle: "https://example.com/report"
    })).toThrow(/结构不合法/);
    expect(() => validateVisualSummary({
      ...visualPayload,
      sections: [{
        ...visualPayload.sections[0],
        table: { columns: ["方案", "结论"], rows: [["缺一列"]] }
      }]
    })).toThrow(/结构不合法/);
    expect(() => validateVisualSummary({
      ...visualPayload,
      sections: [{
        ...visualPayload.sections[0],
        table: { columns: ["方案", "结论"], rows: Array.from({ length: 6 }, () => ["A", "通过"]) }
      }]
    })).toThrow(/结构不合法/);
  });

  it("invalidates verification when endpoint, protocol, or model settings change", () => {
    const base = {
      id: "visual-profile",
      transport: "openai-compatible",
      baseUrl: "https://gateway.example/v1",
      model: "gpt-visual",
      options: { apiFlavor: "openai", chatEndpoint: "chat/completions", visualSummaryEnabled: true }
    };
    const verified = {
      ...base,
      options: {
        ...base.options,
        visualSummaryVerifiedAt: "2026-08-24T08:00:00.000Z",
        visualSummaryVerifiedFingerprint: visualSummaryProfileFingerprint(base)
      }
    };
    expect(isVisualSummaryProfileVerified(verified)).toBe(true);
    expect(isVisualSummaryProfileVerified({ ...verified, model: "gpt-visual-v2" })).toBe(false);
    expect(isVisualSummaryProfileVerified({ ...verified, baseUrl: "https://other.example/v1" })).toBe(false);
  });

  it("builds the second-stage request from ordinary minutes without transcript or audio", () => {
    const prompt = buildVisualSummaryPrompt({
      title: "发布复盘",
      participants: ["刘婷", "周哲"],
      summary: meeting.summary,
      transcript: "THIS MUST NEVER LEAVE THE DEVICE",
      audio: "AUDIO-BYTES"
    });
    expect(prompt).toContain("发布复盘");
    expect(prompt).toContain("普通纪要");
    expect(prompt).not.toContain("THIS MUST NEVER LEAVE THE DEVICE");
    expect(prompt).not.toContain("AUDIO-BYTES");
  });

  it("performs a real schema validation during connection test", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(visualPayload) } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await testModelProfile({
      id: "visual-profile",
      kind: "llm",
      transport: "openai-compatible",
      baseUrl: "https://gateway.example/v1",
      model: "gpt-visual",
      options: { apiFlavor: "openai", visualSummaryEnabled: true }
    }, "secret");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.visualSummaryVerifiedAt).toBeTruthy();
    expect(result.visualSummaryVerifiedFingerprint).toBeTruthy();
  });

  it("keeps the ordinary summary when visual generation fails and marks an older visual stale", () => {
    const current = simplifySummary({
      ...meeting.summary,
      updatedAt: "2026-08-24T08:00:00.000Z",
      visualSummary: validateVisualSummary(visualPayload, {
        sourceSummaryUpdatedAt: "2026-08-24T08:00:00.000Z"
      })
    });
    const incoming = {
      ...meeting.summary,
      decisions: ["改为周五发布"],
      updatedAt: "2026-08-24T09:00:00.000Z"
    };
    const merged = mergeSummaryRevision(current, incoming);
    expect(merged.decisions).toEqual(["改为周五发布"]);
    expect(merged.visualSummary?.stale).toBe(true);
  });

  it("generates a validated visual summary through the compatible provider", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(visualPayload) } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await generateVisualSummaryWithOpenAICompatible({
      id: "visual-profile",
      transport: "openai-compatible",
      baseUrl: "https://gateway.example/v1",
      model: "gpt-visual",
      options: { apiFlavor: "openai" }
    }, "secret", {
      title: meeting.title,
      participants: meeting.participants,
      summary: { ...meeting.summary, updatedAt: "2026-08-24T08:00:00.000Z" }
    });
    expect(result.schemaVersion).toBe(1);
    expect(result.providerProfileId).toBe("visual-profile");
    expect(result.sourceSummaryUpdatedAt).toBe("2026-08-24T08:00:00.000Z");
  });
});

describe("export formatting", () => {
  it("renders all required meeting-note sections", () => {
    const output = markdown(meeting);
    expect(output).toContain("# 产品同步会");
    expect(output).toContain("## 已确认决策");
    expect(output).toContain("## 行动项");
    expect(output).toContain("**刘婷**：决定周四完成灰度发布。");
  });

  it("uses SRT and VTT timestamp separators correctly", () => {
    expect(subtitle(meeting, "srt")).toContain("00:00:01,250 --> 00:00:04,500");
    expect(subtitle(meeting, "vtt")).toContain("00:00:01.250 --> 00:00:04.500");
  });
});

describe("database transcript diff persistence", () => {
  const buildMeeting = (id: string, transcript: TranscriptSegment[]): Meeting => ({
    ...meeting,
    id,
    transcript
  });

  it("applies segment insert/update/delete incrementally and keeps FTS in sync", () => {
    const id = `diff-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(buildMeeting(id, [
      segment(`${id}-a`, 0, 4_000, "保留的段落"),
      segment(`${id}-b`, 4_000, 8_000, "将被删除的段落"),
      segment(`${id}-c`, 8_000, 12_000, "将被改写的段落")
    ]));
    let stored = loadMeeting(id);
    expect(stored?.transcript.map((item) => item.text))
      .toEqual(["保留的段落", "将被删除的段落", "将被改写的段落"]);

    // 差量保存：删 b、改 c、追加 d——不应影响其余行。
    saveMeeting(buildMeeting(id, [
      segment(`${id}-a`, 0, 4_000, "保留的段落"),
      segment(`${id}-c`, 8_000, 12_000, "已经改写的段落"),
      segment(`${id}-d`, 12_000, 16_000, "追加的段落")
    ]));
    stored = loadMeeting(id);
    expect(stored?.transcript.map((item) => item.text))
      .toEqual(["保留的段落", "已经改写的段落", "追加的段落"]);

    // 全文检索索引随保存同步：句首/句中任意中文子串均可搜到，被删除的文本搜不到。
    expect(listMeetings("已经改写").some((item) => item.id === id)).toBe(true);
    expect(listMeetings("改写的段").some((item) => item.id === id)).toBe(true);
    expect(listMeetings("将被删除").some((item) => item.id === id)).toBe(false);
  });

  it("SQLite 会议检索支持中文句中子串、多词与相关度排序，且不被 JSON 键名误命中", () => {
    const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const zhOnlyId = `search-zh-${suffix}`;
    const titleHitId = `search-title-${suffix}`;
    const bodyHitId = `search-body-${suffix}`;

    saveMeeting({
      ...buildMeeting(zhOnlyId, [segment(`${zhOnlyId}-s1`, 0, 4_000, "今天讨论供应链备货方案和交付节奏")]),
      title: "季度供应链对齐会",
      participants: ["赵六"],
      summary: {
        overview: "明确了备货安全库存红线",
        topics: ["备货"],
        keyPoints: ["缩短交付周期"],
        decisions: [],
        actionItems: [{ id: `act-${suffix}`, title: "核对库存台账", owner: "赵六", dueDate: "周五", status: "todo", done: false }],
        openQuestions: [],
        risks: [],
        nextSteps: [],
        stale: false
      }
    });

    saveMeeting({
      ...buildMeeting(bodyHitId, [segment(`${bodyHitId}-s1`, 0, 4_000, "附带提到了极光计划的测试安排")]),
      title: "常规研发同步",
      scheduledAt: "2026-09-02T10:00:00+08:00"
    });

    saveMeeting({
      ...buildMeeting(titleHitId, [segment(`${titleHitId}-s1`, 0, 4_000, "会议正常推进")]),
      title: "极光计划专项评审",
      scheduledAt: "2026-09-01T10:00:00+08:00"
    });

    // 中文句中子串与跨字段多词匹配
    expect(listMeetings("供应链备货").some((item) => item.id === zhOnlyId)).toBe(true);
    expect(listMeetings("库存台账").some((item) => item.id === zhOnlyId)).toBe(true);
    expect(listMeetings("赵六 交付周期").some((item) => item.id === zhOnlyId)).toBe(true);

    // JSON 键名、布尔值与单英文字母绝不误命中纯中文会议
    for (const noise of ["actionItems", "stale", "todo", "false", "a", "t", "s"]) {
      expect(listMeetings(noise).some((item) => item.id === zhOnlyId)).toBe(false);
    }

    // 相关度排序：标题命中优先于仅逐字稿命中（即便逐字稿命中的会议时间更新）
    const ranked = listMeetings("极光计划").filter((item) => item.id === titleHitId || item.id === bodyHitId);
    expect(ranked.map((item) => item.id)).toEqual([titleHitId, bodyHitId]);
  });

  it("软删会议不会被迟到的整场保存复活，也不会被写回旧标题", () => {
    const id = `softdelete-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(buildMeeting(id, [segment(`${id}-a`, 0, 4_000, "删除前的段落")]));
    softDeleteMeeting(id);
    // 模拟删除后仍在途的渲染层防抖保存：带着新标题的旧快照。
    saveMeeting({ ...buildMeeting(id, [segment(`${id}-a`, 0, 4_000, "删除前的段落")]), title: "迟到的保存" }, { preserveNewerSegments: true });
    const stored = loadMeeting(id);
    expect(stored?.deletedAt).toBeTruthy();
    expect(stored?.title).toBe("产品同步会");
  });

  it("渲染层旧快照不会删掉快照之后由后台写入的新段落", () => {
    const id = `concurrent-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const original = segment(`${id}-a`, 0, 4_000, "原有段落");
    saveMeeting(buildMeeting(id, [original]));
    // 渲染层在 1 分钟前生成的快照（真实场景里是防抖窗口开始时的内存态）。
    const staleSnapshot = {
      ...buildMeeting(id, [original]),
      updatedAt: new Date(Date.now() - 60_000).toISOString()
    };
    // 后台导入在这之后落盘了一段新转写。
    saveMeeting(buildMeeting(id, [original, segment(`${id}-new`, 4_000, 8_000, "后台新段落")]));
    saveMeeting(staleSnapshot, { preserveNewerSegments: true });
    expect(loadMeeting(id)?.transcript.map((item) => item.text)).toContain("后台新段落");
  });

  it("round-trips visual summary JSON without dropping fields from older meeting records", () => {
    const id = `visual-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const visualSummary = validateVisualSummary({
      schemaVersion: 1,
      title: "发布复盘视觉纪要",
      subtitle: "聚焦决策、风险和下一步",
      sections: [{
        id: "final",
        number: 1,
        title: "会议定调",
        tone: "green",
        layout: "callout",
        callout: "周四先以 5% 流量灰度发布。"
      }]
    }, { sourceSummaryUpdatedAt: "2026-08-24T08:00:00.000Z" });
    saveMeeting({
      ...buildMeeting(id, meeting.transcript),
      summary: { ...meeting.summary, updatedAt: "2026-08-24T08:00:00.000Z", visualSummary }
    });
    const stored = loadMeeting(id);
    expect(stored?.summary.visualSummary).toMatchObject({
      schemaVersion: 1,
      title: "发布复盘视觉纪要",
      sourceSummaryUpdatedAt: "2026-08-24T08:00:00.000Z",
      stale: false
    });
  });

  it("stores voiceprint vectors locally, replaces a same-source sample, and forgets by name", () => {
    const id = `voiceprint-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const name = `测试发言人-${id}`;
    saveMeeting(buildMeeting(id, [segment(`${id}-speaker`, 0, 5_000, "用于声纹学习的片段") ]));
    saveVoiceprintSample({
      name,
      modelKey: "speaker-model.onnx",
      embedding: new Float32Array([1, 0.25, -0.5]),
      sourceMeetingId: id,
      sourceSpeakerId: "speaker-1"
    });
    saveVoiceprintSample({
      name,
      modelKey: "speaker-model.onnx",
      embedding: new Float32Array([0.9, 0.2, -0.45]),
      sourceMeetingId: id,
      sourceSpeakerId: "speaker-1"
    });
    const samples = listVoiceprintSamples("speaker-model.onnx").filter((item) => item.name === name);
    expect(samples).toHaveLength(1);
    expect(Array.from(samples[0].embedding)).toEqual([expect.closeTo(0.9), expect.closeTo(0.2), expect.closeTo(-0.45)]);
    expect(listVoiceprintPeople()).toContainEqual(expect.objectContaining({ name, sampleCount: 1 }));
    expect(deleteVoiceprintPerson(name)).toEqual({ deleted: 1 });
    expect(listVoiceprintPeople().some((person) => person.name === name)).toBe(false);
  });
});

describe("chat system prompt", () => {
  it("packs meeting context and groundedness rules into the prompt", () => {
    const prompt = buildChatSystemPrompt({
      title: "季度复盘",
      participants: ["小林", "小周"],
      goals: ["对齐下季度目标"],
      notes: [],
      summary: { topics: [], keyPoints: ["Q3 增长 12%"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false },
      transcriptText: "[00:10] 小林：Q3 增长 12%。"
    });
    expect(prompt).toContain("季度复盘");
    expect(prompt).toContain("小林、小周");
    expect(prompt).toContain("对齐下季度目标");
    expect(prompt).toContain("Q3 增长 12%");
    expect(prompt).toContain("[00:10] 小林：Q3 增长 12%。");
    // 不编造 + 纯文本回答是问答路径的核心约束，必须写进系统提示。
    expect(prompt).toContain("不要编造");
    expect(prompt).not.toContain("只输出");
  });

  it("tolerates missing context fields without crashing", () => {
    const prompt = buildChatSystemPrompt({});
    expect(prompt).toContain("会议标题：");
    expect(prompt).toContain("转写记录：");
    expect(prompt).not.toContain("undefined");
  });
});

describe("findPlayingSegment", () => {
  const seg = (id: string, startMs: number, endMs: number) => ({ id, startMs, endMs, speakerId: "s", speakerName: "S", text: id, status: "final" as const });

  it("定位播放位置所在的段落", () => {
    const segments = [seg("a", 0, 5_000), seg("b", 5_000, 9_000), seg("c", 12_000, 20_000)];
    expect(findPlayingSegment(segments, 1)?.id).toBe("a");
    expect(findPlayingSegment(segments, 4_999)?.id).toBe("a");
    expect(findPlayingSegment(segments, 5_000)?.id).toBe("b");
    expect(findPlayingSegment(segments, 19_999)?.id).toBe("c");
  });

  it("段落间隙（沉默）保留上一段高亮，直到下一段开始", () => {
    const segments = [seg("a", 0, 5_000), seg("b", 12_000, 20_000)];
    expect(findPlayingSegment(segments, 9_000)?.id).toBe("a");
    expect(findPlayingSegment(segments, 11_999)?.id).toBe("a");
    expect(findPlayingSegment(segments, 12_000)?.id).toBe("b");
  });

  it("末段结束后的间隙仍指向末段，转写之外与播放前返回 null", () => {
    const segments = [seg("a", 0, 5_000), seg("b", 6_000, 9_000)];
    expect(findPlayingSegment(segments, 60_000)?.id).toBe("b");
    expect(findPlayingSegment(segments, -3)).toBeNull();
    expect(findPlayingSegment([], 1_000)).toBeNull();
    expect(findPlayingSegment(segments, 0)).toBeNull();
  });
});

describe("extractChatResponse", () => {
  it("拆出 OpenAI 兼容响应里的 reasoning_content，正文保持独立", () => {
    const result = extractChatResponse({
      choices: [{ message: { content: "**结论**如下", reasoning_content: "先查纪要再核对转写" } }]
    });
    expect(result.content).toBe("**结论**如下");
    expect(result.reasoning).toBe("先查纪要再核对转写");
  });

  it("把内联 <think> 标签拆为思考过程，未闭合时其后全部视为思考", () => {
    const closed = extractChatResponse({
      choices: [{ message: { content: "<think>推理 A</think>答案是列表页延迟" } }]
    });
    expect(closed.content).toBe("答案是列表页延迟");
    expect(closed.reasoning).toBe("推理 A");
    const unclosed = extractChatResponse({
      choices: [{ message: { content: "答案前半<think>还没想完的推理" } }]
    });
    expect(unclosed.content).toBe("答案前半");
    expect(unclosed.reasoning).toBe("还没想完的推理");
  });

  it("Anthropic thinking 块进思考、text 块拼正文；Gemini thought 片段同理", () => {
    const anthropic = extractChatResponse({
      content: [
        { type: "thinking", thinking: "先定位行动项" },
        { type: "text", text: "共 3 个行动项" }
      ]
    });
    expect(anthropic.content).toBe("共 3 个行动项");
    expect(anthropic.reasoning).toBe("先定位行动项");
    const gemini = extractChatResponse({
      candidates: [{ content: { parts: [
        { text: "思考片段", thought: true },
        { text: "最终回答" }
      ] } }]
    });
    expect(gemini.content).toBe("最终回答");
    expect(gemini.reasoning).toBe("思考片段");
  });

  it("无思考过程的普通响应只返回 content，不产生 reasoning", () => {
    const plain = extractChatResponse({ choices: [{ message: { content: "普通回答" } }] });
    expect(plain.content).toBe("普通回答");
    expect(plain.reasoning).toBeUndefined();
    const wrapped = extractChatResponse({ data: { choices: [{ message: { content: "网关包装", reasoning: "r" } }] } });
    expect(wrapped.content).toBe("网关包装");
    expect(wrapped.reasoning).toBe("r");
  });
});

describe("createChatStreamAccumulator", () => {
  it("跨块拆开的 <think> 标签不会把半截标签漏进正文增量", () => {
    const acc = createChatStreamAccumulator();
    const emissions = [
      acc.push({ content: "答案前" }),
      acc.push({ content: "<th" }),
      acc.push({ content: "ink>推理" }),
      acc.push({ content: "过程</th" }),
      acc.push({ content: "ink>可见回答" })
    ];
    const streamedContent = emissions.map((e) => e.content ?? "").join("");
    const streamedReasoning = emissions.map((e) => e.reasoning ?? "").join("");
    expect(streamedContent).not.toContain("<");
    expect(streamedContent).toBe("答案前可见回答");
    expect(streamedReasoning).toBe("推理过程");
    expect(acc.finish()).toEqual({ content: "答案前可见回答", reasoning: "推理过程" });
  });

  it("reasoning 字段增量单调累积，finish 去除首尾空白", () => {
    const acc = createChatStreamAccumulator();
    acc.push({ reasoning: "先查纪要 " });
    acc.push({ reasoning: "再核对转写 " });
    acc.push({ content: " 回答正文 " });
    expect(acc.finish()).toEqual({ content: "回答正文", reasoning: "先查纪要 再核对转写" });
  });

  it("空增量与无效载荷返回空对象，不影响已输出内容", () => {
    const acc = createChatStreamAccumulator();
    expect(acc.push({})).toEqual({});
    expect(acc.push({ content: "abc" }).content).toBe("abc");
    expect(acc.push({})).toEqual({});
    expect(acc.finish().content).toBe("abc");
  });
});

describe("chat 流式请求默认值", () => {
  const sseResponse = (events: string[]) => new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode(event));
        controller.close();
      }
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
  const chatProfile = {
    name: "问答模型",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    model: "qwen-plus",
    options: {},
    enabled: true
  } as const;

  it("OpenAI 兼容问答默认发出流式请求（stream:true + SSE Accept 头）并逐段回调", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先查纪要" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "第一点，" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "增长 12%。" } }] })}\n\n`,
      "data: [DONE]\n\n"
    ]));
    const deltas: Array<{ content?: string; reasoning?: string }> = [];
    const result = await chatWithMeetingContext(
      chatProfile,
      "sk-test",
      { question: "Q3 表现如何？", context: {} },
      (delta) => deltas.push(delta)
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.example.com/v1/chat/completions");
    expect(init?.headers).toMatchObject({ Accept: "text/event-stream" });
    expect(JSON.parse(String(init?.body)).stream).toBe(true);
    expect(deltas.length).toBeGreaterThanOrEqual(3);
    expect(deltas.map((delta) => delta.content ?? "").join("")).toBe("第一点，增长 12%。");
    expect(deltas.some((delta) => delta.reasoning === "先查纪要")).toBe(true);
    expect(result.content).toBe("第一点，增长 12%。");
    expect(result.reasoning).toBe("先查纪要");
    fetchMock.mockRestore();
  });

  it("Anthropic 原生问答同样默认 stream:true，thinking/text 增量分流入对应字段", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponse([
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先定位行动项" } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "共 2 个行动项。" } })}\n\n`
    ]));
    const deltas: Array<{ content?: string; reasoning?: string }> = [];
    const result = await chatWithMeetingContext(
      { ...chatProfile, transport: "anthropic", baseUrl: "https://anthropic.example.com", options: { apiFlavor: "anthropic" } },
      "sk-ant-test",
      { question: "行动项有哪些？", context: {} },
      (delta) => deltas.push(delta)
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://anthropic.example.com/v1/messages");
    expect(JSON.parse(String(init?.body)).stream).toBe(true);
    expect(deltas.map((delta) => delta.content ?? "").join("")).toBe("共 2 个行动项。");
    expect(result.content).toBe("共 2 个行动项。");
    expect(result.reasoning).toBe("先定位行动项");
    fetchMock.mockRestore();
  });
});

describe("模型设置易用性：模型列表拉取与错误翻译", () => {
  const remoteProfile = (changes: Partial<ModelProfile>): ModelProfile => ({
    name: "智谱 GLM",
    kind: "llm",
    transport: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
    options: {},
    enabled: true,
    ...changes
  });

  it("parses OpenAI-shaped, gateway-shaped and string model lists", () => {
    expect(parseModelListPayload({ data: [{ id: "glm-5.3" }, { id: "qwen-plus" }] })).toEqual(["glm-5.3", "qwen-plus"]);
    expect(parseModelListPayload({ models: ["whisper-1"] })).toEqual(["whisper-1"]);
    expect(parseModelListPayload(["a", " b ", ""])).toEqual(["a", "b"]);
    expect(parseModelListPayload({ object: "list" })).toEqual([]);
    expect(parseModelListPayload(null)).toEqual([]);
  });

  it("listRemoteModels returns null for native protocols and hits {base}/models otherwise", async () => {
    expect(await listRemoteModels(remoteProfile({ options: { apiFlavor: "anthropic" } }), "k")).toBeNull();
    expect(await listRemoteModels(remoteProfile({ options: { apiFlavor: "gemini" } }), "k")).toBeNull();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(
      JSON.stringify({ data: [{ id: "glm-5.3" }, { id: "glm-5.2" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    ));
    const models = await listRemoteModels(remoteProfile({}), "k");
    expect(models).toEqual(["glm-5.3", "glm-5.2"]);
    // 端点沿用 apiUrl 约定：已有 /v1 前缀直接拼 /models，密钥走 Bearer 头。
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://open.bigmodel.cn/api/paas/v4/models");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer k");
    fetchMock.mockRestore();
  });

  it("listRemoteModels maps HTTP failures to friendly errors with the gateway request id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(
      JSON.stringify({ error: { message: "login fail: bad key" }, request_id: "req-123" }),
      { status: 401, headers: { "content-type": "application/json" } }
    ));
    await expect(listRemoteModels(remoteProfile({}), "bad")).rejects.toThrow(/密钥无效或无权限.*login fail: bad key.*请求标识 req-123/);
    fetchMock.mockRestore();
  });

  it("friendlyHttpError distinguishes auth, not-found, rate-limit and server causes", () => {
    expect(friendlyHttpError(401, "", null)).toMatch(/密钥无效或无权限.*（HTTP 401）$/);
    expect(friendlyHttpError(404, "", null)).toMatch(/接口地址或模型名不存在.*（HTTP 404）$/);
    expect(friendlyHttpError(429, "", null)).toMatch(/请求过于频繁或额度不足.*（HTTP 429）$/);
    expect(friendlyHttpError(502, "upstream error", "req-x")).toMatch(/服务端暂时不可用.*（HTTP 502） · upstream error · 请求标识 req-x/);
    // JSON body 里的 error.message 优先于原文展示；未知状态码仍保留数字。
    expect(friendlyHttpError(400, JSON.stringify({ error: { message: "model not found: foo" } }), null)).toMatch(/HTTP 400 · model not found: foo/);
  });

  it("testModelProfile surfaces friendly auth errors instead of a raw JSON blob", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(
      JSON.stringify({ error: { message: "login fail" } }),
      { status: 401, headers: { "content-type": "application/json", "x-request-id": "req-9" } }
    ));
    await expect(testModelProfile(remoteProfile({}), "bad")).rejects.toThrow(/密钥无效或无权限.*login fail.*请求标识 req-9/);
    fetchMock.mockRestore();
  });
});

describe("模型档案多可用与默认档（智谱式）", () => {
  const llmProfile = (id: string, name: string): ModelProfile => ({
    id, name, kind: "llm", transport: "openai-chat",
    baseUrl: "https://api.example.com/v1", model: "m", options: {}, enabled: true
  });

  it("saving never deactivates siblings; the first profile of a kind auto-becomes default", () => {
    const first = saveModelProfile(llmProfile("usability-p1", "服务 A"));
    const second = saveModelProfile(llmProfile("usability-p2", "服务 B"));
    // 智谱式多可用：保存即启用，兄弟档案互不停用；首条自动成为默认档。
    expect(first.isDefault).toBe(true);
    expect(second.isDefault).toBe(false);
    const stt = saveModelProfile({ ...llmProfile("usability-s1", "转录服务"), kind: "stt" as const, transport: "openai-audio" as const });
    expect(stt.isDefault).toBe(true);
    const profiles = listModelProfiles().filter((profile) => profile.id.startsWith("usability-"));
    expect(profiles.every((profile) => profile.enabled)).toBe(true);
    expect(profiles.filter((profile) => profile.kind === "llm" && profile.isDefault).length).toBe(1);
  });

  it("setDefaultModelProfile moves the default exclusively within the kind", () => {
    saveModelProfile(llmProfile("usability-p1", "服务 A"));
    saveModelProfile(llmProfile("usability-p2", "服务 B"));
    setDefaultModelProfile("llm", "usability-p2");
    const profiles = listModelProfiles().filter((profile) => profile.id.startsWith("usability-"));
    expect(profiles.find((profile) => profile.id === "usability-p1")?.isDefault).toBe(false);
    expect(profiles.find((profile) => profile.id === "usability-p2")?.isDefault).toBe(true);
    // stt 类不受影响。
    saveModelProfile({ ...llmProfile("usability-s1", "转录服务"), kind: "stt" as const, transport: "openai-audio" as const });
    setDefaultModelProfile("llm", "usability-p1");
    expect(listModelProfiles().find((profile) => profile.id === "usability-s1")?.isDefault).toBe(true);
  });

  it("deleting the default profile promotes the next sibling by name order", () => {
    saveModelProfile(llmProfile("usability-d1", "A 服务"));
    saveModelProfile(llmProfile("usability-d2", "B 服务"));
    setDefaultModelProfile("llm", "usability-d2");
    const deleted = deleteModelProfile("usability-d2");
    expect(deleted.kind).toBe("llm");
    expect(deleted.nextDefaultId).toBe("usability-d1");
    const remaining = listModelProfiles().filter((profile) => profile.id.startsWith("usability-d"));
    expect(remaining.some((profile) => profile.id === "usability-d2")).toBe(false);
    expect(remaining.find((profile) => profile.id === "usability-d1")?.isDefault).toBe(true);
    // 删除非默认档不动默认位。
    saveModelProfile(llmProfile("usability-d3", "C 服务"));
    expect(deleteModelProfile("usability-d3").nextDefaultId).toBeNull();
    expect(listModelProfiles().find((profile) => profile.id === "usability-d1")?.isDefault).toBe(true);
  });

  it("deleting an unknown profile reports an actionable error", () => {
    expect(() => deleteModelProfile("missing-profile")).toThrow(/不存在/);
  });

  it("startup migration re-enables legacy disabled profiles and keeps the previous active one as default", () => {
    // 直接写库模拟旧「单启用」语义的数据：同类多条、只有一条 enabled。
    const db = openDatabase();
    saveModelProfile(llmProfile("usability-p1", "服务 A"));
    saveModelProfile(llmProfile("usability-p2", "服务 B"));
    db.prepare("UPDATE model_profiles SET enabled = CASE id WHEN 'usability-p2' THEN 1 ELSE 0 END, is_default = 0 WHERE kind = 'llm' AND id LIKE 'usability-%'").run();
    normalizeExclusiveModelProfiles();
    const rows = db.prepare("SELECT id, enabled, is_default FROM model_profiles WHERE kind = 'llm' AND id LIKE 'usability-%' ORDER BY name").all();
    // 全部恢复可用，旧生效档（服务 B）成为默认档。
    expect(rows.every((row) => row.enabled === 1)).toBe(true);
    expect(rows.find((row) => row.id === "usability-p2")?.is_default).toBe(1);
    expect(rows.filter((row) => row.is_default === 1).length).toBe(1);
  });
});

describe("导入任务的进度与可操作性文案", () => {
  const base = (overrides: Partial<ImportJob> = {}): ImportJob => ({
    id: "diar-job",
    meetingId: "diar-meeting",
    type: "import",
    title: "周会录音",
    sourceName: "weekly.mp3",
    status: "diarizing",
    stage: "diarizing",
    progress: 0.73,
    language: "auto",
    diarizationEnabled: true,
    autoSummarize: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  });

  it("把说话人分离描述成阶段 + 音频规模 + 真实已用时间", () => {
    const job = base({
      diarizationPhase: "analyzing",
      diarizationStartedAt: new Date(Date.now() - 65_000).toISOString(),
      diarizationAudioDurationMs: 34 * 60_000
    });
    expect(describeImportProcessing(job)).toBe("转写完成，正在识别发言人");
    const detail = describeImportProgressDetail(job) ?? "";
    expect(detail).toContain("分析音频");
    expect(detail).toContain("音频 34:00");
    expect(detail).toContain("已用 01:05");
    expect(detail).toContain("不上传音频");
    expect(describeDiarizationPhase("naming")).toBe("匹配声纹");
  });

  it("会议已结束后文案不再说录音处理中", () => {
    const diarizing = base();
    expect(describeReviewProcessing({ meetingEnded: false, job: diarizing })).toEqual({
      eyebrow: "识别发言人",
      detail: "转写已就绪，正在本机识别发言人。"
    });
    expect(describeReviewProcessing({ meetingEnded: true, job: diarizing })).toEqual({
      eyebrow: "会议已结束 · 识别发言人",
      detail: "转写已完成，正在本机识别发言人；可以先看转写。"
    });
    const summarizing = base({ status: "summarizing", stage: "summarizing" });
    expect(describeReviewProcessing({ meetingEnded: true, job: summarizing })?.eyebrow)
      .toBe("会议已结束 · 整理纪要");
    expect(describeReviewProcessing({ meetingEnded: true, job: base({ status: "complete" }) })).toBeUndefined();
  });

  it("uses reported summary stages and elapsed time without treating an unconfigured service as running", () => {
    const startedAt = "2026-11-25T17:16:00.000Z";
    const job = base({ status: "summarizing", stage: "summarizing", summaryPhase: "reasoning", summaryStartedAt: startedAt });
    expect(describeImportProgressDetail(job, Date.parse(startedAt) + 125_000)).toBe("模型正在分析会议内容 · 已用 02:05");
    const pending = base({ status: "waiting_for_summary_model", stage: "summarizing" });
    expect(describeReviewProcessing({ meetingEnded: true, job: pending })?.detail).toContain("等待配置总结模型");
  });

  it("人声识别未完成时，段落上不显示「未分离」，顶部显示正在识别发言人", async () => {
    expect(isImportDiarizationInProgress(base({ status: "transcribing", stage: "transcribing", diarizationOutcome: undefined }))).toBe(true);
    expect(isImportDiarizationInProgress(base({ status: "diarizing", stage: "diarizing", diarizationOutcome: "pending" }))).toBe(true);
    expect(isImportDiarizationInProgress(base({ status: "diarizing", diarizationSkipped: true }))).toBe(false);
    expect(isImportDiarizationInProgress(base({ status: "complete", diarizationOutcome: "identified" }))).toBe(false);

    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { TranscriptView } = await import("../src/components/TranscriptPanel");
      const inProgressJob = base({ status: "transcribing", stage: "transcribing", diarizationOutcome: undefined });
      const sampleMeeting = {
        ...meeting,
        transcript: [
          {
            id: "seg-1", startMs: 8_000, endMs: 14_000,
            speakerId: "speaker-1", speakerName: "发言人1",
            text: "这是一段尚未分配发言人的转写文本。", status: "final" as const, track: "mixed" as const
          },
          {
            id: "seg-2", startMs: 18_000, endMs: 24_000,
            speakerId: "pending-speaker-1", speakerName: "发言人1",
            text: "这是一段已有临时编号的转写文本。", status: "final" as const, track: "mixed" as const
          }
        ]
      };
      const html = renderToStaticMarkup(createElement(TranscriptView, {
        meeting: sampleMeeting,
        stage: "review",
        splitWorkspace: true,
        importJob: inProgressJob,
        onChange: () => {}
      }));
      expect(html).not.toContain(">未分离<");
      expect(html).toContain("正在识别发言人");
      expect(html).toContain('class="transcript-speaker-pending is-calibrating" role="img" aria-label="发言人待校准"');
      expect(html).not.toContain(">发言人待校准<");
      expect(html).not.toContain("发言人1 · 待校准");
      expect(html).not.toContain("位发言人");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders summary progress and pause once in the review and split workspaces", async () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.doMock("../src/lib/markdown", async (importOriginal) => ({
      ...await importOriginal<typeof import("../src/lib/markdown")>(),
      markdownToHtml: () => ""
    }));
    vi.doMock("@tiptap/react", () => ({ useEditor: () => null, EditorContent: () => null }));
    try {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { DocumentWorkspace } = await import("../src/components/DocumentWorkspace");
      const { LiveSummary } = await import("../src/components/LiveSummary");
      const job = base({ status: "summarizing", stage: "summarizing", summaryPhase: "reasoning", transcriptionComplete: true });
      const idle = () => {};
      const props = {
        meeting, stage: "review" as const, readiness: buildRecordingReadiness({ mode: "online", microphone: null }),
        elapsed: 0, recentlyFinalized: false, processingStatus: describeImportProcessing(job),
        importJob: job, sttProfiles: [], onCancelImport: idle, minutesJump: null, onJumpToMinutesSource: idle,
        onChange: idle, onStartRecording: async () => {}, onConfigureTranscription: idle, onOpenPermissions: idle,
        onGenerateSummary: idle, onRefineKeyPoints: idle, onCancelSummary: idle, onRetryVisualSummary: idle,
        summaryTemplate: "general" as const, onSummaryTemplateChange: idle, summaryBusy: false, summaryProgress: null,
        liveDocument: null, onCloseLiveDocument: idle
      };
      const single = renderToStaticMarkup(createElement(DocumentWorkspace, { ...props, splitWorkspace: false }));
      const left = renderToStaticMarkup(createElement(DocumentWorkspace, { ...props, splitWorkspace: true }));
      const right = renderToStaticMarkup(createElement(LiveSummary, {
        meeting, importJob: job, recording: false, busy: false, progress: null, summaryProfiles: [],
        onRefresh: idle, onCancel: idle, onPauseImport: idle, onEdit: idle, onConfigureSummary: idle,
        onRetryImport: async () => {}, onJumpToSource: idle
      }));
      for (const view of [single, left + right]) {
        expect(view.match(/>模型正在分析会议内容/g)).toHaveLength(1);
        expect(view.match(/>暂停处理/g)).toHaveLength(1);
      }
    } finally {
      vi.doUnmock("@tiptap/react");
      vi.doUnmock("../src/lib/markdown");
      vi.unstubAllGlobals();
    }
  });

  it("处理中的任务可停止，失败/取消/网络等待可重试", () => {
    expect(isActiveImportJob(base())).toBe(true);
    expect(isRetryableImportJob(base())).toBe(false);
    expect(isRetryableImportJob(base({ status: "failed" }))).toBe(true);
    expect(isRetryableImportJob(base({ status: "cancelled" }))).toBe(true);
    expect(isRetryableImportJob(base({ status: "waiting_for_network" }))).toBe(true);
    expect(isActiveImportJob(base({ status: "complete" }))).toBe(false);
  });

  it("转写与说话人识别阶段滚动生成阶段性纪要，总结阶段交给主进程终稿", () => {
    expect(shouldRollImportSummary(undefined)).toBe(false);
    expect(shouldRollImportSummary(base({ status: "transcribing" }))).toBe(true);
    // 分段推送时 status 可能已推进但 stage 仍是 transcribing。
    expect(shouldRollImportSummary(base({ status: "diarizing", stage: "transcribing" }))).toBe(true);
    // 识别在长音频上可能需要数分钟：期间继续滚动，右侧 AI 纪要不再长时间空白。
    expect(shouldRollImportSummary(base({ status: "diarizing", stage: "diarizing" }))).toBe(true);
    expect(shouldRollImportSummary(base({ status: "summarizing", stage: "summarizing" }))).toBe(false);
    expect(shouldRollImportSummary(base({ status: "complete", stage: "complete" }))).toBe(false);
    expect(shouldRollImportSummary(base({ status: "transcribing", autoSummarize: false }))).toBe(false);
    expect(shouldRollImportSummary(base({ status: "diarizing", stage: "summarizing" }))).toBe(false);
    for (const status of ["cancelled", "failed", "waiting_for_network", "queued", "summarizing"] as const) {
      expect(shouldRollImportSummary(base({ status, stage: "transcribing" }))).toBe(false);
      expect(shouldRollImportSummary(base({ status, stage: "diarizing" }))).toBe(false);
    }
  });

  it("重试会清掉上一轮分离的耗时/阶段字段，避免界面继续显示旧进度", () => {
    saveJob(base({
      id: "diar-retry-progress",
      status: "failed",
      diarizationPhase: "analyzing",
      diarizationStartedAt: new Date(Date.now() - 120_000).toISOString(),
      diarizationAudioDurationMs: 600_000,
      error: "说话人分离超时，请稍后重试。"
    }));
    const next = retryImport("diar-retry-progress");
    expect(next.status).toBe("queued");
    expect(next.error).toBeUndefined();
    expect(next.diarizationPhase).toBeUndefined();
    expect(next.diarizationStartedAt).toBeUndefined();
    expect(next.diarizationAudioDurationMs).toBeUndefined();
  });
});

describe("重新转录已有会议", () => {
  const retranscribeMeeting = (id: string, overrides: Partial<Meeting> = {}): Meeting => ({
    id,
    title: "在线转写失败的重录会议",
    scheduledAt: new Date().toISOString(),
    durationSeconds: 1200,
    status: "complete",
    mode: "online",
    favorite: false,
    participants: ["我", "刘婷"],
    tags: [],
    goals: [],
    notes: ["这条笔记必须保留"],
    notesMarkdown: "这条笔记必须保留",
    transcript: [segment(`${id}-old`, 0, 4_000, "旧的失败转写", "final")],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    summary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false },
    ...overrides
  } as Meeting);

  it("没有归档录音的会议给出可读错误，不入队", async () => {
    const id = `retrans-no-audio-${process.pid}`;
    saveMeeting(retranscribeMeeting(id));
    await expect(enqueueRetranscription(id)).rejects.toThrow("没有已归档的录音文件");
    expect(loadJob(`retrans-no-audio-job-${process.pid}`) ?? null).toBeNull();
  });

  it("入队后清空旧逐字稿、保留笔记，并把旧稿与录音资产挂到任务上", async () => {
    const id = `retrans-queued-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(retranscribeMeeting(id));
    const dir = await mkdtemp(path.join(tmpdir(), "mf-retrans-"));
    const audioPath = path.join(dir, "session.wav");
    await writeFile(audioPath, "fake-pcm");
    const asset = saveAudioAsset({
      meetingId: id, track: "mixed", sourceType: "recording",
      originalName: "在线会议.m4a", mimeType: "audio/mp4", path: audioPath, byteLength: 8
    });
    // 入队是同步落库 + 立即返回；异步队列要等 microtask 之后才会领取任务，
    // 这里的同步断言先于任何管线副作用执行。
    const job = await enqueueRetranscription(id);
    try {
      expect(job.status).toBe("queued");
      expect(job.retranscribe).toBe(true);
      expect(job.archivedPath).toBe(audioPath);
      expect(job.audioAssetId).toBe(asset.id);
      expect(job.sourceType).toBe("recording");
      expect(job.previousTranscript?.map((item) => item.text)).toEqual(["旧的失败转写"]);
      const stored = loadMeeting(id);
      expect(stored?.transcript).toEqual([]);
      expect(stored?.notes).toEqual(["这条笔记必须保留"]);
      expect(stored?.summary.stale).toBe(true);
      expect(stored?.status).toBe("complete");
    } finally {
      // 后台队列可能在断言间隙已领取该任务（状态不再是 queued），
      // 这里直接删任务行，不经过「先取消再删除」的交互约束。
      deleteJob(job.id);
    }
  });

  it("live 录音的 microphone/system 轨归档也能重新转录（转写不可用时录音并未丢失）", async () => {
    const id = `retrans-live-track-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(retranscribeMeeting(id));
    const dir = await mkdtemp(path.join(tmpdir(), "mf-retrans-"));
    const audioPath = path.join(dir, "session-mic.webm");
    await writeFile(audioPath, "fake-pcm");
    saveAudioAsset({
      meetingId: id, track: "microphone", sourceType: "recording",
      originalName: "现场录音.webm", mimeType: "audio/webm", path: audioPath, byteLength: 8
    });
    const job = await enqueueRetranscription(id);
    try {
      expect(job.retranscribe).toBe(true);
      expect(job.archivedPath).toBe(audioPath);
      expect(job.sourceType).toBe("recording");
    } finally {
      deleteJob(job.id);
    }
  });

  it("分多次录的会议：每次录音都排进任务，开工时拼成一条再转", async () => {
    const id = `retrans-continued-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(retranscribeMeeting(id, { durationSeconds: 90 }));
    const dir = await mkdtemp(path.join(tmpdir(), "mf-retrans-"));
    const first = path.join(dir, "first-mic.webm");
    const second = path.join(dir, "second-mic.webm");
    await writeFile(first, "fake-pcm");
    await writeFile(second, "fake-pcm");
    saveAudioAsset({ id: `${id}-s1:microphone`, meetingId: id, track: "microphone", sourceType: "recording", originalName: "现场录音.webm", mimeType: "audio/webm", path: first, byteLength: 8, durationMs: 58_000, timelineOffsetMs: 0 });
    saveAudioAsset({ id: `${id}-s2:microphone`, meetingId: id, track: "microphone", sourceType: "recording", originalName: "现场录音.webm", mimeType: "audio/webm", path: second, byteLength: 8, durationMs: 30_000, timelineOffsetMs: 60_000 });
    const job = await enqueueRetranscription(id);
    try {
      expect(job.retranscribe).toBe(true);
      expect(job.joinInputs).toEqual([{ path: first, offsetMs: 0 }, { path: second, offsetMs: 60_000 }]);
      expect(job.durationMs).toBe(90_000);
      expect(job.audioAssetId).toBeUndefined();
      expect(loadMeeting(id)?.transcript).toEqual([]);
    } finally {
      deleteJob(job.id);
    }
  });

  it("旧版本续录的会议（各段位置没有记录）拒绝重新转录，原逐字稿不动", async () => {
    const id = `retrans-legacy-continued-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    saveMeeting(retranscribeMeeting(id));
    const dir = await mkdtemp(path.join(tmpdir(), "mf-retrans-"));
    for (const session of ["s1", "s2"]) {
      const filePath = path.join(dir, `${session}.webm`);
      await writeFile(filePath, "fake-pcm");
      saveAudioAsset({ id: `${id}-${session}:microphone`, meetingId: id, track: "microphone", sourceType: "recording", originalName: "现场录音.webm", mimeType: "audio/webm", path: filePath, byteLength: 8 });
    }
    await expect(enqueueRetranscription(id)).rejects.toThrow("分多次录音");
    expect(loadMeeting(id)?.transcript.map((item) => item.text)).toEqual(["旧的失败转写"]);
  });

  it("正在录音的会议拒绝重新转录", async () => {
    const id = `retrans-live-${process.pid}`;
    saveMeeting(retranscribeMeeting(id, { status: "recording" }));
    await expect(enqueueRetranscription(id)).rejects.toThrow("正在录音");
  });
});

describe("会议任务选择与快照合并", () => {
  /** 构造仅含判断所需字段的任务；updatedAt 是排序与去重的唯一依据。 */
  const makeJob = (id: string, overrides: Partial<ImportJob> = {}) => ({
    id,
    meetingId: "meeting-job-select",
    type: "import",
    title: "会议",
    status: "transcribing",
    stage: "transcribing",
    progress: 0.4,
    createdAt: "2026-10-18T00:00:00.000Z",
    updatedAt: "2026-10-18T00:00:00.000Z",
    ...overrides
  } as ImportJob);

  it("同一会议有历史完成任务时，进行中的重新转录仍然是被展示的那条", () => {
    const completed = makeJob("job-old", {
      status: "complete", stage: "complete", updatedAt: "2026-10-18T01:00:00.000Z"
    });
    const active = makeJob("job-retranscribe", {
      status: "transcribing", retranscribe: true, updatedAt: "2026-10-18T02:00:00.000Z"
    });
    expect(selectMeetingImportJob([active, completed], "meeting-job-select")?.id).toBe(active.id);
  });

  it("已完成旧任务的更新时间更晚时，也不能顶掉进行中的任务（处理中按钮不闪回）", () => {
    const completed = makeJob("job-old", {
      status: "complete", stage: "complete", updatedAt: "2026-10-18T05:00:00.000Z"
    });
    const active = makeJob("job-retranscribe", {
      status: "queued", stage: "transcribing", retranscribe: true, updatedAt: "2026-10-18T04:00:00.000Z"
    });
    expect(selectMeetingImportJob([completed, active], "meeting-job-select")?.id).toBe(active.id);
    expect(describeImportProcessing(selectMeetingImportJob([completed, active], "meeting-job-select"))).toBeTruthy();
  });

  it("没有进行中任务时展示最新的完成任务，其它会议的任务不参与", () => {
    const first = makeJob("job-a", { status: "complete", updatedAt: "2026-10-18T01:00:00.000Z" });
    const second = makeJob("job-b", { status: "complete", updatedAt: "2026-10-18T03:00:00.000Z" });
    const other = makeJob("job-other", { meetingId: "another-meeting", updatedAt: "2026-10-18T06:00:00.000Z" });
    expect(selectMeetingImportJob([first, other, second], "meeting-job-select")?.id).toBe(second.id);
    expect(selectMeetingImportJob([other], "meeting-job-select")).toBeUndefined();
    expect(selectMeetingImportJob([first], undefined)).toBeUndefined();
  });

  it("推送合并不会让较旧的快照覆盖较新的状态，列表回填也不会丢掉刚推送的任务", () => {
    const latest = makeJob("job-merge", {
      status: "diarizing", stage: "diarizing", updatedAt: "2026-10-18T02:00:00.000Z"
    });
    const stale = makeJob("job-merge", {
      status: "transcribing", stage: "transcribing", updatedAt: "2026-10-18T01:30:00.000Z"
    });
    expect(mergeImportJob([latest], stale)).toEqual([latest]);
    // 启动回填（旧列表）晚于推送到达时，进行中的任务必须继续留在状态里。
    const backfill = mergeImportJobs([latest], [makeJob("job-history", {
      status: "complete", updatedAt: "2026-10-18T00:30:00.000Z"
    })]);
    expect(backfill.map((job) => job.id)).toEqual(["job-merge", "job-history"]);
    expect(mergeImportJob(backfill, latest)).toEqual(backfill);
  });
});

describe("导入队列网络波动断点续跑", () => {
  /** 直接落库一条处于 waiting_for_network 的任务；archivedPath 留空让队列领取后在复制阶段快速失败，不影响同步断言。 */
  const seedWaitingJob = (id: string) => saveJob({
    id, type: "import", status: "waiting_for_network", createdAt: new Date().toISOString(),
    sourcePath: "/nonexistent/acceptance.mp3", stage: "transcribing",
    completedChunks: 5, totalChunks: 40, transcriptionRetryAttempts: 2,
    error: "转录模型请求失败：502 upstream error（已自动重试 2 次仍失败）（第 2 次等待，30 秒后自动从断点继续）"
  });

  it("wakeImportQueue requeues waiting_for_network and keeps the backoff attempt count", () => {
    // 诱饵任务（更早创建）让队列先领取并在真实异步复制阶段挂起，目标任务在本轮
    // 断言期间保持 queued 不被管线消费；wake 直接用 saveJob 落库、不经 notify 广播。
    saveJob({
      id: "net-decoy-1", type: "import", status: "queued", createdAt: "2020-01-01T00:00:00.000Z",
      meetingId: "net-decoy-meeting", sourcePath: "/nonexistent/decoy.mp3", sourceName: "decoy.mp3"
    });
    seedWaitingJob("net-wake-1");
    wakeImportQueue();
    const job = loadJob("net-wake-1");
    expect(job?.status).toBe("queued");
    expect(job?.error).toBeUndefined();
    // 退避计数跨唤醒保留：应用重启/保存档案唤醒后从更长退避继续，而非从头 15 秒。
    expect(job?.transcriptionRetryAttempts).toBe(2);
  });

  it("retryImport resets the attempt counter for a fresh manual retry", () => {
    seedWaitingJob("net-retry-1");
    const next = retryImport("net-retry-1");
    expect(next.status).toBe("queued");
    expect(next.transcriptionRetryAttempts).toBe(0);
  });

  it("waiting_for_network can be cancelled and removed like other recoverable waits", () => {
    seedWaitingJob("net-cancel-1");
    expect(cancelImport("net-cancel-1").status).toBe("cancelled");
    seedWaitingJob("net-remove-1");
    expect(removeImportJob("net-remove-1")).toEqual({ removed: true });
    expect(loadJob("net-remove-1")).toBeNull();
  });
});

describe("设备感知模型推荐", () => {
  const GB = 1024 ** 3;

  it("recommendWhisperModelId 按内存档位选多语言推荐款", () => {
    expect(recommendWhisperModelId(4)).toBe("ggml-base");
    expect(recommendWhisperModelId(8)).toBe("ggml-small");
    expect(recommendWhisperModelId(12)).toBe("ggml-large-v3-turbo-q5_0");
    expect(recommendWhisperModelId(20)).toBe("ggml-large-v3-turbo");
    expect(recommendWhisperModelId(36)).toBe("ggml-large-v3");
  });

  it("whisperModelFit 标出推荐款与内存不足", () => {
    expect(whisperModelFit("ggml-large-v3", 36)).toBe("best");
    expect(whisperModelFit("ggml-small", 36)).toBe("ok");
    expect(whisperModelFit("ggml-large-v3", 8)).toBe("heavy");
    // 未知模型按 0 内存下限放行，不在目录里就不拦。
    expect(whisperModelFit("ggml-custom", 4)).toBe("ok");
  });

  it("ollamaModelFit 按体积×1.4 与内存×0.6 预算比较", () => {
    const memory = 16 * GB;
    const budget = memory * 0.6;
    expect(ollamaModelFit(undefined, memory)).toBe("unknown");
    expect(ollamaModelFit(0, memory)).toBe("unknown");
    // best：运行占用 ≤ 预算的七成。
    expect(ollamaModelFit((budget * 0.7) / 1.4, memory)).toBe("best");
    // ok：预算内但超过七成。
    expect(ollamaModelFit(budget / 1.4, memory)).toBe("ok");
    // heavy：超出预算。
    expect(ollamaModelFit(budget / 1.2, memory)).toBe("heavy");
  });

  it("ollamaGuidance 与 formatHardwareLine 输出人话", () => {
    const guidance = ollamaGuidance(36 * GB);
    expect(guidance).toContain("本机可流畅运行");
    expect(guidance).toContain("–");
    expect(formatHardwareLine({ chipName: "Apple M4 Max", memoryBytes: 36 * GB, platform: "darwin" })).toBe("Apple M4 Max · 36 GB 内存");
    expect(formatHardwareLine({ chipName: null, memoryBytes: 8.2 * GB, platform: "win32" })).toBe("8 GB 内存");
  });

  it("formatModelBytes 分档可读化", () => {
    expect(formatModelBytes(6.1 * GB)).toBe("6.1 GB");
    expect(formatModelBytes(812 * 1024 ** 2)).toBe("812 MB");
    expect(formatModelBytes(0)).toBe("未知大小");
  });

  it("describeRuntimeMemory 在卡片上标注运行内存估算", () => {
    expect(describeRuntimeMemory(3.1 * GB)).toBe("运行约占 4.3 GB 内存");
    expect(describeRuntimeMemory(148 * 1024 ** 2)).toBe("运行约占 207 MB 内存");
    expect(describeRuntimeMemory(0)).toBe("");
  });
});
