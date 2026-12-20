/**
 * Zustand 全局状态仓库：会议列表、选中项、搜索词、模型档案与用户偏好的唯一数据源。
 * 数据流：组件调用 action → 先乐观更新内存 state（UI 即时反馈）→ 再经 api 持久化
 * （Electron 主进程写本地磁盘 / 浏览器兜底写 localStorage）→ 用保存结果回填 state。
 *
 * 所属层：渲染层状态（Zustand store）。
 * 主要导出：useMeetingStore。
 */
import { create } from "zustand";
import { api } from "../lib/api";
import { mergeTranscriptSegments } from "../lib/transcript";
import { mergeSummaryRevision, resolveImportedSummaryMerge } from "../lib/summary";
import { mergeRefinedTranscript } from "../../shared/transcript-refine.mjs";
import type { CreateMeetingInput, Meeting, MeetingPreferences, MeetingSummary, MeetingTopic, ModelProfile, TopicColor, TranscriptSegment } from "../types";

/**
 * 转录增量落盘的节流间隔：录音中每 8 秒产生一条新段落，逐条全量保存会造成
 * “会议级 UPSERT × 段落全量重写”的写放大；这里改为内存即时入账、至多每 10 秒
 * 冲刷一次（停止录音时立即冲刷兜底）。
 */
const TRANSCRIPT_FLUSH_INTERVAL_MS = 10_000;

/**
 * 编辑类更新（标题 / 笔记 / 参与者）的落盘防抖窗口：逐字输入时只保存最后一次，
 * 避免每敲一个字符就全量 UPSERT、标题栏「正在保存」反复闪烁。
 */
const EDIT_SAVE_DEBOUNCE_MS = 400;
const editSaveTimers = new Map<string, number>();
/**
 * 每会议单调递增的修订号：任何内存变更（含 persist=false 的转写追加）都会推进。
 * 保存请求在真正发出时记录修订号，响应回填前再比对一次，慢响应不会覆盖之后的新内容。
 */
const meetingRevisions = new Map<string, number>();

interface MeetingState {
  meetings: Meeting[];
  /** 左侧会议主题列表。 */
  topics: MeetingTopic[];
  /** 当前选中的侧栏主题 id；null 表示查看全部会议。 */
  selectedTopicId: string | null;
  /** 当前选中的会议 id（会议库高亮项，null 表示空状态）。 */
  selectedId: string | null;
  /** 当前搜索框输入文本。 */
  search: string;
  /** 最近一次已完成查询的搜索词（用于侧栏高亮与空状态展示，避免中文输入法拼写中途闪烁）。 */
  appliedSearch: string;
  /** 搜索命中的会议 id 列表（保持后端相关度排序）；null 表示当前未过滤，展示全部 meetings。 */
  searchResultIds: string[] | null;
  profiles: ModelProfile[];
  preferences: MeetingPreferences;
  /** 首次加载中（控制全屏 loading）。 */
  loading: boolean;
  /** 持久化进行中（标题栏“正在保存/已自动保存”指示）。 */
  saving: boolean;
  /** 全局错误消息（Toast 展示）。 */
  error: string | null;
  /** 并行加载会议/档案/偏好，完成应用启动所需的全部基础数据。 */
  initialize(): Promise<void>;
  /** 按当前搜索词重新拉取会议列表；选中项被删时回落到第一个。 */
  refreshMeetings(): Promise<void>;
  /** 更新搜索词并重新查询（侧栏搜索框输入）；composing=true 时仅更新输入值，等待输入法上屏再检索。 */
  setSearch(value: string, options?: { composing?: boolean }): Promise<void>;
  selectMeeting(id: string): void;
  /** 切换当前筛选的侧栏主题（null 表示全部会议）。 */
  selectTopic(id: string | null): void;
  createTopic(input: { name: string; color?: TopicColor }): Promise<MeetingTopic>;
  updateTopic(id: string, input: { name?: string; color?: TopicColor }): Promise<MeetingTopic>;
  deleteTopic(id: string): Promise<void>;
  /** 拖拽或操作修改会议所属主题（topicId=null 表示移出主题）。 */
  assignMeetingTopic(meetingId: string, topicId: string | null): Promise<void>;
  /** 合并后台导入快照，只更新队列拥有的字段，保留用户正在编辑的标题与笔记。 */
  mergeImportedMeeting(meeting: Meeting): void;
  /**
   * 并入会后精修结果：在 store 最新转写上合并（保留用户改过、或精修期间新增/改动的段落），
   * 再落盘。主进程已经保存过一次，这里再合并是为了不丢渲染层尚未冲刷的编辑。
   */
  applyRefinedTranscript(
    id: string,
    snapshot: TranscriptSegment[],
    refinedByTrack: Record<string, TranscriptSegment[]>,
    refinedWindows?: Record<string, { startMs: number; endMs: number }[]>
  ): Promise<void>;
  createMeeting(input: CreateMeetingInput): Promise<Meeting>;
  /** 乐观更新：updater 产出新会议后先改内存，persist=true 时再走 api 保存并回填。 */
  updateMeeting(id: string, updater: (meeting: Meeting) => Meeting, persist?: boolean): Promise<void>;
  /** 并入一条定稿转写段落（去重合并 + 纪要置 stale），落盘走节流冲刷。 */
  appendTranscript(id: string, segment: TranscriptSegment): Promise<void>;
  /** 并入一条临时（provisional）转写段落：只更新内存展示，不置 stale、不落盘。 */
  appendProvisionalTranscript(id: string, segment: TranscriptSegment): void;
  /** 移除一条临时段落（转写失败/空结果时），只影响内存展示。 */
  dropProvisionalTranscript(id: string, segmentId?: string): void;
  /** 立即把某会议当前的内存状态（过滤临时段后）持久化；清除其节流定时器。 */
  flushMeeting(id: string): Promise<void>;
  /** 立即冲刷所有待防抖的编辑（窗口关闭 / 退出前兜底）。 */
  flushPendingSaves(): Promise<void>;
  /** 整体替换会议纪要（AI 结果合并锁定字段后调用）。 */
  updateSummary(id: string, summary: MeetingSummary): Promise<void>;
  /**
   * 批量改写段落文本：transform 在 store 内部的「最新」转写上执行，返回 null 表示不改。
   * 用于查找替换与撤销——渲染层持有的 meeting 是渲染快照，直接用它回写会丢掉
   * 录音期间刚追加/更新的段落。返回实际改写的段落数（同步返回）。
   */
  patchTranscript(id: string, transform: (segment: TranscriptSegment) => string | null): number;
  /** 软删除会议（移入“最近删除”），并修正选中项。 */
  deleteMeeting(id: string): Promise<void>;
  /** 直接替换档案列表（设置页本地编辑后的同步）。 */
  setProfiles(profiles: ModelProfile[]): void;
  loadProfiles(): Promise<void>;
  /** 先乐观保存偏好，再经 api 持久化；失败时仅置 error 不回滚 UI。 */
  updatePreferences(preferences: MeetingPreferences): Promise<void>;
  clearError(): void;
}

// 各会议待冲刷的节流定时器（meetingId → timer），模块级保证 store 重建也不悬挂。
const flushTimers = new Map<string, number>();
/**
 * 本次会话内已软删的会议 id：后台导入/分离任务可能仍持有旧快照，完成时会推送
 * imports:meeting-updated。若不做拦截，这些推送会把已删会议重新插回侧栏。
 * 列表刷新以数据库为准，刷新后清空（回收站恢复也走刷新）。
 */
const deletedMeetingIds = new Set<string>();
/** 已发出但尚未回执的 meetings:save；退出握手要等这些 IPC 真正落盘。 */
const inFlightSaves = new Map<string, Promise<unknown>>();
/** 侧栏搜索请求的递增序号：丢弃乱序返回的旧查询结果，避免快敲时列表回跳。 */
let searchRequestSeq = 0;

/**
 * 保存会议并在回填时保留仅存在于内存的临时（provisional）段落：
 * 临时段不落库（数据库里只应有定稿内容），但也不能因保存回填把“转写中”指示闪没。
 */
async function persistMeetingToBackend(updated: Meeting): Promise<Meeting> {
  const hasProvisional = updated.transcript.some((segment) => segment.status === "provisional");
  const persisted = hasProvisional
    ? { ...updated, transcript: updated.transcript.filter((segment) => segment.status !== "provisional") }
    : updated;
  const saved = await api.meetings.save(persisted);
  if (!hasProvisional) return saved;
  // 冲刷时未被定稿覆盖的临时段仍在途（被覆盖的已在合并时移除），拼回展示态。
  const provisional = updated.transcript.filter((segment) => segment.status === "provisional");
  return {
    ...saved,
    transcript: [...saved.transcript, ...provisional].sort((left, right) => left.startMs - right.startMs)
  };
}

export const useMeetingStore = create<MeetingState>((set, get) => ({
  // —— 初始 state：空会议列表 + 默认偏好，loading=true 让首帧先渲染全屏加载态 ——
  meetings: [],
  topics: [],
  selectedTopicId: null,
  selectedId: null,
  search: "",
  appliedSearch: "",
  searchResultIds: null,
  profiles: [],
  preferences: {
    summaryIntervalSeconds: 60,
    summaryCadenceVersion: 1,
    defaultMode: "online",
    glossary: [],
    audioEnhancement: true,
    silenceSkip: true,
    postMeetingRefine: true,
    vocabularyLearning: true,
    retentionDays: null,
    onboardingCompleted: false,
    // 与主进程 defaultPreferences / 持久化闩锁保持同一字段集。
    appleSpeechBootstrapCompleted: false,
    systemPermissionsCompleted: false,
    permissionsVersion: 0,
    permissionSetupResume: false,
    modelDownloadSourceKind: "official",
    modelDownloadCustomBase: "",
    autoDownloadUpdates: true,
    lastLaunchedVersion: ""
  },
  loading: true,
  saving: false,
  error: null,

  /** 启动初始化：并行拉取会议、主题、模型档案与偏好，默认选中第一个会议。 */
  async initialize() {
    set({ loading: true, error: null });
    try {
      const [meetings, topics, profiles, preferences] = await Promise.all([
        api.meetings.list(),
        api.topics?.list ? api.topics.list() : Promise.resolve([]),
        api.models.list(),
        api.preferences.get()
      ]);
      deletedMeetingIds.clear();
      set({
        meetings,
        topics,
        profiles,
        preferences,
        selectedId: meetings[0]?.id ?? null,
        loading: false
      });
    } catch (error) {
      set({ loading: false, error: error instanceof Error ? error.message : "初始化失败" });
    }
  },

  /** 刷新会议列表；若当前处于搜索态则同步重跑搜索，始终保留完整 meetings 供工作区与录音使用。 */
  async refreshMeetings() {
    try {
      const currentQuery = get().appliedSearch.trim();
      const [meetings, matched] = await Promise.all([
        api.meetings.list(""),
        currentQuery ? api.meetings.list(currentQuery) : Promise.resolve(null)
      ]);
      deletedMeetingIds.clear();
      set((state) => ({
        meetings,
        ...(matched !== null && state.appliedSearch.trim() === currentQuery
          ? { searchResultIds: matched.map((item) => item.id) }
          : {}),
        selectedId: state.selectedId && meetings.some((item) => item.id === state.selectedId) ? state.selectedId : meetings[0]?.id ?? null
      }));
    } catch (error) {
      set({ error: error instanceof Error ? error.message : "刷新会议失败" });
    }
  },

  /**
   * 侧栏搜索：绝不修改全局 loading（避免触发全屏加载态导致侧栏卸载、输入框失焦），
   * 也不覆盖 meetings 全量列表（录音/编辑/导入中的会议不会被搜索过滤中断）。
   */
  async setSearch(value, options) {
    const trimmed = value.trim();
    if (!trimmed) {
      searchRequestSeq += 1;
      set({ search: value, appliedSearch: "", searchResultIds: null });
      return;
    }
    set({ search: value });
    if (options?.composing) return;
    const requestId = ++searchRequestSeq;
    try {
      const matched = await api.meetings.list(trimmed);
      if (requestId !== searchRequestSeq) return;
      set((state) => {
        const existingIds = new Set(state.meetings.map((item) => item.id));
        const missing = matched.filter((item) => !existingIds.has(item.id));
        return {
          ...(missing.length ? { meetings: [...state.meetings, ...missing] } : {}),
          appliedSearch: trimmed,
          searchResultIds: matched.map((item) => item.id)
        };
      });
    } catch (error) {
      if (requestId !== searchRequestSeq) return;
      set({ error: error instanceof Error ? error.message : "搜索失败" });
    }
  },

  /** 纯内存操作：切换选中的会议。 */
  selectMeeting(id) {
    set({ selectedId: id });
  },

  selectTopic(id) {
    set({ selectedTopicId: id });
  },

  async createTopic(input) {
    const created = await api.topics.create(input);
    set((state) => ({ topics: [...state.topics, created] }));
    return created;
  },

  async updateTopic(id, input) {
    const updated = await api.topics.update(id, input);
    set((state) => ({
      topics: state.topics.map((item) => (item.id === id ? updated : item))
    }));
    return updated;
  },

  async deleteTopic(id) {
    const previousTopics = get().topics;
    const previousMeetings = get().meetings;
    const previousSelectedTopicId = get().selectedTopicId;
    set((state) => ({
      topics: state.topics.filter((item) => item.id !== id),
      selectedTopicId: state.selectedTopicId === id ? null : state.selectedTopicId,
      meetings: state.meetings.map((meeting) => (meeting.topicId === id ? { ...meeting, topicId: undefined } : meeting))
    }));
    try {
      await api.topics.delete(id);
    } catch (error) {
      set({
        topics: previousTopics,
        meetings: previousMeetings,
        selectedTopicId: previousSelectedTopicId,
        error: error instanceof Error ? error.message : "删除主题失败"
      });
      throw error;
    }
  },

  async assignMeetingTopic(meetingId, topicId) {
    const current = get().meetings.find((item) => item.id === meetingId);
    if (!current) return;
    const nextTopicId = topicId || undefined;
    if ((current.topicId || undefined) === nextTopicId) return;
    const previousTopicId = current.topicId;
    set((state) => ({
      meetings: state.meetings.map((meeting) => (meeting.id === meetingId ? { ...meeting, topicId: nextTopicId } : meeting))
    }));
    try {
      await api.meetings.setTopic(meetingId, topicId);
    } catch (error) {
      set((state) => ({
        meetings: state.meetings.map((meeting) => (meeting.id === meetingId ? { ...meeting, topicId: previousTopicId } : meeting)),
        error: error instanceof Error ? error.message : "更改主题失败"
      }));
      throw error;
    }
  },

  mergeImportedMeeting(incoming) {
    // 主进程 saveMeeting 对已软删会议会原样返回（带 deletedAt），后台任务随后
    // 仍会推送这份快照；这里双保险，绝不让它把已删会议插回列表。
    if (deletedMeetingIds.has(incoming.id) || incoming.deletedAt) return;
    set((state) => {
      const current = state.meetings.find((meeting) => meeting.id === incoming.id);
      if (!current) return { meetings: [incoming, ...state.meetings] };
      const currentSegments = new Map(current.transcript.map((segment) => [segment.id, segment]));
      const merged: Meeting = {
        ...current,
        transcript: incoming.transcript.map((segment) => {
          const existing = currentSegments.get(segment.id);
          // 后台可以更新时间戳/说话人；已经显示过的文本以本地编辑值为准。
          if (!existing) return segment;
          // 后台自然段落可能沿用第一片的稳定 id 并向后扩展。它包含当前文本时应接受
          // 追加结果；后台受控 AI 校对（rawText 仍等于本地当前文本）也应直接采纳；
          // 其余情况视为用户在本地手动改过文字，保留本地文本与校对状态。
          const backgroundExtended = segment.endMs > existing.endMs && segment.text.includes(existing.text);
          const backgroundCorrected = Boolean(segment.corrected && segment.rawText && segment.rawText === existing.text);
          return (backgroundExtended || backgroundCorrected)
            ? segment
            : { ...segment, text: existing.text, rawText: existing.rawText, corrected: existing.corrected };
        }),
        durationSeconds: incoming.durationSeconds,
        status: incoming.status,
        topicId: incoming.topicId ?? current.topicId,
        summary: resolveImportedSummaryMerge(current.summary, incoming.summary, current.title !== incoming.title),
        participants: incoming.participants,
        updatedAt: incoming.updatedAt
      };
      return {
        meetings: state.meetings.map((meeting) => meeting.id === incoming.id ? merged : meeting)
      };
    });
  },

  async applyRefinedTranscript(id, snapshot, refinedByTrack, refinedWindows) {
    if (deletedMeetingIds.has(id) || !get().meetings.some((meeting) => meeting.id === id)) return;
    await get().updateMeeting(id, (latest) => ({
      ...latest,
      transcript: mergeRefinedTranscript(latest.transcript, snapshot, refinedByTrack, refinedWindows ?? null),
      summary: { ...latest.summary, stale: true }
    }));
  },

  /** 创建会议：api 成功后把新会议插到列表头部并选中；失败抛错由调用方处理。 */
  async createMeeting(input) {
    set({ saving: true, error: null });
    try {
      const meeting = await api.meetings.create(input);
      searchRequestSeq += 1;
      set((state) => ({
        meetings: [meeting, ...state.meetings],
        selectedId: meeting.id,
        search: "",
        appliedSearch: "",
        searchResultIds: null,
        saving: false
      }));
      return meeting;
    } catch (error) {
      set({ saving: false, error: error instanceof Error ? error.message : "创建会议失败" });
      throw error;
    }
  },

  /**
   * 批量改写段落文本（查找替换 / 撤销替换）。
   * 改写逻辑作为 transform 传入，在 store 最新状态上执行：录音持续追加段落时，
   * 用渲染层快照回写会覆盖掉刚到的内容。没有任何段落被改动时直接返回 0，
   * 不动 state（否则会把纪要无端标成过期）。
   */
  patchTranscript(id, transform) {
    const current = get().meetings.find((meeting) => meeting.id === id);
    if (!current) return 0;
    // 同步完成读数与写回：中间没有 await，不会有新段落插进来。
    const replacements = new Map<string, string>();
    for (const segment of current.transcript) {
      const text = transform(segment);
      if (text !== null && text !== segment.text) replacements.set(segment.id, text);
    }
    if (!replacements.size) return 0;
    void get().updateMeeting(id, (latest) => ({
      ...latest,
      transcript: latest.transcript.map((segment) =>
        // 查找替换属于人工改写：标记 edited，会后精修不会覆盖。
        replacements.has(segment.id) ? { ...segment, text: replacements.get(segment.id)!, edited: true } : segment),
      // 逐字稿被改写后，已生成的纪要不再对应原文，需要重新生成。
      summary: { ...latest.summary, stale: true }
    }));
    return replacements.size;
  },

  /**
   * 会议更新的核心通道（乐观更新）：
   * 1. 用 updater(current) 计算新值并刷新 updatedAt，立即写回内存（编辑零延迟）；
   * 2. 任何内存变更都推进修订号（含 persist=false 的转写追加）；
   * 3. persist=true（默认）时防抖 400ms 再保存：期间连续输入合并成一次写入，
   *    请求发出时记录修订号，响应回来若已有更新则丢弃回填，慢响应不会覆盖新内容。
   */
  async updateMeeting(id, updater, persist = true) {
    const current = get().meetings.find((meeting) => meeting.id === id);
    if (!current) return;
    const updated = { ...updater(current), updatedAt: new Date().toISOString() };
    set((state) => ({
      meetings: state.meetings.map((meeting) => meeting.id === id ? updated : meeting)
    }));
    // 修订号覆盖所有变更，而不只是“发起保存”的变更：录音中持续追加的转写
    // 不能被一次更早发出的标题保存响应覆盖掉。
    meetingRevisions.set(id, (meetingRevisions.get(id) ?? 0) + 1);
    if (!persist) return;
    // 用户开始编辑就显示“正在保存”，不能等防抖窗口结束才亮。
    set({ saving: true });
    const pending = editSaveTimers.get(id);
    if (pending !== undefined) window.clearTimeout(pending);
    editSaveTimers.set(id, window.setTimeout(() => {
      editSaveTimers.delete(id);
      // 用触发时刻的最新内存态，而不是定时器创建时的快照。
      const latest = get().meetings.find((meeting) => meeting.id === id);
      if (!latest) { set({ saving: false }); return; }
      const sentRevision = meetingRevisions.get(id) ?? 0;
      const savePromise = persistMeetingToBackend(latest).then((saved) => {
        if (meetingRevisions.get(id) !== sentRevision) {
          // 请求期间又有新内容：丢弃旧回填；只有没有排队中的保存时才熄灭指示器。
          if (!editSaveTimers.has(id)) set({ saving: false });
          return;
        }
        set((state) => ({
          meetings: state.meetings.map((meeting) => meeting.id === id ? saved : meeting),
          saving: false
        }));
      }).catch((error) => {
        if (meetingRevisions.get(id) !== sentRevision) {
          if (!editSaveTimers.has(id)) set({ saving: false });
          return;
        }
        set({ saving: false, error: error instanceof Error ? error.message : "保存失败" });
      });
      inFlightSaves.set(id, savePromise);
      void savePromise.finally(() => {
        if (inFlightSaves.get(id) === savePromise) inFlightSaves.delete(id);
      });
    }, EDIT_SAVE_DEBOUNCE_MS));
  },

  /**
   * 定稿转写段落入账：经 mergeTranscriptSegments 去重合并（临时段被定稿结果取代），
   * 同时把纪要置为 stale（提示需重新总结）；落盘走 10 秒节流冲刷（见 flushMeeting），
   * 避免长会议每个 8 秒块都触发一次会议级全量保存。
   */
  async appendTranscript(id, segment) {
    await get().updateMeeting(id, (meeting) => ({
      ...meeting,
      transcript: mergeTranscriptSegments(meeting.transcript, segment),
      summary: {
        ...meeting.summary,
        stale: true,
        visualSummary: meeting.summary.visualSummary
          ? { ...meeting.summary.visualSummary, stale: true }
          : undefined
      }
    }), false);
    const existing = flushTimers.get(id);
    if (existing === undefined) {
      flushTimers.set(id, window.setTimeout(() => {
        flushTimers.delete(id);
        void get().flushMeeting(id);
      }, TRANSCRIPT_FLUSH_INTERVAL_MS));
    }
  },

  /** 临时转写段落入账：只更新内存（“转写中…”指示），不落盘、不影响纪要 stale。 */
  appendProvisionalTranscript(id, segment) {
    const current = get().meetings.find((meeting) => meeting.id === id);
    if (!current) return;
    set((state) => ({
      meetings: state.meetings.map((meeting) => meeting.id === id
        ? { ...meeting, transcript: mergeTranscriptSegments(meeting.transcript, segment) }
        : meeting)
    }));
    meetingRevisions.set(id, (meetingRevisions.get(id) ?? 0) + 1);
  },

  /** 移除临时段落：segmentId 省略时清空该会议全部临时段（停止录音时收尾用）。 */
  dropProvisionalTranscript(id, segmentId) {
    const current = get().meetings.find((meeting) => meeting.id === id);
    if (!current?.transcript.some((segment) => segment.status === "provisional")) return;
    set((state) => ({
      meetings: state.meetings.map((meeting) => meeting.id === id
        ? {
            ...meeting,
            transcript: meeting.transcript.filter((segment) => segmentId === undefined
              ? segment.status !== "provisional"
              : segment.id !== segmentId)
          }
        : meeting)
    }));
    meetingRevisions.set(id, (meetingRevisions.get(id) ?? 0) + 1);
  },

  /** 立即冲刷某会议的节流落盘：清掉在途防抖，用当前内存态（过滤临时段）持久化并回填。 */
  async flushMeeting(id) {
    const timer = flushTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      flushTimers.delete(id);
    }
    const editTimer = editSaveTimers.get(id);
    if (editTimer !== undefined) {
      window.clearTimeout(editTimer);
      editSaveTimers.delete(id);
    }
    const current = get().meetings.find((meeting) => meeting.id === id);
    if (!current) return;
    const sentRevision = meetingRevisions.get(id) ?? 0;
    set({ saving: true });
    try {
      const saved = await persistMeetingToBackend(current);
      if (meetingRevisions.get(id) !== sentRevision) {
        if (!editSaveTimers.has(id)) set({ saving: false });
        return;
      }
      set((state) => ({
        meetings: state.meetings.map((meeting) => meeting.id === id ? saved : meeting),
        saving: false
      }));
    } catch (error) {
      if (meetingRevisions.get(id) !== sentRevision) {
        if (!editSaveTimers.has(id)) set({ saving: false });
        return;
      }
      set({ saving: false, error: error instanceof Error ? error.message : "保存失败" });
    }
  },

  /** 冲刷所有待落盘内容：编辑防抖 + 录音逐字稿的 10 秒节流，退出握手会等它完成。 */
  async flushPendingSaves() {
    const ids = new Set([...editSaveTimers.keys(), ...flushTimers.keys()]);
    await Promise.all([...ids].map((id) => get().flushMeeting(id)));
    // 退出前若还有在途的编辑保存（定时器已触发、IPC 未回执），等它落地再回执。
    await Promise.all(Array.from(inFlightSaves.values()).map((promise) => promise.catch(() => {})));
  },

  /** 替换会议纪要（AI 结果已按 mergeSummaryRevision 合并锁定字段后写入）。 */
  async updateSummary(id, summary) {
    await get().updateMeeting(id, (meeting) => ({ ...meeting, summary }));
  },

  /** 软删除（移入最近删除）：先持久化删除标记，再从内存列表移除并修正选中项。 */
  async deleteMeeting(id) {
    // 清掉两类待落盘定时器：否则删除后定时器触发，会用旧快照再写一次会议。
    const editTimer = editSaveTimers.get(id);
    if (editTimer !== undefined) { window.clearTimeout(editTimer); editSaveTimers.delete(id); }
    const flushTimer = flushTimers.get(id);
    if (flushTimer !== undefined) { window.clearTimeout(flushTimer); flushTimers.delete(id); }
    deletedMeetingIds.add(id);
    try {
      await api.meetings.delete(id);
    } catch (error) {
      deletedMeetingIds.delete(id);
      throw error;
    }
    set((state) => {
      const meetings = state.meetings.filter((meeting) => meeting.id !== id);
      return {
        meetings,
        searchResultIds: state.searchResultIds ? state.searchResultIds.filter((itemId) => itemId !== id) : null,
        selectedId: state.selectedId === id ? meetings[0]?.id ?? null : state.selectedId
      };
    });
  },

  /** 设置页直接同步本地编辑后的档案列表（不做持久化，保存仍走 api.models.save）。 */
  setProfiles(profiles) {
    set({ profiles });
  },

  /** 从后端重新拉取模型档案。 */
  async loadProfiles() {
    set({ profiles: await api.models.list() });
  },

  /** 偏好更新：先乐观写入内存，再经 api 持久化；失败只置 error，不打断 UI。 */
  async updatePreferences(preferences) {
    set({ preferences });
    try {
      set({ preferences: await api.preferences.save(preferences) });
    } catch (error) {
      set({ error: error instanceof Error ? error.message : "偏好设置保存失败" });
    }
  },

  /** 清除全局错误（关闭 Toast 时调用）。 */
  clearError() {
    set({ error: null });
  }
}));
