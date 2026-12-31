/**
 * 桌面工作台根组件：组装左侧会议库、中央会议文档/播放器、右侧问答与实时纪要、底部录音条，
 * 以及各类对话框（新建、设置、导入、付费墙、系统权限、新手引导）与全局 Toast。
 *
 * 所属层：渲染层 UI 编排。独立关注点都在 src/app/hooks 中：
 *  - useToast            操作反馈
 *  - useSettingsLauncher 设置对话框的打开意图
 *  - useLicenseGate      付费墙与「买完继续」
 *  - useImportQueue      导入任务回填、推送与动作
 *  - usePlayback         录音回放与原文定位
 *  - useUpdateNotices    更新提示
 *  - useExitFlush        退出前冲刷
 *  - useFileDrop         拖放导入
 * 本文件只负责把它们与录音生命周期（useMeetingRecorder）和工作区阶段编排在一起。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileArrowUp, GearSix, LockKey } from "@phosphor-icons/react";
import { Sidebar } from "./components/Sidebar";
import { DocumentWorkspace } from "./components/DocumentWorkspace";
import { ChatPanel } from "./components/ChatPanel";
import { LiveSummary } from "./components/LiveSummary";
import { OpenItems } from "./components/OpenItems";
import { RecorderBar } from "./components/RecorderBar";
import { SpeakerRibbons } from "./components/SpeakerRibbons";
import { liveSpeakersStore, useLiveSpeakerTrack } from "./store/liveSpeakers";
import { isNamedSpeaker, renameSpeakerInMeeting } from "../shared/speakers.mjs";
import { RecordingDock } from "./components/RecordingDock";
import { NewMeetingDialog } from "./components/NewMeetingDialog";
import { quickMeetingTitle } from "./lib/format";
import { SettingsDialog } from "./components/SettingsDialog";
import { ExportDialog } from "./components/ExportDialog";
import { Toast } from "./components/Toast";
import { SourcePreview } from "./components/SourcePreview";
import { LibraryChatPanel, type LibraryChatRequest } from "./components/LibraryChatPanel";
import { libraryChatSessionId } from "./lib/chat-sessions";
import { EmptyState } from "./components/EmptyState";
import { ConfirmDialog, useConfirmDialog } from "./components/ConfirmDialog";
import { DeletedMeetingsDialog } from "./components/DeletedMeetingsDialog";
import { TodosDialog, type TodosTarget } from "./components/TodosDialog";
import { OnboardingDialog } from "./components/OnboardingDialog";
import { PaywallDialog } from "./components/PaywallDialog";
import { SystemPermissionsDialog } from "./components/SystemPermissionsDialog";
import { ImportDrawer } from "./components/ImportDrawer";
import { MeetingPlayer } from "./components/MeetingPlayer";
import { BrandMark } from "./components/BrandMark";
import { MeetingHeader } from "./app/components/MeetingHeader";
import { useToast } from "./app/hooks/useToast";
import { useSettingsLauncher } from "./app/hooks/useSettingsLauncher";
import { useLicenseGate } from "./app/hooks/useLicenseGate";
import { useImportQueue } from "./app/hooks/useImportQueue";
import { usePlayback } from "./app/hooks/usePlayback";
import { useUpdateNotices } from "./app/hooks/useUpdateNotices";
import { useExitFlush } from "./app/hooks/useExitFlush";
import { useFileDrop } from "./app/hooks/useFileDrop";
import { useMeetingStore } from "./store/meetingStore";
import { useMeetingRecorder } from "./hooks/useMeetingRecorder";
import { useMeetingPhotos } from "./hooks/useMeetingPhotos";
import { useScreenCapture } from "./hooks/useScreenCapture";
import { useMeetingPages, usePagesStore } from "./store/pagesStore";
import { isImageFile } from "./services/screen-capture";
import { PageReadingDialog } from "./components/PageReadingDialog";
import { PageViewer } from "./components/PageViewer";
import { ScreenCaptureControl } from "./components/ScreenCaptureControl";
import { pageIdFromEvidence } from "../shared/meeting-pages.mjs";
import { sentenceBefore } from "./lib/chat-citations";
import { hasSummaryContent } from "./lib/summary";
import { useExitPresence } from "./hooks/useExitPresence";
import { api } from "./lib/api";
import type { CreateMeetingInput, Meeting, ModelProfile, SystemPermissionStatus } from "./types";
import { buildRecordingReadiness, deriveWorkspaceStage, findPlayingSegment, isImportedMeeting, isLocalTranscriptionTransport, shouldAutoOpenRightPanel, shouldUseTranscriptionWorkspace, type WorkspaceStage } from "./lib/workspace";
import { describeImportProcessing, isActiveImportJob, selectMeetingImportJob, shouldRollImportSummary } from "./lib/import-status";
import { finishPermissionSetup, shouldOpenPermissionSetup, SYSTEM_AUDIO_PERMISSION_REQUIRED } from "./lib/permissions";
import { applyAppearance } from "./lib/appearance";
import { withViewTransition } from "./lib/motion";
import { isAppleOnDeviceUnsupported } from "../shared/transcription-options.mjs";

export function App({ timelinePreview = false }: { timelinePreview?: boolean } = {}) {
  const forceMacPermissionPreview = import.meta.env.DEV
    && new URLSearchParams(window.location.search).get("permissionPreview") === "mac";
  // 精确订阅各字段：无 selector 的 useMeetingStore() 会让 store 任何字段变化都
  // 重渲染整棵 App（含逐字稿列表）。actions 引用稳定，取一次即可。
  const meetings = useMeetingStore((state) => state.meetings);
  const topics = useMeetingStore((state) => state.topics);
  const selectedTopicId = useMeetingStore((state) => state.selectedTopicId);
  const selectedId = useMeetingStore((state) => state.selectedId);
  const loading = useMeetingStore((state) => state.loading);
  const saving = useMeetingStore((state) => state.saving);
  const error = useMeetingStore((state) => state.error);
  const profiles = useMeetingStore((state) => state.profiles);
  const preferences = useMeetingStore((state) => state.preferences);
  const search = useMeetingStore((state) => state.search);
  const searchResultIds = useMeetingStore((state) => state.searchResultIds);
  const setSearch = useMeetingStore((state) => state.setSearch);
  const {
    initialize,
    selectMeeting,
    selectTopic,
    createTopic,
    updateTopic,
    deleteTopic,
    assignMeetingTopic,
    createMeeting,
    updateMeeting,
    deleteMeeting,
    updatePreferences,
    clearError
  } = useMeetingStore.getState();

  // —— 独立关注点 ——
  const { toast, notify, dismissToast } = useToast();
  const settings = useSettingsLauncher();
  const { openSettings } = settings;
  const license = useLicenseGate();
  const { requirePremium } = license;

  // —— 弹层与布局的本地 UI 状态（不进入 Zustand 全局 store） ——
  const [newMeetingOpen, setNewMeetingOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [todos, setTodos] = useState<TodosTarget | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingSavedModel, setOnboardingSavedModel] = useState<ModelProfile>();
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  /** 打开着的跨会议问答；占用右栏，关闭后回到当前会议的问答。 */
  const [libraryChat, setLibraryChat] = useState<LibraryChatRequest | null>(null);
  const panelOpenBeforeLibraryChat = useRef(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryButtonRef = useRef<HTMLButtonElement>(null);
  const [liveDocument, setLiveDocument] = useState<"notes" | "summary" | null>(null);
  const closeLiveDocument = useCallback(() => setLiveDocument(null), []);
  const [exportOpen, setExportOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [permissionStatus, setPermissionStatus] = useState<SystemPermissionStatus | null>(null);
  const [recentlyFinalizedId, setRecentlyFinalizedId] = useState<string | null>(null);
  const previousWorkspaceRef = useRef<{ meetingId: string; stage: WorkspaceStage } | null>(null);
  const autoLayoutKeyRef = useRef("");
  // 重新转写的 IPC 在途标记：双击不会创建第二条任务，也不会弹「已有处理中的任务」。
  const retranscribeRequestRef = useRef(false);
  // 重新转写的应用内确认（替代原生 window.confirm，保持设计系统一致）。
  const retranscribeConfirm = useConfirmDialog();
  const topicDeleteConfirm = useConfirmDialog();

  /** 打开某场导入生成的会议（Toast 动作与系统通知共用）：必要时先清掉过滤。 */
  const openImportedMeeting = useCallback((meetingId: string) => {
    const store = useMeetingStore.getState();
    if (store.search.trim()) void store.setSearch("");
    if (store.selectedTopicId) store.selectTopic(null);
    store.selectMeeting(meetingId);
    setImportOpen(false);
  }, []);

  const imports = useImportQueue(notify, openImportedMeeting);
  const { importJobs, importJobsLoaded } = imports;

  // 外观跟随偏好：偏好加载完成或在设置中切换时立即生效。
  useEffect(() => {
    if (!loading) applyAppearance(preferences.appearance);
  }, [loading, preferences.appearance]);

  // 启动时加载会议/模型/偏好（授权状态由 useLicenseGate 拉取）。
  useEffect(() => {
    initialize();
  }, [initialize]);

  // 首次运行引导分两道门：先系统权限（版本化流程，v2 会重新弹出），完成后再新手引导。
  // permissionSetupResume 让从系统设置重启的用户无论历史完成状态如何都能回到当前流程。
  useEffect(() => {
    if (!loading && (forceMacPermissionPreview || shouldOpenPermissionSetup(preferences))) setPermissionsOpen(true);
  }, [forceMacPermissionPreview, loading, preferences.permissionSetupResume, preferences.permissionsVersion, preferences.systemPermissionsCompleted]);

  useEffect(() => {
    if (
      !loading
      && !forceMacPermissionPreview
      && !preferences.permissionSetupResume
      && preferences.systemPermissionsCompleted
      && !preferences.onboardingCompleted
    ) setOnboardingOpen(true);
  }, [forceMacPermissionPreview, loading, preferences.onboardingCompleted, preferences.permissionSetupResume, preferences.systemPermissionsCompleted]);

  /** 打开导出菜单（菜单本身免费；具体格式在菜单内逐项过授权守卫）。 */
  const openExportMenu = useCallback(() => {
    setMoreOpen(false);
    setExportOpen(true);
  }, []);

  /** 继续录音（追加式，笔记/转写/纪要都不丢）：点击即开始，不再弹确认窗。
   * 经 ref 转发最新闭包，回调身份稳定，可安全放进 effect 依赖与 Toast 动作。 */
  const continueRecordingRef = useRef<() => void>(() => {});
  continueRecordingRef.current = () => {
    if (!requirePremium("继续录音、实时转写与自动纪要", () => void recorder.start())) return;
    void recorder.start();
  };
  const continueRecording = useCallback(() => continueRecordingRef.current(), []);

  const meeting = useMemo(
    () => meetings.find((item) => item.id === selectedId),
    [meetings, selectedId]
  );
  const sidebarMeetings = useMemo(() => {
    const base = searchResultIds === null
      ? meetings
      : (() => {
          const byId = new Map(meetings.map((item) => [item.id, item]));
          return searchResultIds
            .map((id) => byId.get(id))
            .filter((item): item is Meeting => Boolean(item));
        })();
    if (!selectedTopicId) return base;
    return base.filter((item) => item.topicId === selectedTopicId);
  }, [meetings, searchResultIds, selectedTopicId]);
  const playback = usePlayback(meeting?.id, notify);
  const { playerAvailable, seekTo, jumpToMinutesSource } = playback;
  /**
   * 引用 → 原文：被点的标签移动到转写里对应的段落，再短暂高亮。
   * 来源在另一场会议时先切过去；没有录音也能定位。
   */
  const revealSource = useCallback((meetingId: string, ms: number, segmentId?: string, from?: Element | null) => {
    const store = useMeetingStore.getState();
    const target = store.meetings.find((item) => item.id === meetingId);
    if (!target) {
      notify("这场会议已不在会议库中。");
      return;
    }
    const pageId = pageIdFromEvidence(segmentId);
    if (pageId) {
      // 依据是一页画面：就地放大它并圈出这句话，不离开正在读的纪要。
      const statement = from?.closest<HTMLElement>("[data-preview-statement]")?.dataset.previewStatement ?? (from ? sentenceBefore(from) : "");
      void usePagesStore.getState().load(meetingId)
        .then(() => {
          if (!usePagesStore.getState().byMeeting[meetingId]?.some((page) => page.id === pageId)) return notify("这一页画面已被删除。");
          usePagesStore.getState().openViewer({ meetingId, id: pageId }, { statement, from });
        });
      return;
    }
    const switching = store.selectedId !== meetingId;
    const segment = segmentId ?? findPlayingSegment(target.transcript, ms)?.id;
    withViewTransition(() => {
      if (switching) store.selectMeeting(meetingId);
      jumpToMinutesSource(meetingId, ms, segment, true);
    }, switching ? ["meeting", "forward", "cite"] : ["cite"], segment && from ? {
      name: "cite-source",
      from,
      to: `[data-segment-id="${CSS.escape(segment)}"] .transcript-bubble`
    } : undefined);
  }, [jumpToMinutesSource, notify]);
  const openLibraryMeeting = useCallback((meetingId: string) => {
    const store = useMeetingStore.getState();
    if (store.selectedId === meetingId) return;
    if (!store.meetings.some((item) => item.id === meetingId)) {
      notify("这场会议已不在会议库中。");
      return;
    }
    withViewTransition(() => store.selectMeeting(meetingId), ["meeting", "forward"]);
  }, [notify]);
  // 搜索词与清除入口：区分「没有任何会议」和「搜索无结果」两种空状态。
  const searching = search.trim().length > 0;
  const meetingImportJob = useMemo(
    () => selectMeetingImportJob(importJobs, meeting?.id),
    [importJobs, meeting?.id]
  );
  // 导入转写期间同样滚动生成阶段性纪要；识别发言人/生成终稿阶段交给主进程，避免两条写路径互相覆盖。
  const importTranscribing = shouldRollImportSummary(meetingImportJob);
  // 录音生命周期 hook：传入当前会议，返回 phase/elapsed/levels/queue 等驱动 RecorderBar 的状态。
  const recorder = useMeetingRecorder(meeting, importTranscribing, meetingImportJob);
  const liveSpeakerTrack = useLiveSpeakerTrack(meeting?.id);
  // 录音态只属于发起录音的那场会议：切到别的会议时不能把它伪装成「会议进行中」。
  const selectedIsRecording = Boolean(meeting && recorder.recordingMeetingId === meeting.id);
  const selectedRecorderPhase = selectedIsRecording ? recorder.phase : "idle";
  const dockPhase = recorder.phase === "idle" ? null : recorder.phase;
  const recordingElsewhere = Boolean(
    dockPhase && recorder.recordingMeetingId && recorder.recordingMeetingId !== meeting?.id
  );

  const updateNotices = useUpdateNotices(
    notify,
    openSettings,
    recorder.phase !== "idle" || importJobs.some(isActiveImportJob),
    preferences,
    !loading,
    updatePreferences
  );
  useExitFlush(recorder);
  const screenButtonRef = useRef<HTMLButtonElement>(null);
  const screenCapture = useScreenCapture({
    meetingId: recorder.recordingMeetingId ?? null,
    recording: recorder.phase === "recording",
    position: recorder.timelineMs,
    button: screenButtonRef,
    notify
  });
  const pageCount = useMeetingPages(meeting?.id).length;

  const importedMeeting = Boolean(meeting && isImportedMeeting(meeting, meetingImportJob));
  const workspaceStage = meeting
    ? (meetingImportJob || importedMeeting) && selectedRecorderPhase === "idle"
      ? "review"
      : deriveWorkspaceStage(meeting.status, selectedRecorderPhase)
    : null;
  const splitWorkspace = shouldUseTranscriptionWorkspace({
    stage: workspaceStage,
    imported: importedMeeting,
    job: meetingImportJob,
    jobsLoaded: importJobsLoaded
  });
  // 右侧面板退场保持：关闭后保留 240ms 播放收回动画（与 CSS panel-out 时长一致）。
  const panelPresence = useExitPresence(Boolean(rightPanelOpen && (meeting || libraryChat) && !splitWorkspace), 240);
  const openLibraryChat = useCallback((topicId: string | null, question?: string) => {
    setLibraryChat((current) => {
      if (!current) panelOpenBeforeLibraryChat.current = rightPanelOpen;
      return { scope: topicId ? { kind: "topic", topicId } : { kind: "all" }, question, nonce: (current?.nonce ?? 0) + 1 };
    });
    setRightPanelOpen(true);
  }, [rightPanelOpen]);
  const closeLibraryChat = () => {
    // 原来开着当前会议的问答就换回去；原来是收起的，跟着面板一起收回。
    if (splitWorkspace || (meeting && panelOpenBeforeLibraryChat.current)) setLibraryChat(null);
    else setRightPanelOpen(false);
  };
  useEffect(() => {
    if (!splitWorkspace && !rightPanelOpen && !panelPresence.mounted) setLibraryChat(null);
  }, [splitWorkspace, rightPanelOpen, panelPresence.mounted]);
  // 范围里的主题被删除后，面板没有可问的对象。
  const libraryChatTopicId = libraryChat?.scope.kind === "topic" ? libraryChat.scope.topicId : selectedTopicId;
  const libraryChatTopic = topics.find((topic) => topic.id === libraryChatTopicId) ?? null;
  const libraryChatOrphaned = libraryChat?.scope.kind === "topic" && !libraryChatTopic;
  useEffect(() => {
    if (libraryChatOrphaned) setLibraryChat(null);
  }, [libraryChatOrphaned]);
  const closeLibrary = useCallback(() => {
    setLibraryOpen(false);
    libraryButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (splitWorkspace && libraryOpen) document.getElementById("meeting-search")?.focus();
  }, [splitWorkspace, libraryOpen]);
  const importProcessingStatus = useMemo(
    () => describeImportProcessing(meetingImportJob),
    [meetingImportJob]
  );
  const transcriptionProfile = useMemo(
    () => profiles.find((profile) => profile.kind === "stt" && profile.isDefault)
      || profiles.find((profile) => profile.kind === "stt" && profile.enabled),
    [profiles]
  );
  /** 任务时勾选的转写档案清单（全部列出，默认档排在最前）。 */
  const sttProfiles = useMemo(
    () => [...profiles.filter((profile) => profile.kind === "stt")]
      .sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))),
    [profiles]
  );
  /** 「换个说法」用的模型，与主进程 resolveProfile 的选法一致。 */
  const rephraseModel = useMemo(() => {
    const online = profiles.filter((profile) => profile.kind === "llm" && profile.transport !== "local-summary");
    return online.find((profile) => profile.isDefault) ?? online.find((profile) => profile.enabled);
  }, [profiles]);
  const chatProfiles = useMemo(
    () => profiles.filter((profile) => profile.kind === "llm" && profile.transport !== "local-summary"),
    [profiles]
  );
  /** 当前转写是否跑在本机：失败提示据此把「改用本地 Whisper」换成「检查本地模型」。 */
  const transcriptionIsLocal = isLocalTranscriptionTransport(transcriptionProfile?.transport);
  const recordingReadiness = useMemo(() => meeting ? buildRecordingReadiness({
    mode: meeting.mode,
    microphone: permissionStatus?.microphone ?? null,
    screen: permissionStatus?.screen ?? null,
    systemAudioRequired: permissionStatus?.systemAudioRequired ?? false,
    transcriptionProfileName: transcriptionProfile?.name
  }) : null, [meeting, permissionStatus?.microphone, permissionStatus?.screen, permissionStatus?.systemAudioRequired, transcriptionProfile?.name]);

  // 会前只读取权限状态，不触发系统授权；真正的麦克风请求仍由“开始录音”动作负责。
  const refreshPermissionStatus = useCallback(async () => {
    try {
      setPermissionStatus(await api.system.getPermissions());
    } catch {
      setPermissionStatus(null);
    }
  }, []);

  useEffect(() => {
    if (!meeting || workspaceStage !== "prepare") return;
    void refreshPermissionStatus();
  }, [meeting?.id, refreshPermissionStatus, workspaceStage]);

  // 每次进入一个新阶段只应用一次默认布局；用户随后手动收起侧栏时不会被转写更新重新打开。
  useEffect(() => {
    if (!meeting || !workspaceStage) return;
    const key = `${meeting.id}:${workspaceStage}`;
    if (autoLayoutKeyRef.current === key) return;
    const previous = previousWorkspaceRef.current;
    if (previous?.meetingId === meeting.id && previous.stage === "live" && workspaceStage === "review") {
      setRecentlyFinalizedId(meeting.id);
      // 停止是单步操作，这里给出一键撤销入口：内容已保存，继续录音无缝追加。
      notify("录音已结束，内容已保存。", { label: "继续录音", run: continueRecording });
    } else if (previous?.meetingId !== meeting.id) {
      setRecentlyFinalizedId(null);
    }
    setLibraryOpen(false);
    setLiveDocument(null);
    setRightPanelOpen(!window.matchMedia("(max-width: 1040px)").matches && shouldAutoOpenRightPanel({
      stage: workspaceStage,
      transcriptCount: meeting.transcript.length,
      hasProcessingStatus: Boolean(importProcessingStatus)
    }));
    previousWorkspaceRef.current = { meetingId: meeting.id, stage: workspaceStage };
    autoLayoutKeyRef.current = key;
  }, [continueRecording, importProcessingStatus, meeting?.id, meeting?.transcript.length, notify, workspaceStage]);

  useEffect(() => {
    if (!recorder.warning) return;
    // 主进程的「需要授权」错误以 [LICENSE_REQUIRED] 前缀编码在 message 中（自定义 Error
    // 属性过不了 contextBridge）；这里解码后转成付费墙而非普通 Toast。
    if (recorder.warning.startsWith("[LICENSE_REQUIRED]")) {
      license.openPaywall(recorder.warning.replace(/^\[LICENSE_REQUIRED]\s*/, ""));
      return;
    }
    if (recorder.warning.startsWith("[MICROPHONE_PERMISSION_REQUIRED]")) {
      setPermissionsOpen(true);
      recorder.setWarning(null);
      return;
    }
    if (recorder.warning.startsWith(SYSTEM_AUDIO_PERMISSION_REQUIRED)) {
      const message = recorder.warning.replace(/^\[SYSTEM_AUDIO_PERMISSION_REQUIRED]\s*/, "");
      recorder.setWarning(null);
      notify(message, { label: "去授权", run: () => setPermissionsOpen(true) });
      return;
    }
    const message = recorder.warning;
    // 立即消费 warning：否则连续两次内容相同的警告不会重新触发本 effect。
    recorder.setWarning(null);
    notify(message);
  }, [recorder.warning]);

  // 首次转写失败时补一个带动作的 Toast：用户可能正停在纪要页，看不到转写视图里的持久横幅。
  // 每个失败周期只在「出现」时提示一次。
  const notifiedTranscriptionFailure = useRef(false);
  useEffect(() => {
    const failure = recorder.transcriptionFailure;
    if (!failure) {
      notifiedTranscriptionFailure.current = false;
      return;
    }
    if (notifiedTranscriptionFailure.current) return;
    notifiedTranscriptionFailure.current = true;
    notify("实时转写暂时不可用，录音仍在继续。", {
      label: transcriptionIsLocal ? "检查本地 Whisper" : "改用本地 Whisper",
      run: () => openSettings("transcription", "local-whisper")
    });
  }, [notify, openSettings, recorder.transcriptionFailure, transcriptionIsLocal]);

  const generateMeetingSummary = () => {
    const generate = () => void recorder.generateSummary(workspaceStage === "live" ? false : undefined);
    if (requirePremium("生成 AI 会议纪要", generate)) generate();
  };

  const refineKeyPoints = () => {
    const refine = () => void recorder.refineKeyPoints();
    if (requirePremium("AI 深度提炼关键结论", refine)) refine();
  };

  /** 开始录音的统一入口：一次只能录一场，并先过付费墙。 */
  const startRecording = async (target?: Meeting) => {
    if (recorder.phase !== "idle") {
      notify(`「${recorder.recordingMeeting?.title ?? "另一场会议"}」正在录音，请先结束当前录音${target ? "再开始新的" : ""}。`);
      return;
    }
    if (!requirePremium("录音、实时转写与自动纪要", () => void recorder.start(target))) return;
    await recorder.start(target);
  };

  const handleCreate = async (input: CreateMeetingInput, options?: { startRecording?: boolean }) => {
    const payload: CreateMeetingInput = input.topicId === undefined && selectedTopicId
      ? { ...input, topicId: selectedTopicId }
      : input;
    const created = await createMeeting(payload);
    setNewMeetingOpen(false);
    // 一键开会：对刚创建的会议立即启动录音（启动仍会做真实麦克风校验）。
    if (options?.startRecording) await startRecording(created);
    else notify("会议已创建，可以开始录音。");
    return created;
  };

  /** 免填写的一键开会：自动命名、沿用「新建会议默认模式」（默认线上麦克风 + 系统音频），创建后立即开始录音转录。 */
  const handleQuickStart = () => {
    void handleCreate({
      title: quickMeetingTitle(),
      mode: preferences.defaultMode === "offline" ? "offline" : "online",
      participants: ["我"],
      goals: [],
      tags: []
    }, { startRecording: true });
  };
  // 全局快捷键与原生应用菜单共用同一入口；用 ref 转发最新闭包，避免每次渲染重建监听。
  const quickStartRef = useRef(() => {});
  quickStartRef.current = handleQuickStart;
  const openNewMeetingRef = useRef(() => {});
  openNewMeetingRef.current = () => setNewMeetingOpen(true);
  const focusSearchRef = useRef(() => {});
  focusSearchRef.current = () => {
    if (splitWorkspace && !libraryOpen) setLibraryOpen(true);
    else document.getElementById("meeting-search")?.focus();
  };

  /**
   * 任意弹层打开时全局 ⌘K / ⌘N 必须让位：否则会在设置对话框背后创建会议并尝试开录，
   * 或把焦点抢到被遮住的搜索框。除 App 自有状态外还检测 DOM 中的弹层，
   * 覆盖组件内部自建的确认框、授权框与浮层菜单。
   */
  const overlayActive = useCallback(() => Boolean(document.querySelector(
    ".modal-backdrop, .import-drawer, .speaker-popover, .export-menu, .more-menu, .review-hero__menu"
  )) || newMeetingOpen || settings.settingsOpen || trashOpen || onboardingOpen || permissionsOpen
    || license.paywallOpen || importOpen || Boolean(liveDocument) || retranscribeConfirm.open || topicDeleteConfirm.open,
  [newMeetingOpen, settings.settingsOpen, trashOpen, onboardingOpen, permissionsOpen, license.paywallOpen, importOpen, liveDocument, retranscribeConfirm.open, topicDeleteConfirm.open]);

  // 全局快捷键：⌘K/Ctrl+K 聚焦会议搜索、⌘N/Ctrl+N 快速开始录音；
  // Escape 依次收起导出/更多菜单与导入抽屉，弹层自身的 Escape 由各自组件处理。
  useEffect(() => {
    const isTextEntry = (target: EventTarget | null) => {
      const element = target instanceof HTMLElement ? target : null;
      return Boolean(element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)));
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === "k") {
        if (overlayActive()) return;
        event.preventDefault();
        focusSearchRef.current();
        return;
      }
      if (meta && event.key.toLowerCase() === "n") {
        if (overlayActive() || isTextEntry(event.target)) return;
        event.preventDefault();
        quickStartRef.current();
        return;
      }
      if (event.key === "Escape") {
        if (moreOpen) { setMoreOpen(false); return; }
        if (exportOpen) { setExportOpen(false); return; }
        if (importOpen) { setImportOpen(false); return; }
        if (splitWorkspace && libraryOpen) closeLibrary();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeLibrary, exportOpen, importOpen, libraryOpen, splitWorkspace, moreOpen, overlayActive]);

  // 入口先打开导入抽屉。选取或拖入录音后，由用户确认入队归档。
  const pickImportFiles = async () => {
    try {
      const files = await api.imports.choose();
      if (files.length) imports.addCandidates(files);
    } catch (error) { notify(error instanceof Error ? error.message : "无法选择录音文件。"); }
  };
  const applyDroppedFiles = async (dropped: File[]) => {
    try {
      const files = await api.imports.fromDropped(dropped);
      if (!files.length) return false;
      imports.addCandidates(files);
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : "无法读取拖入的文件。");
      return false;
    }
  };
  const handleImport = () => {
    const openImport = () => setImportOpen(true);
    if (requirePremium("导入录音并自动处理", openImport)) openImport();
  };
  const importActionRef = useRef(() => {});
  importActionRef.current = handleImport;

  const addPhotos = useMeetingPhotos({
    meetingId: meeting?.id,
    position: () => selectedIsRecording
      ? recorder.timelineMs()
      : playback.playbackMs || Math.max((meeting?.durationSeconds ?? 0) * 1000, meeting?.transcript.at(-1)?.endMs ?? 0),
    blocked: overlayActive,
    notify
  });
  const photoInputRef = useRef<HTMLInputElement>(null);

  const fileDrop = useFileDrop({
    blocked: overlayActive,
    onDrop: (dropped) => {
      if (dropped.every(isImageFile)) {
        if (meeting) void addPhotos(dropped);
        else notify("先选中一场会议，再把图片放进来。");
        return;
      }
      const openDroppedFiles = async () => {
        if (await applyDroppedFiles(dropped)) setImportOpen(true);
      };
      if (requirePremium("导入录音并自动处理", openDroppedFiles)) void openDroppedFiles();
    }
  });

  // 原生应用菜单由主进程转发动作：⌘, 偏好设置、检查更新、新建/导入等入口在这里统一落地。
  useEffect(() => api.system.onMenuAction((action) => {
    // 已有弹层在前台时不叠加第二个动作（尤其设置、新建表单）。
    if (overlayActive()) return;
    switch (action) {
      case "new-meeting": openNewMeetingRef.current(); break;
      case "quick-start": quickStartRef.current(); break;
      case "import": importActionRef.current(); break;
      case "settings": openSettings(); break;
      case "check-updates": openSettings("updates"); break;
      case "focus-search": focusSearchRef.current(); break;
    }
  }), [openSettings, overlayActive]);

  /**
   * 重新转录当前会议：清空旧逐字稿，用已归档录音重跑转写/识别/纪要。
   * 无归档录音、正在录音或已有任务在处理时，主进程会给出可读的错误原因。
   */
  const handleRetranscribe = async () => {
    const target = meeting;
    if (!target) return;
    if (recorder.phase !== "idle" && recorder.recordingMeetingId === target.id) {
      notify("这场会议正在录音，请先结束后再重新转录。");
      return;
    }
    if (!requirePremium("重新转录会议录音", () => void handleRetranscribe())) return;
    if (target.transcript.length > 0 && !(await retranscribeConfirm.confirm({
      title: "重新转录这场会议？",
      body: "会清空当前逐字稿，从已归档的录音重新识别并生成纪要；你的笔记和手动锁定的纪要内容会保留。",
      confirmLabel: "重新转录"
    }))) return;
    if (retranscribeRequestRef.current) return;
    retranscribeRequestRef.current = true;
    try {
      // 立刻按返回的任务快照抬高「处理中」状态：不等推送到达，按钮就不会在启动瞬间闪回。
      imports.trackJob(await api.imports.retranscribe(target.id));
      setImportOpen(true);
    } catch (error) {
      notify((error instanceof Error ? error.message : "无法开始重新转录。").replace(/^Error invoking remote method '[^']+':\s*/, ""));
    } finally {
      retranscribeRequestRef.current = false;
    }
  };

  // 会议文档统一变更入口：整份替换，由 store 负责乐观更新 + 持久化。
  const handleMeetingChange = (next: Meeting) => {
    updateMeeting(next.id, () => next);
  };
  // 异步结果的增量合并入口：基于 store 里的最新会议计算，不覆盖请求期间的其它编辑。
  const handleMeetingPatch = useCallback((id: string, updater: (current: Meeting) => Meeting) => {
    void updateMeeting(id, updater);
  }, [updateMeeting]);

  // 侧栏行内星标：切换收藏（收藏项固定在会议库顶部）。
  const handleToggleFavorite = useCallback((id: string) => {
    void updateMeeting(id, (current) => ({ ...current, favorite: !current.favorite }));
  }, [updateMeeting]);

  // 侧栏行内删除：软删除移入最近删除，可在「最近删除」中恢复。
  const handleDeleteMeeting = useCallback(async (id: string) => {
    try {
      await deleteMeeting(id);
      notify("会议已移到最近删除，可在最近删除中恢复。");
    } catch (error) {
      notify(error instanceof Error ? error.message : "删除会议失败，请稍后重试。");
    }
  }, [deleteMeeting, notify]);

  /** 侧栏动作在双栏工作区里先收起浮出的会议库。 */
  const fromLibrary = (action: () => void) => () => {
    if (splitWorkspace) closeLibrary();
    action();
  };

  // 首次加载且尚无可选会议时展示全屏 loading，避免闪烁空状态。
  if (loading && !meeting) {
    return (
      <div className="app-loading">
        <BrandMark className="app-loading__mark" size={42} />
        <p>正在打开MinuteFlow…</p>
      </div>
    );
  }

  const toastAtBottom = Boolean(toast && (toast.action || toast.secondaryAction));

  // 无会议时逐字稿侧栏不可能渲染，也不预留它的栅格列——否则右侧留出的空白列
  // 会让空状态引导在视觉上偏离居中。
  return (
    <div
      className={`app-shell ${timelinePreview ? "app-shell--timeline " : ""}${meeting || libraryChat ? "app-shell--document" : ""} ${splitWorkspace ? "app-shell--live" : rightPanelOpen && (meeting || libraryChat) ? "app-shell--right-open" : ""} ${splitWorkspace && libraryOpen ? "app-shell--library-open" : ""}`}
      {...fileDrop.rootProps}
    >
      {splitWorkspace && libraryOpen && <div className="live-library-scrim" aria-hidden="true" onClick={closeLibrary} />}
      <Sidebar
        timelinePreview={timelinePreview}
        meetings={sidebarMeetings}
        allMeetings={meetings}
        topics={topics}
        selectedTopicId={selectedTopicId}
        selectedId={selectedId}
        onSelect={(id) => {
          if (splitWorkspace) closeLibrary();
          if (id === selectedId) return;
          // 空间连续：在列表里往下选，新会议从下方推入；往上选则从上方推入。
          const from = sidebarMeetings.findIndex((item) => item.id === selectedId);
          const to = sidebarMeetings.findIndex((item) => item.id === id);
          // 共享元素：被点中的会议标题从列表里「飞」到文档标题位，交代新内容的来处。
          const sourceTitle = document.querySelector(`.lib-row[data-meeting-id="${CSS.escape(id)}"] .lib-row__title`);
          withViewTransition(() => selectMeeting(id), ["meeting", to > from ? "forward" : "backward"], {
            name: "meeting-title",
            from: sourceTitle,
            to: ".document-header__topic input"
          });
        }}
        onSelectTopic={(topicId) => selectTopic(topicId)}
        onCreateTopic={async (input) => {
          const created = await createTopic(input);
          void useMeetingStore.getState().setSearch("");
          selectTopic(created.id);
        }}
        onUpdateTopic={async (id, input) => { await updateTopic(id, input); }}
        onDeleteTopic={async (id) => {
          const topic = topics.find((item) => item.id === id);
          if (!topic || !(await topicDeleteConfirm.confirm({
            title: `删除「${topic.name}」？`,
            body: "此主题下的会议将保留在「全部会议」中。",
            confirmLabel: "删除主题",
            destructive: true
          }))) return false;
          await deleteTopic(id);
          return true;
        }}
        onAssignMeetingTopic={assignMeetingTopic}
        onAskLibrary={(topicId, question) => {
          if (splitWorkspace) closeLibrary();
          openLibraryChat(topicId, question);
        }}
        trailSessionId={libraryChat ? libraryChatSessionId(libraryChat.scope) : null}
        onNotify={notify}
        onQuickStart={handleQuickStart}
        onNew={fromLibrary(() => setNewMeetingOpen(true))}
        onImport={fromLibrary(handleImport)}
        onLocatePage={(hit) => jumpToMinutesSource(hit.meetingId, hit.startMs, undefined, true, hit.pageId)}
        onToggleFavorite={handleToggleFavorite}
        onDeleteMeeting={handleDeleteMeeting}
        onTodos={fromLibrary(() => setTodos({}))}
        onTrash={fromLibrary(() => setTrashOpen(true))}
        onSettings={fromLibrary(() => openSettings())}
        updateReady={Boolean(updateNotices.updateReadyVersion)}
      />

      <main
        className={`main-pane ${splitWorkspace ? "main-pane--live" : workspaceStage ? `main-pane--${workspaceStage}` : ""}`}
        {...fileDrop.zoneProps}
      >
        {fileDrop.dragActive && (
          <div className="drop-target" aria-hidden="true">
            <div className="drop-target__inner">
              <FileArrowUp size={30} weight="duotone" />
              <strong>{fileDrop.dragImages ? (meeting ? "松开以放进这场会议" : "先选中一场会议") : "松开以导入录音"}</strong>
              <span>{fileDrop.dragImages ? "图片只存在本机" : "音频会归档到会议库，并在后台开始转录"}</span>
            </div>
          </div>
        )}
        {meeting ? (
          <>
            <MeetingHeader
              meeting={meeting}
              stage={workspaceStage}
              splitWorkspace={splitWorkspace}
              saving={saving}
              libraryOpen={libraryOpen}
              libraryButtonRef={libraryButtonRef}
              onToggleLibrary={() => libraryOpen ? closeLibrary() : setLibraryOpen(true)}
              playerAvailable={playerAvailable}
              playerOpen={playback.playerOpen}
              onTogglePlayer={() => playback.setPlayerOpen((value) => !value)}
              showNotesButton={importedMeeting && workspaceStage !== "live"}
              onOpenNotes={() => setLiveDocument("notes")}
              exportOpen={exportOpen}
              onOpenExport={openExportMenu}
              moreOpen={moreOpen}
              onToggleMore={() => {
                setExportOpen(false);
                setMoreOpen((value) => !value);
              }}
              onCloseMore={() => setMoreOpen(false)}
              rightPanelOpen={rightPanelOpen}
              onToggleRightPanel={() => setRightPanelOpen((value) => !value)}
              onTitleChange={(title) => {
                void updateMeeting(meeting.id, (current) => ({
                  ...current,
                  title,
                  // 主题变化后已有纪要标记为待更新，后续 AI 纪要使用最新主题。
                  summary: current.summary.updatedAt ? { ...current.summary, stale: true } : current.summary
                }));
              }}
              onToggleFavorite={() => handleMeetingChange({ ...meeting, favorite: !meeting.favorite })}
              onOpenRecordingFolder={async () => {
                try {
                  await api.recordings.open(meeting.id);
                } catch (error) {
                  notify(error instanceof Error ? error.message : "无法打开录音位置。");
                }
              }}
              onAddPhotos={() => photoInputRef.current?.click()}
              onReadPages={pageCount > 0 ? () => usePagesStore.getState().openReading(meeting.id) : undefined}
              onContinueRecording={workspaceStage === "review" && !importProcessingStatus ? continueRecording : undefined}
              onRetranscribe={importedMeeting && workspaceStage === "review" && importJobsLoaded && playerAvailable && !importProcessingStatus
                ? () => void handleRetranscribe()
                : undefined}
              onDelete={() => void handleDeleteMeeting(meeting.id)}
            />

            <MeetingPlayer
              key={`${meeting.id}:${meetingImportJob?.audioAssetId || "pending"}`}
              meetingId={meeting.id}
              durationSeconds={meeting.durationSeconds}
              transcript={meeting.transcript}
              summary={meeting.summary}
              seekToMs={playback.seekToMs}
              open={playback.playerOpen}
              onClose={playback.closePlayer}
              onAvailabilityChange={playback.handlePlayerAvailability}
              onTimeChange={playback.setPlaybackMs}
              onPlayingChange={playback.setPlaybackPlaying}
              onError={notify}
            />

            <DocumentWorkspace
              meeting={meeting}
              stage={workspaceStage!}
              splitWorkspace={splitWorkspace}
              readiness={recordingReadiness!}
              elapsed={recorder.elapsed}
              recentlyFinalized={recentlyFinalizedId === meeting.id}
              processingStatus={importProcessingStatus}
              importJob={meetingImportJob}
              sttProfiles={sttProfiles}
              onRetryImport={(id, sttProfileId) => void imports.retryImportJob(id, sttProfileId)}
              onCancelImport={(id) => void imports.cancelImportJob(id)}
              onSkipDiarization={(id) => void imports.skipImportDiarizationJob(id)}
              onRetranscribe={importJobsLoaded ? () => void handleRetranscribe() : undefined}
              playbackMs={playback.playbackMs}
              playbackPlaying={playback.playbackPlaying}
              onSeek={seekTo}
              minutesJump={playback.minutesJump?.meetingId === meeting.id ? playback.minutesJump : null}
              onJumpToMinutesSource={(ms, segmentId, from) => revealSource(meeting.id, ms, segmentId, from)}
              emptyActionLabel={workspaceStage === "review" ? "继续录音" : undefined}
              onEmptyAction={workspaceStage === "review" ? continueRecording : undefined}
              onChange={handleMeetingChange}
              onPatch={handleMeetingPatch}
              onOpenTodos={(target) => setTodos({ meetingId: meeting.id, ...target })}
              onOpenMeeting={openLibraryMeeting}
              onNotify={notify}
              onStartRecording={() => startRecording()}
              onConfigureTranscription={() => openSettings(meetingImportJob?.status === "waiting_for_summary_model" ? "llm" : "transcription")}
              transcriptionFailure={selectedIsRecording ? recorder.transcriptionFailure : null}
              transcriptionIsLocal={transcriptionIsLocal}
              onUseLocalWhisper={() => openSettings("transcription", "local-whisper")}
              onChooseTranscriptionService={() => openSettings("transcription", isAppleOnDeviceUnsupported(recorder.transcriptionFailure?.message) ? "apple-speech" : "online-transcription")}
              onDismissTranscriptionFailure={recorder.dismissTranscriptionFailure}
              onOpenPermissions={() => setPermissionsOpen(true)}
              onGenerateSummary={generateMeetingSummary}
              onRefineKeyPoints={refineKeyPoints}
              onCancelSummary={() => void recorder.cancelSummary()}
              visualSummaryError={recorder.visualSummaryError}
              onRetryVisualSummary={() => {
                if (requirePremium("生成视觉会议纪要", () => void recorder.generateVisualSummary())) void recorder.generateVisualSummary();
              }}
              summaryBusy={recorder.summaryBusy}
              summaryProgress={recorder.summaryProgress}
              liveDocument={liveDocument}
              onCloseLiveDocument={closeLiveDocument}
            />

            {workspaceStage === "live" && (
              <RecorderBar
                meeting={meeting}
                phase={recorder.phase}
                elapsed={recorder.elapsed}
                levels={recorder.levels}
                queue={recorder.queue}
                transcriptionReady={recordingReadiness?.hasTranscription ?? false}
                sttProfiles={sttProfiles}
                activeSttProfileId={recorder.activeSttProfile?.id}
                activeSttProfileName={recorder.activeSttProfile?.name}
                onSelectSttProfile={(profileId) => recorder.selectSttProfile(profileId)}
                onManageTranscription={() => openSettings("transcription")}
                systemAudioActive={recorder.systemAudioActive}
                systemAudioBusy={recorder.systemAudioBusy}
                onToggleSystemAudio={() => void recorder.toggleSystemAudio()}
                screenControl={(
                  <ScreenCaptureControl
                    ref={screenButtonRef}
                    capture={screenCapture}
                    count={pageCount}
                    onOpenSettings={() => setPermissionsOpen(true)}
                  />
                )}
                openItems={(
                  <OpenItems
                    key={meeting.id}
                    meeting={meeting}
                    busy={recorder.summaryBusy}
                    onRefresh={() => void recorder.generateSummary(false)}
                    onChange={handleMeetingPatch}
                    onJumpToSource={(ms, segmentId, from) => revealSource(meeting.id, ms, segmentId, from)}
                  />
                )}
                speakerTrack={liveSpeakerTrack}
                speakerRibbons={liveSpeakerTrack && (
                  <SpeakerRibbons
                    key={meeting.id}
                    meetingId={meeting.id}
                    levels={recorder.levels}
                    recording={recorder.phase === "recording"}
                    names={meeting.participants.filter(isNamedSpeaker)}
                    onRename={(speakerId, name, remember) => {
                      handleMeetingPatch(meeting.id, (current) => renameSpeakerInMeeting(current, speakerId, name));
                      liveSpeakersStore.rename(meeting.id, speakerId, name, remember);
                      // 发言人的名字也是这个主题里会反复出现的专名。
                      void api.vocabulary.learn({ meetingId: meeting.id, source: "speaker", right: name }).catch(() => {});
                    }}
                  />
                )}
                transcriptionFailed={Boolean(recorder.transcriptionFailure)}
                onFixTranscription={() => openSettings("transcription", "local-whisper")}
                onStart={async () => {
                  if (!requirePremium("录音、实时转写与自动纪要", () => void recorder.start())) return;
                  await recorder.start();
                }}
                onPause={recorder.pause}
                // 结束录音：双栏实时布局在一次视图转场里形变成会后文档——实时总结长成纪要，
                // 转写收进「转写」标签，录音条沉下去；终稿随后在同一位置接力生成。
                onStop={() => recorder.stop({ settle: (commit) => withViewTransition(commit, ["finalize"]) })}
                onOpenNotes={() => setLiveDocument("notes")}
                onMark={() => {
                  const time = formatDuration(recorder.elapsed);
                  const marker = `[${time}] 重点标记`;
                  handleMeetingChange({
                    ...meeting,
                    notes: [...meeting.notes, marker],
                    notesMarkdown: [meeting.notesMarkdown || meeting.notes.join("\n\n"), marker].filter(Boolean).join("\n\n")
                  });
                  notify(`已在 ${time} 添加重点标记。`);
                }}
              />
            )}
          </>
        ) : searching ? (
          <EmptyState variant="search" onClear={() => void setSearch("")} />
        ) : (
          <EmptyState
            onNew={handleQuickStart}
            onTemplate={() => setNewMeetingOpen(true)}
            onImport={handleImport}
          />
        )}
      </main>

      {/* 录音中切到别的会议：保持录音可见可停，点「回到录音」跳回原会议。 */}
      {recordingElsewhere && dockPhase && recorder.recordingMeeting && (
        <RecordingDock
          title={recorder.recordingMeeting.title}
          phase={dockPhase}
          elapsed={recorder.elapsed}
          onOpen={() => {
            if (searching) void setSearch("");
            selectMeeting(recorder.recordingMeeting!.id);
          }}
          onPause={() => void recorder.pause()}
          onStop={() => void recorder.stop()}
        />
      )}

      {/* 菜单遮罩：导出/更多菜单打开时拦截外部点击，点任意空白处即收起菜单。 */}
      {(exportOpen || moreOpen) && (
        <div
          className="menu-scrim"
          aria-hidden="true"
          onClick={() => {
            setExportOpen(false);
            setMoreOpen(false);
          }}
        />
      )}

      {libraryChat && (splitWorkspace || panelPresence.mounted) && (
        <LibraryChatPanel
          request={libraryChat}
          topic={libraryChatTopic}
          profiles={chatProfiles}
          preferences={preferences}
          split={splitWorkspace}
          closing={!splitWorkspace && panelPresence.closing}
          onScopeChange={(scope) => setLibraryChat((current) => current && { scope, nonce: current.nonce })}
          onUpdatePreferences={updatePreferences}
          onClose={closeLibraryChat}
          onOpenSettings={() => openSettings("llm")}
          onOpenMeeting={openLibraryMeeting}
          onJumpToSource={revealSource}
        />
      )}
      {meeting && !libraryChat && (splitWorkspace || panelPresence.mounted) && (
        <ChatPanel
          meeting={meeting}
          profiles={chatProfiles}
          closing={!splitWorkspace && panelPresence.closing}
          onClose={() => setRightPanelOpen(false)}
          onOpenSettings={() => openSettings("llm")}
          onJumpToSource={(ms, segmentId, from) => revealSource(meeting.id, ms, segmentId, from)}
          recordingMs={workspaceStage === "live" && recorder.recordingMeetingId === meeting.id ? recorder.timelineMs : undefined}
          liveSummary={splitWorkspace ? (
            <LiveSummary
              meeting={meeting}
              importJob={workspaceStage === "live" ? undefined : meetingImportJob}
              recording={workspaceStage === "live"}
              busy={recorder.summaryBusy}
              progress={recorder.summaryProgress}
              onChange={handleMeetingChange}
              onRefresh={generateMeetingSummary}
              onCancel={() => void recorder.cancelSummary()}
              onPauseImport={(id) => void imports.cancelImportJob(id)}
              onEdit={() => setLiveDocument("summary")}
              onConfigureSummary={() => openSettings("llm")}
              summaryProfiles={profiles}
              onRetryImport={(id, llmProfileId) => imports.retryImportJob(id, undefined, llmProfileId)}
              onJumpToSource={(ms, segmentId, from) => revealSource(meeting.id, ms, segmentId, from)}
            />
          ) : undefined}
        />
      )}

      <NewMeetingDialog
        open={newMeetingOpen}
        onClose={() => setNewMeetingOpen(false)}
        onCreate={handleCreate}
      />
      {meeting && (
        <ExportDialog
          open={exportOpen}
          meeting={meeting}
          hasAudio={playerAvailable}
          onClose={() => setExportOpen(false)}
          onDone={(message) => notify(message)}
          onError={(message) => notify(`导出失败：${message}`)}
          onPremiumRequired={(reason, resume) => requirePremium(reason, resume)}
        />
      )}
      <SettingsDialog
        open={settings.settingsOpen}
        initialTab={settings.settingsTab}
        initialFocus={settings.settingsFocus}
        guided={settings.guidedSettings}
        onGuidedSave={setOnboardingSavedModel}
        onOpenOnboarding={() => {
          settings.setSettingsOpen(false);
          setOnboardingOpen(true);
        }}
        licenseStatus={license.licenseStatus}
        onLicenseStatusChange={license.setLicenseStatus}
        recordingActive={recorder.phase !== "idle"}
        importActive={importJobs.some(isActiveImportJob)}
        updateReadyVersionHint={updateNotices.updateReadyVersion}
        upgradedFromVersion={updateNotices.upgradedFromVersion}
        onClose={() => {
          settings.setSettingsOpen(false);
          // 从导入抽屉进入设置：保存/关闭后回到抽屉，候选文件与任务队列都还在。
          if (settings.settingsReturnRef.current === "import") {
            settings.settingsReturnRef.current = null;
            setImportOpen(true);
          }
        }}
      />
      <TodosDialog
        target={todos}
        meetings={meetings}
        modelName={rephraseModel?.name}
        onClose={() => setTodos(null)}
        onPatch={handleMeetingPatch}
        onOpenMeeting={openLibraryMeeting}
        onJumpToSource={revealSource}
        onNotify={notify}
        onPremiumRequired={(reason, resume) => requirePremium(reason, resume)}
      />
      <DeletedMeetingsDialog
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onRestored={initialize}
      />
      <ConfirmDialog open={topicDeleteConfirm.open} request={topicDeleteConfirm.request} onSettle={topicDeleteConfirm.settle} />
      <ConfirmDialog open={retranscribeConfirm.open} request={retranscribeConfirm.request} onSettle={retranscribeConfirm.settle} />
      <OnboardingDialog
        open={onboardingOpen && !settings.settingsOpen}
        profiles={profiles}
        savedModel={onboardingSavedModel}
        canGenerateSample={license.licensed}
        onComplete={async () => {
          setOnboardingSavedModel(undefined);
          await updatePreferences({ ...preferences, onboardingCompleted: true });
          setOnboardingOpen(false);
        }}
        onConfigureModels={(tab, focus) => openSettings(tab, focus, true)}
      />
      <SystemPermissionsDialog
        open={permissionsOpen}
        returningUser={preferences.permissionSetupResume || (preferences.systemPermissionsCompleted && preferences.permissionsVersion < 2)}
        onComplete={async () => {
          await updatePreferences(finishPermissionSetup(preferences));
          setPermissionsOpen(false);
          void refreshPermissionStatus();
        }}
        onSkip={async () => {
          // 跳过首次权限墙：只记录“已走完该流程”，不动系统权限；首次开始录音时会按需引导授权。
          await updatePreferences(finishPermissionSetup(preferences));
          setPermissionsOpen(false);
          notify("已跳过授权。首次开始录音时会再引导你完成麦克风授权。");
        }}
      />
      <PaywallDialog
        open={license.paywallOpen}
        reason={license.paywallReason}
        status={license.licenseStatus}
        onStatusChange={license.setLicenseStatus}
        onClose={license.handlePaywallClose}
      />
      <ImportDrawer
        open={importOpen}
        candidates={imports.importCandidates}
        jobs={importJobs}
        profiles={profiles}
        transcriptionLanguage={preferences.transcriptionLanguage}
        onClose={() => setImportOpen(false)}
        onPick={pickImportFiles}
        onDrop={async (files) => { await applyDroppedFiles(files); }}
        onChange={imports.setImportCandidates}
        onEnqueue={async (items, options) => {
          const result = await imports.enqueueImports(items, options);
          if (!result) return false;
          if (result.meetingId) selectMeeting(result.meetingId);
          setImportOpen(false);
          return true;
        }}
        onRetry={(id) => void imports.retryImportJob(id)}
        onCancel={(id) => void imports.cancelImportJob(id)}
        onSkipDiarization={(id) => void imports.skipImportDiarizationJob(id)}
        onOpenMeeting={openImportedMeeting}
        onConfigure={(kind) => {
          settings.settingsReturnRef.current = "import";
          setImportOpen(false);
          openSettings(kind);
        }}
      />

      {/* 错误与操作反馈分成两条独立通道：store 错误（警告样式）不再吞掉成功提示。
          带撤销/直达动作的提示贴近底部录音条。 */}
      {/* 顶部通道共用一个叠放容器：错误与普通提示同时出现时上下排列，而不是重叠在同一位置。 */}
      {(error || (toast && !toastAtBottom)) && (
        <div className="toast-stack">
          {error && <Toast tone="warning" message={error} onClose={clearError} />}
          {toast && !toastAtBottom && <Toast message={toast.message} onClose={dismissToast} />}
        </div>
      )}
      {toast && toastAtBottom && (
        <div className="toast-stack toast-stack--bottom">
          <Toast placement="bottom" message={toast.message} action={toast.action} secondaryAction={toast.secondaryAction} onClose={dismissToast} />
        </div>
      )}

      <SourcePreview />
      <PageReadingDialog
        profiles={chatProfiles}
        preferences={preferences}
        hasMinutes={Boolean(meeting && hasSummaryContent(meeting.summary))}
        onUpdatePreferences={updatePreferences}
        onProfilesChange={useMeetingStore.getState().loadProfiles}
        onOpenSettings={() => openSettings("llm")}
        onUpdateMinutes={generateMeetingSummary}
        gate={(run) => requirePremium("让模型看图", run)}
      />
      <PageViewer
        notify={notify}
        onLocate={(page) => {
          if (page.meetingId !== useMeetingStore.getState().selectedId) selectMeeting(page.meetingId);
          jumpToMinutesSource(page.meetingId, page.startMs, undefined, false, page.id);
        }}
      />
      <input
        ref={photoInputRef}
        type="file"
        accept="image/*,.heic,.heif"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          void addPhotos(files);
        }}
      />

      <button
        className="floating-settings"
        aria-label={updateNotices.updateReadyVersion ? "打开设置（有新版本待重启更新）" : "打开设置"}
        title={updateNotices.updateReadyVersion ? "新版本已就绪，点击查看更新内容或重启更新" : undefined}
        onClick={() => openSettings()}
      >
        <GearSix size={19} />
        {updateNotices.updateReadyVersion && <span className="sidebar-update-dot sidebar-update-dot--floating" aria-hidden="true" />}
      </button>
      {!license.licensed && (
        <button className="floating-unlock" onClick={() => license.openPaywall("解锁完整工作流")}>
          <LockKey size={16} /> 解锁 MinuteFlow
        </button>
      )}
    </div>
  );
}

function formatDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  return [hours, minutes, remaining].map((value) => String(value).padStart(2, "0")).join(":");
}
