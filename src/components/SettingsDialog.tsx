import { TranscriptionOptionsSection } from "./settings/TranscriptionOptionsSection";
import { AssistantAccessSection } from "./settings/AssistantAccessSection";
import { GlossarySettingsSection } from "./settings/GlossarySettingsSection";
/**
 * 设置：统一的分类导航与单列内容，服务管理按列表 → 添加 / 编辑分步呈现。
 * 六个标签页：通用设置、转录设置（stt）、AI 总结（llm）、存储空间（space）、隐私与权限（storage）、软件更新（macOS / Windows）。
 * AI 总结/转录页共用服务列表与聚焦配置页：本地（Ollama/本地 Whisper 零路径配置）与
 * 在线服务预设（国内外厂商 + New API 网关）一键预填端点/接口格式/推荐模型，通常只需填密钥。
 * 实际的模型调用与本地运行时解析在 electron/services/providers.mjs 与 local-models.mjs。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { prefersReducedMotion } from "../lib/motion";
import {
  ArrowClockwise,
  CaretDown,
  CaretLeft,
  CheckCircle,
  CloudArrowDown,
  DotsThree,
  DownloadSimple,
  Eye,
  EyeSlash,
  HardDrive,
  Info,
  Plus,
  ShieldCheck,
  Trash,
  X,
  Sun,
  Moon,
  Desktop
} from "@phosphor-icons/react";
import { DiarizationSetup } from "./settings/DiarizationSetup";
import { DownloadedModels } from "./settings/DownloadedModels";
import { StorageSettings, STORAGE_VIEW_TITLES, type StorageView } from "./settings/StorageSettings";
import { SettingsNavigation, SETTINGS_PAGES } from "./settings/SettingsNavigation";
import {
  SettingsServiceList,
  SettingsServiceChooser,
  SettingsEnhancementEntry,
  SettingsDraftList,
  type SettingsServiceChoice,
  type SettingsServiceItem
} from "./settings/SettingsServices";
import { api, isElectronRuntime } from "../lib/api";
import {
  hasSettingsDraftChanges,
  settingsDraftKey,
  type SettingsDraftSession,
  type SettingsProfileDraft
} from "../lib/settings-drafts";
import {
  summaryProfileDisplayName,
  validateProfileConfiguration,
  type ProfileField
} from "../lib/profile-configuration";
import { switchTranscriptionModel } from "../lib/transcription-presets";
import { useMeetingStore } from "../store/meetingStore";
import { ConfirmDialog, useConfirmDialog } from "./ConfirmDialog";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import {
  formatHardwareLine,
  formatModelBytes,
  ollamaGuidance,
  ollamaModelFit
} from "../lib/model-recommendation";
import type {
  HardwareInfo,
  LicenseStatus,
  ModelProfile,
  AppUpdateCheckResult,
  AppUpdateDownloadProgress
} from "../types";
import {
  isLocalAsrTransport,
  parakeetVariantLabel,
  visualFingerprint,
  isLocalWhisperTransport,
  defaultFirst,
  isLocalSttProfile,
  isLocalLlmProfile,
  isLocalServiceProfile,
  providerKeyForProfile,
  profileIssue,
  replacementModel,
  withReplacementModel,
  describeTransport,
  whisperModelLabel,
  localProfileName,
  emptyProfile,
  providerPresets,
  llmProviderGroups,
  describePreset,
  presetHostIndexByKind,
  normalizeLegacyProviderProfile,
  invalidateVisualVerification,
  SettingsTab,
  settingsFocusPresets,
  SettingsFocus,
  StatusTone,
  ModelSettingsView,
  profileStatusKey
} from "./settings/profile-catalog";
import { VoiceprintBookCard } from "./settings/VoiceprintBookCard";
import { LocalModelConfiguration, LocalModelManager } from "./settings/LocalModelManager";
import { LocalAsrModelManager } from "./settings/LocalAsrModelManager";
import { ReleaseNotesList } from "./settings/ReleaseNotesList";
import { LiveModelRow } from "./settings/LiveModelRow";
import { ModelToggleRow } from "./settings/ModelToggleRow";
import {
  bundledChangelog,
  collectReleasesBetween,
  findReleaseEntry,
  mergeChangelogReleases
} from "../lib/changelog";

/** 外观三选一：浅色 / 深色 / 跟随系统。 */
const APPEARANCE_OPTIONS = [
  { mode: "light", label: "浅色", Icon: Sun },
  { mode: "dark", label: "深色", Icon: Moon },
  { mode: "system", label: "跟随系统", Icon: Desktop }
] as const;

export function SettingsDialog({ open, initialTab, initialFocus, guided = false, onOpenOnboarding, onGuidedSave, onClose, licenseStatus, onLicenseStatusChange, recordingActive = false, importActive = false, updateReadyVersionHint = "", upgradedFromVersion = null }: { open: boolean; initialTab?: SettingsTab; initialFocus?: SettingsFocus; guided?: boolean; onOpenOnboarding?(): void; onGuidedSave?(profile: ModelProfile): void; onClose(): void; licenseStatus: LicenseStatus | null; onLicenseStatusChange(status: LicenseStatus): void; recordingActive?: boolean; importActive?: boolean; updateReadyVersionHint?: string; upgradedFromVersion?: string | null }) {
  const profiles = useMeetingStore((state) => state.profiles);
  const setProfiles = useMeetingStore((state) => state.setProfiles);
  const preferences = useMeetingStore((state) => state.preferences);
  const loadProfiles = useMeetingStore((state) => state.loadProfiles);
  const updatePreferences = useMeetingStore((state) => state.updatePreferences);
  /** 当前设置页。 */
  const [tab, setTab] = useState<SettingsTab>("general");
  /** 正在编辑的服务配置（列表选中项或新建草稿）。 */
  const [transcriptionInvalid, setTranscriptionInvalid] = useState(false);
  const [editing, setEditing] = useState<ModelProfile | null>(null);
  const [pendingDrafts, setPendingDrafts] = useState<Record<string, SettingsProfileDraft>>({});
  const draftSession = useRef<SettingsDraftSession>({ id: "", baseline: null });
  const beginDraftSession = (profile: ModelProfile, preserveId = false) => {
    draftSession.current = { id: preserveId && draftSession.current.id ? draftSession.current.id : crypto.randomUUID(), baseline: profile };
  };
  const [modelView, setModelView] = useState<ModelSettingsView>("overview");
  /** 密钥输入框的明文值（保存后只留 secretId 引用，不回显）。 */
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [draftPresetKey, setDraftPresetKey] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ProfileField, string>>>({});
  const [busyAction, setBusyAction] = useState<"test" | "save" | null>(null);
  const [modelQuery, setModelQuery] = useState<string | null>(null);
  const modelRequest = useRef(0);
  // Keep unfinished task forms in memory while navigating; credentials never cross task pages.
  const taskDrafts = useRef(new Map<SettingsTab, { profile: ModelProfile | null; apiKey: string; presetKey: string | null; view: ModelSettingsView; session: SettingsDraftSession }>());
  /** 测试/保存的结果反馈：带 tone 与归属键，错误不再显示成成功色。 */
  const [status, setStatus] = useState<{ text: string; tone: StatusTone; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [modelSetupBusy, setModelSetupBusy] = useState(false);
  const closeBlocked = busy || (guided && modelSetupBusy);
  /** 标题区密钥菜单。 */
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement | null>(null);
  const profileConfirm = useConfirmDialog();
  /** 配置面板“世代”：目录里切换选中服务（预设/已保存/自定义）时 +1，
   *  驱动编辑器面板重放进场过渡；字段编辑不递增，打字不会打断输入。 */
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [libraryGeneration, setLibraryGeneration] = useState<number | null>(null);
  const localModelEditor = tab === "transcription" && modelView === "edit" && editing
    && (isLocalWhisperTransport(editing.transport) || isLocalAsrTransport(editing.transport)) ? editing : null;
  const showLocalLibrary = Boolean(localModelEditor
    && (!localModelEditor.options.modelPath || libraryGeneration === editorGeneration));
  const backToModelConfig = showLocalLibrary && Boolean(localModelEditor?.options.modelPath);
  /** 模型下拉：远端列表（随服务地址/协议变化失效）、拉取状态与菜单开合。 */
  const [modelList, setModelList] = useState<string[] | null>(null);
  /** Ollama 模型名 → 磁盘体积（随 modelList 一起失效），按设备内存标注适配建议。 */
  const [modelSizes, setModelSizes] = useState<Record<string, number> | null>(null);
  const [modelListBusy, setModelListBusy] = useState(false);
  const [modelListError, setModelListError] = useState<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const previousStep = useRef({ open, tab, modelView });
  /** 已保存列表「设为默认」的行级忙碌态，防止连点。 */
  const [switchBusy, setSwitchBusy] = useState<string | null>(null);
  /** 正在换掉停用型号的档案。 */
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [updateState, setUpdateState] = useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  /** 应用内下载安装包：进度来自主进程推送，失败原因与「已打开安装程序」共用同一份状态。 */
  const [downloadState, setDownloadState] = useState<AppUpdateDownloadProgress | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  /** 授权卡片：停用的内联二次确认、忙碌态与失败文案（成功即整卡切换状态，无需文案）。 */
  const [deactivateConfirm, setDeactivateConfirm] = useState(false);
  const [deactivateBusy, setDeactivateBusy] = useState(false);
  const [licenseError, setLicenseError] = useState<string | null>(null);
  // macOS 自动更新的显式安装进行中（「立即重启并更新」按钮的忙碌态）。
  // 必须声明在 if (!mounted) return 之前的无条件区：放在其后会让关闭态
  // 与打开态的 hook 数量不一致，触发 React #310 白屏（0.1.33 的线上事故）。
  const [installingUpdate, setInstallingUpdate] = useState(false);
  /** 空间动效方向：分类纵向切换（forward/backward）与服务深入/返回（push/pop）。 */
  const tabDirectionRef = useRef<"forward" | "backward">("forward");
  const drillDirectionRef = useRef<"push" | "pop" | "idle">("idle");
  const lastDepthRef = useRef(0);
  /** 存储空间页的下钻层级（首页 / 录音 / 模型 / 最近删除）与方向。 */
  const [storageView, setStorageView] = useState<StorageView>("overview");
  const storageDirectionRef = useRef<"push" | "pop" | "idle">("idle");
  const navigateStorage = (next: StorageView) => {
    storageDirectionRef.current = next === "overview" ? "pop" : "push";
    setStorageView(next);
  };
  const currentDepth = modelView === "overview" ? 0 : showLocalLibrary ? 2 : 1;
  if (currentDepth !== lastDepthRef.current) {
    drillDirectionRef.current = currentDepth > lastDepthRef.current ? "push" : "pop";
    lastDepthRef.current = currentDepth;
  }
  const activeSpecularCardRef = useRef<HTMLElement | null>(null);
  const handleDialogPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (prefersReducedMotion()) return;
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      ".settings-service-row, .settings-choice, .settings-card, .update-card"
    ) ?? null;
    if (activeSpecularCardRef.current && activeSpecularCardRef.current !== target) {
      activeSpecularCardRef.current.removeAttribute("data-specular");
    }
    activeSpecularCardRef.current = target;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    target.style.setProperty("--mx", `${Math.round(event.clientX - rect.left)}px`);
    target.style.setProperty("--my", `${Math.round(event.clientY - rect.top)}px`);
    target.setAttribute("data-specular", "on");
  }, []);
  const handleDialogPointerLeave = useCallback(() => {
    activeSpecularCardRef.current?.removeAttribute("data-specular");
    activeSpecularCardRef.current = null;
  }, []);
  /** 外观主题切换：从点击坐标发起圆形扩散 View Transition（减弱动态效果时直接切换）。 */
  const applyAppearanceWithRipple = useCallback((mode: "light" | "dark" | "system", event: MouseEvent<HTMLButtonElement>) => {
    const nextPrefs = { ...preferences, appearance: mode };
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> };
    };
    if (!doc.startViewTransition || prefersReducedMotion() || document.visibilityState === "hidden") {
      void updatePreferences(nextPrefs);
      return;
    }
    const x = event.clientX || Math.round(window.innerWidth / 2);
    const y = event.clientY || Math.round(window.innerHeight / 2);
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );
    const root = document.documentElement;
    root.dataset.themeRipple = "active";
    try {
      const transition = doc.startViewTransition(() => {
        flushSync(() => {
          void updatePreferences(nextPrefs);
        });
      });
      transition.ready.then(() => {
        root.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${Math.ceil(endRadius)}px at ${x}px ${y}px)`
            ]
          },
          {
            duration: 520,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-new(root)"
          }
        );
      }).catch(() => {});
      transition.finished.finally(() => {
        delete root.dataset.themeRipple;
      });
    } catch {
      delete root.dataset.themeRipple;
      void updatePreferences(nextPrefs);
    }
  }, [preferences, updatePreferences]);
  /** 停用本机授权：先由主进程尽力释放服务端设备绑定，再清除本地密钥；释放失败也会完成本地停用。 */
  const handleDeactivate = async () => {
    setDeactivateBusy(true);
    setLicenseError(null);
    try {
      onLicenseStatusChange(await api.licensing.deactivate());
      setDeactivateConfirm(false);
    } catch (caught) {
      setLicenseError(caught instanceof Error ? caught.message : "停用失败，请稍后再试。");
    } finally {
      setDeactivateBusy(false);
    }
  };
  const handleOpenCheckout = async () => {
    setLicenseError(null);
    try {
      await api.licensing.openCheckout();
    } catch (caught) {
      setLicenseError(caught instanceof Error ? caught.message : "无法打开购买页，请稍后再试。");
    }
  };
  const storageDrilled = tab === "space" && storageView !== "overview";
  const escapeContext = useRef({ closeBlocked, modelMenuOpen, profileMenuOpen, confirmOpen: profileConfirm.open, backToModelConfig, modelView, storageDrilled, onClose });
  escapeContext.current = { closeBlocked, modelMenuOpen, profileMenuOpen, confirmOpen: profileConfirm.open, backToModelConfig, modelView, storageDrilled, onClose };
  const handleEscape = useCallback(() => {
    const context = escapeContext.current;
    if (context.closeBlocked || context.confirmOpen) return;
    if (context.modelMenuOpen) { setModelMenuOpen(false); return; }
    if (context.profileMenuOpen) {
      setProfileMenuOpen(false);
      profileMenuRef.current?.querySelector<HTMLButtonElement>("button[aria-label='更多操作']")?.focus();
      return;
    }
    if (context.backToModelConfig) {
      setLibraryGeneration(null);
      return;
    }
    if (context.modelView === "downloads") {
      setModelView("overview");
      return;
    }
    if (context.storageDrilled) {
      storageDirectionRef.current = "pop";
      setStorageView("overview");
      return;
    }
    context.onClose();
  }, []);
  const dialogRef = useDialogFocus<HTMLDivElement>(open, {
    initialFocus: guided ? ".guided-settings-return" : ".settings-nav button.is-active",
    onEscape: handleEscape
  });
  const { mounted, closing } = useExitPresence(open, 170);
  /** 当前反馈是否仍属于这份配置：字段/页面一变就隐藏，避免旧结果误导。 */
  const statusKey = profileStatusKey(tab, editing);
  const editorScope = [open, tab, modelView, editorGeneration].join("|");
  const latestEditorScope = useRef(editorScope);
  latestEditorScope.current = editorScope;
  const updateLocalEditor = (profile: ModelProfile) => {
    if (latestEditorScope.current === editorScope) setEditing(profile);
  };
  const finishModelSelection = (profile: ModelProfile, notice?: string) => {
    if (latestEditorScope.current !== editorScope) return;
    if (guided && onGuidedSave && !notice) {
      onGuidedSave(profile);
      onClose();
      return;
    }
    setEditing(profile);
    setLibraryGeneration(null);
    setStatus(notice ? { text: notice, tone: "info", key: profileStatusKey(tab, profile) } : null);
  };
  const visibleStatus = status && status.key === statusKey ? status : null;
  const pushStatus = (text: string, tone: StatusTone, key = statusKey) => setStatus({ text, tone, key });
  const statusClass = (tone: StatusTone) =>
    `connection-status${tone === "error" ? " is-error" : tone === "info" ? " is-info" : " is-success"}`;
  // 正式桌面端支持 macOS / Windows；开发环境额外显示，便于用 ?preview=desktop 做浏览器视觉验收。
  const showUpdateSettings = api.system.platform === "darwin"
    || api.system.platform === "win32"
    || import.meta.env.DEV;

  // 打开设置时刷新档案列表。
  useEffect(() => {
    if (open) loadProfiles();
  }, [loadProfiles, open]);

  // 本机芯片/内存：本地模型推荐（Whisper 目录与 Ollama 编辑器）共用一份检测结果。
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  useEffect(() => {
    if (!open || hardware) return;
    let active = true;
    api.system.hardware().then((info) => active && setHardware(info)).catch(() => {});
    return () => { active = false; };
  }, [open, hardware]);

  // 重新打开时清掉上一次会话的测试/保存反馈，避免陈旧状态误导。
  useEffect(() => {
    taskDrafts.current.clear();
    setPendingDrafts({});
    draftSession.current = { id: "", baseline: null };
    setApiKey("");
    if (open) {
      setStatus(null);
      setShowApiKey(false);
      setFieldErrors({});
      setDraftPresetKey(null);
      setEditing(null);
      setModelView("overview");
    }
  }, [open]);

  useEffect(() => {
    const previous = previousStep.current;
    previousStep.current = { open, tab, modelView };
    if (!open || !previous.open || previous.tab !== tab || previous.modelView === modelView) return;
    const frame = requestAnimationFrame(() => {
      const selector = modelView === "add" ? ".settings-choice" : modelView === "overview"
        ? previous.modelView === "downloads" ? ".settings-downloaded-models" : ".settings-add-service"
        : ".profile-editor select, .profile-editor input, .profile-editor button";
      (dialogRef.current?.querySelector<HTMLElement>(selector) ?? dialogRef.current?.querySelector<HTMLElement>(".settings-back"))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, tab, modelView]);

  // 深入目录时从页面顶部开始，返回时把键盘焦点交还给「管理模型」。
  const previousLibrary = useRef(showLocalLibrary);
  useEffect(() => {
    const changed = previousLibrary.current !== showLocalLibrary;
    previousLibrary.current = showLocalLibrary;
    if (!open || !changed) return;
    const frame = requestAnimationFrame(() => {
      dialogRef.current?.querySelector<HTMLElement>(".profile-editor-wrap")?.scrollTo({ top: 0 });
      const selector = showLocalLibrary ? ".settings-back" : ".local-model-config__manage";
      dialogRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, showLocalLibrary, dialogRef]);

  // 指定初始页时（如更新提示 Toast 直达「软件更新」），打开瞬间切到该页。
  useEffect(() => {
    if (open && initialTab) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => { setProfileMenuOpen(false); }, [tab]);
  // 重新打开设置总是回到存储空间首页，并重新统计（组件随 open 重新挂载）。
  useEffect(() => {
    if (!open) return;
    storageDirectionRef.current = "idle";
    setStorageView("overview");
  }, [open]);

  // 档案切换后收起「⋯」菜单。
  useEffect(() => {
    setProfileMenuOpen(false);
  }, [editing?.id]);

  // 「⋯」菜单点外部关闭（与模型下拉一致）。
  useEffect(() => {
    if (!profileMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(event.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [profileMenuOpen]);

  // 深链定位（转写失败横幅 / 引导里的「去配置」）：跳过目录浏览，直接把编辑器切到
  // 对应表单。本地已有同类档案时优先复用并标记为启用——保存即生效，不会凭空多一份副本。
  useEffect(() => {
    if (!open || !initialFocus) return;
    const presetKey = settingsFocusPresets[initialFocus];
    const preset = providerPresets[presetKey];
    const normalized = profiles.map(normalizeLegacyProviderProfile);
    const saved = normalized.filter((profile) => profile.kind === preset.kind && (
      initialFocus === "local-whisper" ? isLocalWhisperTransport(profile.transport)
        : profile.transport === preset.transport
    )).sort(defaultFirst)[0];
    const profile: ModelProfile = saved
      ? { ...saved, ...(initialFocus === "local-whisper" ? { enabled: true } : {}) }
      : { ...emptyProfile, ...preset, options: { ...emptyProfile.options, ...preset.options } };
    setTab(preset.kind === "llm" ? "llm" : "transcription");
    setModelView("edit");
    setDraftPresetKey(saved ? null : presetKey);
    beginDraftSession(profile);
    setEditing(profile);
    setApiKey("");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
    // profiles 只在打开瞬间用于挑选可复用档案；后续 loadProfiles 刷新不应覆盖用户选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFocus]);

  // 进入「软件更新」页时读取主进程缓存的更新状态（启动时已静默检查过一次）。
  // macOS 自动更新若已下载就绪（readyVersion），直接进入「待重启」状态；
  // 若后台正在下载（downloading 快照），立即水合进度——重开设置不会误显示「下载并安装」。
  useEffect(() => {
    if (!open || tab !== "updates") return;
    api.updates.getState().then((state) => {
      setUpdateState(state);
      if (state.readyVersion) {
        setDownloadState({
          status: "ready",
          version: state.readyVersion,
          receivedBytes: 0, totalBytes: 0, fraction: 1
        });
      } else if (state.downloading?.status === "downloading") {
        setDownloadState(state.downloading);
      }
    }).catch((error) => {
      setUpdateState({
        status: "error",
        currentVersion: "",
        checkedAt: new Date().toISOString(),
        message: error instanceof Error ? error.message : "无法读取更新状态。"
      });
    });
  }, [open, tab]);
  // 安装包下载进度由主进程推送；对话框打开期间持续订阅，关闭设置不打断下载本身。
  useEffect(() => api.updates.onDownloadProgress(setDownloadState), []);
  // 服务地址/协议/端点变化后旧列表作废；切预设/切档案（editorGeneration）同样重置。
  useEffect(() => {
    modelRequest.current += 1;
    setModelListBusy(false);
    setModelQuery(null);
    setModelList(null);
    setModelSizes(null);
    setModelListError(null);
    setModelMenuOpen(false);
  }, [open, apiKey, editorGeneration, editing?.baseUrl, editing?.options?.apiFlavor, editing?.options?.chatEndpoint]);

  // 模型下拉打开时点外部关闭（与系统 select 行为一致）。
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [modelMenuOpen]);

  // 服务商标识按端点/传输匹配预设（名称只作展示）：改名后下拉与服务商标签不会掉回自定义。
  const activePresetKey = editing
    ? (!editing.id && draftPresetKey !== null ? draftPresetKey : providerKeyForProfile(profiles.find((profile) => profile.id && profile.id === editing.id) ?? editing))
    : "";

  useEffect(() => {
    setStatus(null);
  }, [apiKey]);
  useEffect(() => { setFieldErrors({}); }, [statusKey, apiKey]);
  useEffect(() => { setShowApiKey(false); }, [editorGeneration]);

  /** 模型候选：预设推荐置顶，其余远端列表按字母序、随输入过滤。 */
  const modelSuggestions = useMemo(() => {
    const recommended: string[] = [];
    const preset = activePresetKey ? providerPresets[activePresetKey as keyof typeof providerPresets] : undefined;
    if (preset?.model) recommended.push(preset.model);
    const filter = (modelQuery ?? "").toLowerCase();
    const matches = (id: string) => !filter || id.toLowerCase().includes(filter);
    return {
      recommended: recommended.filter(matches).map((id) => ({ id, recommended: true })),
      fetched: (modelList ?? [])
        .filter((id) => !recommended.includes(id))
        .sort((a, b) => a.localeCompare(b))
        .filter(matches)
        .slice(0, 60)
        .map((id) => ({ id, recommended: false })),
      total: modelList?.length ?? 0
    };
  }, [activePresetKey, modelQuery, modelList]);

  /** 粘贴的 Base URL 命中已知厂商域名时建议套用预设（不自动切换，避免覆盖用户输入）。 */
  const [urlPresetSuggestion, setUrlPresetSuggestion] = useState<string | null>(null);
  const editingBaseUrl = editing?.baseUrl ?? "";
  useEffect(() => {
    const value = editingBaseUrl.trim();
    if (!value) {
      setUrlPresetSuggestion(null);
      return;
    }
    let host: string;
    try {
      host = new URL(value).host.toLowerCase();
    } catch {
      setUrlPresetSuggestion(null);
      return;
    }
    const matchedKey = editing?.kind ? presetHostIndexByKind.get(editing.kind)?.get(host) : undefined;
    setUrlPresetSuggestion(matchedKey && matchedKey !== activePresetKey ? matchedKey : null);
  }, [editingBaseUrl, activePresetKey]);

  /** 套用识别出的预设字段，但保留用户刚粘贴的 Base URL。 */
  const applyUrlPreset = (key: string) => {
    const preset = providerPresets[key as keyof typeof providerPresets];
    if (!preset || !editing) return;
    setDraftPresetKey(key);
    const profile: ModelProfile = { ...emptyProfile, ...preset, baseUrl: editing.baseUrl, options: { ...emptyProfile.options, ...(preset.options ?? {}) } };
    beginDraftSession(profile, !editing.id);
    setEditing(profile);
    setApiKey("");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
    setUrlPresetSuggestion(null);
  };

  const forgetDraft = (key: string) => setPendingDrafts((current) => {
    if (!current[key]) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
  const checkpointDraft = () => {
    if (modelView !== "edit" || !editing || isLocalServiceProfile(editing)) return;
    const key = settingsDraftKey(editing, draftSession.current.id);
    if (hasSettingsDraftChanges(editing, draftSession.current.baseline, apiKey)) {
      const draft = { ...draftSession.current, profile: editing, apiKey, presetKey: draftPresetKey };
      setPendingDrafts((current) => ({ ...current, [key]: draft }));
    } else forgetDraft(key);
  };

  if (!mounted) return null;

  const selectSettingsTab = (next: SettingsTab) => {
    if (next === tab || busy) return;
    const prevIdx = SETTINGS_PAGES.findIndex((item) => item.id === tab);
    const nextIdx = SETTINGS_PAGES.findIndex((item) => item.id === next);
    tabDirectionRef.current = nextIdx >= prevIdx ? "forward" : "backward";
    drillDirectionRef.current = "idle";
    storageDirectionRef.current = "idle";
    setStorageView("overview");
    // 转写参数校验属该表单局部状态：离开转写页时必须复位，否则非法值
    // 会让后续「AI 总结」页的保存按钮一直禁用且没有任何解释。
    setTranscriptionInvalid(false);
    checkpointDraft();
    taskDrafts.current.set(tab, { profile: editing, apiKey, presetKey: draftPresetKey, view: modelView, session: draftSession.current });
    const draft = taskDrafts.current.get(next);
    // Model downloads can finish while another category is open. Reopen the persisted local
    // service rather than an obsolete draft, while retaining unsaved online form edits.
    const savedLocal = draft?.profile && isLocalServiceProfile(draft.profile)
      ? profiles.find((profile) => draft.profile!.id ? profile.id === draft.profile!.id
        : isLocalWhisperTransport(draft.profile!.transport) ? isLocalWhisperTransport(profile.transport)
          : profile.transport === draft.profile!.transport)
      : undefined;
    draftSession.current = draft?.session ?? { id: "", baseline: null };
    setEditing(savedLocal ?? draft?.profile ?? null);
    setModelView(draft?.view ?? "overview");
    setApiKey(draft?.apiKey ?? "");
    setDraftPresetKey(draft?.presetKey ?? null);
    setStatus(null);
    setModelMenuOpen(false);
    setEditorGeneration((value) => value + 1);
    setTab(next);
  };

  /** 从预设开始编辑：套用预设字段并清空密钥/状态。 */
  const startPreset = (key: keyof typeof providerPresets) => {
    setModelView("edit");
    const preset = providerPresets[key];
    setDraftPresetKey(key);
    const profile: ModelProfile = { ...emptyProfile, ...preset, options: { ...emptyProfile.options, ...(preset.options ?? {}) } };
    beginDraftSession(profile, modelView === "edit" && !editing?.id);
    setEditing(profile);
    setApiKey("");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
  };

  /** 新建自定义服务档案（OpenAI 兼容协议，按当前页决定 stt/llm）。 */
  const startCustomProfile = () => {
    setModelView("edit");
    const isTranscription = tab === "transcription";
    setDraftPresetKey("");
    const profile: ModelProfile = { ...emptyProfile, name: isTranscription ? "自定义转录服务" : "自定义总结服务", kind: isTranscription ? "stt" : "llm", transport: isTranscription ? "openai-audio" : "openai-chat", model: "" };
    beginDraftSession(profile, modelView === "edit" && !editing?.id);
    setEditing(profile);
    setApiKey("");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
  };

  /** 保存后就地合并档案列表：用后端返回值同步目录，避免整表 loadProfiles
   *  与 setEditing 分成两帧渲染，造成保存瞬间表单与目录连跳（闪烁）。 */
  const mergeSavedProfile = (saved: ModelProfile) => {
    setProfiles(
      profiles.some((profile) => profile.id === saved.id)
        ? profiles.map((profile) => profile.id === saved.id ? saved : profile)
        : [...profiles, saved]
    );
    return saved;
  };

  /** 拉取在线服务的可用模型列表（OpenAI 兼容与 Ollama）；已有缓存时直接展开菜单。 */
  const fetchModelList = async () => {
    if (!editing || modelListBusy) return;
    setModelQuery(null);
    if (modelList) {
      setModelMenuOpen((open) => !open);
      return;
    }
    const request = ++modelRequest.current;
    setModelListBusy(true);
    setModelListError(null);
    try {
      const result = await api.models.listModels(editing, apiKey.trim() || undefined);
      if (request !== modelRequest.current) return;
      if (result.models === null) {
        setModelListError("该服务的原生协议暂不支持自动获取，可直接输入模型名。");
        return;
      }
      if (!result.models.length) {
        setModelListError("服务没有返回任何模型，可直接输入模型名。");
        return;
      }
      setModelList(result.models);
      setModelSizes(result.sizes ?? null);
      setModelMenuOpen(true);
    } catch (error) {
      if (request !== modelRequest.current) return;
      setModelListError(`未能获取列表：${error instanceof Error ? error.message : "网络错误"}。可直接输入模型名。`);
    } finally {
      if (request === modelRequest.current) setModelListBusy(false);
    }
  };

  /** 把档案设为该类默认档（同类互斥）：未显式选模的任务（快速录音/滚动纪要/说话人分离）走默认档；
   *  智谱式多可用语义下所有档案同时可用，默认档只是兜底，不影响任务时勾选其他模型。 */
  const makeDefaultProfile = async (profile: ModelProfile) => {
    if (!profile.id || switchBusy) return;
    setSwitchBusy(profile.id);
    setStatus(null);
    try {
      await api.models.setDefault(profile.kind, profile.id!);
      await loadProfiles();
      if (editing?.id === profile.id) setEditing({ ...editing, isDefault: true });
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "设置默认失败", "error");
    } finally {
      setSwitchBusy(null);
    }
  };

  /** 在线服务保存前的最小校验：缺项留在弹窗内说明原因，不创建不可用档案。 */
  const saveValidationError = (profile: ModelProfile): string | null => {
    if (isLocalWhisperTransport(profile.transport)) {
      return profile.options.modelPath ? null : "请选择或下载一个本地模型。";
    }
    if (profile.transport === "sherpa-onnx") {
      return profile.options.segmentationModelPath && profile.options.embeddingModelPath ? null : "请先补齐两个声纹模型。";
    }
    if (profile.transport === "apple-speech" || profile.transport === "local-summary") return null;
    const errors = validateProfileConfiguration(profile, apiKey,
      Boolean(activePresetKey) && !["ollama", "newApiLlm", "newApiWhisper"].includes(activePresetKey));
    setFieldErrors(errors);
    if (Object.keys(errors).length) {
      requestAnimationFrame(() => {
        const invalid = dialogRef.current?.querySelector<HTMLInputElement>("[aria-invalid='true']");
        const details = invalid?.closest("details");
        if (details) details.open = true;
        invalid?.focus();
      });
      return Object.values(errors)[0] ?? null;
    }
    return null;
  };

  /** 开着视觉纪要但当前配置没有通过验证时，保存前发一次真实请求；失败由调用方提示，不落库。 */
  const verifyVisualSummary = async (profile: ModelProfile, key: string, scope: string): Promise<ModelProfile> => {
    if (
      profile.kind !== "llm"
      || !profile.options.visualSummaryEnabled
      || profile.options.visualSummaryVerifiedFingerprint === visualFingerprint(profile)
    ) return profile;
    pushStatus("正在验证视觉纪要…", "info", scope);
    const result = await api.models.test(profile, key || undefined);
    setStatus(null);
    return {
      ...profile,
      options: {
        ...profile.options,
        visualSummaryVerifiedAt: result.visualSummaryVerifiedAt,
        visualSummaryVerifiedFingerprint: result.visualSummaryVerifiedFingerprint
      }
    };
  };

  /** 保存档案：密钥随请求送到主进程安全存储，渲染层不再持有明文。
   *  勾选了视觉纪要但未通过真实验证时，保存过程顺带完成验证——失败留在弹窗内给出原因，
   *  杜绝「已保存却静默不生效」；保存成功即关闭弹窗，收回动画就是“已保存”的反馈。 */
  const saveProfile = async () => {
    if (!editing || busy || transcriptionInvalid) return;
    // 本机档案不需要命名：名称跟着模型自动更新。
    let toSave = isLocalServiceProfile(editing) ? { ...editing, name: localProfileName(editing) } : editing;
    toSave = { ...toSave, enabled: true, name: toSave.name.trim(), baseUrl: toSave.baseUrl.trim(), model: toSave.model.trim() };
    toSave = { ...toSave, name: summaryProfileDisplayName(toSave), ...(guided ? { isDefault: true } : {}) };
    const validationError = saveValidationError(toSave);
    if (validationError) {
      setStatus(null);
      return;
    }
    const key = apiKey.trim();
    const keyAtStart = statusKey;
    setBusy(true);
    setBusyAction("save");
    setStatus(null);
    try {
      toSave = await verifyVisualSummary(toSave, key, keyAtStart);
      const saved = mergeSavedProfile(await api.models.save(toSave, key || undefined));
      setEditing(saved);
      setApiKey("");
      pushStatus("配置已安全保存。", "success", keyAtStart);
      // 保存即启用（同类首条自动成为默认档），整表刷新让目录立即反映。
      await loadProfiles();
      if (guided) onGuidedSave?.(saved);
      onClose();
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "保存失败", "error", keyAtStart);
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  /** 把停用型号换成替代型号：只由用户点击触发，因为新旧型号价格不同。 */
  const replaceModel = async (profile: ModelProfile, model: string) => {
    if (!profile.id || busy || switchBusy) return;
    setBusy(true);
    setReplacingId(profile.id);
    setStatus(null);
    try {
      const saved = mergeSavedProfile(await api.models.save(
        await verifyVisualSummary(withReplacementModel(profile, model), "", statusKey)
      ));
      // 列表页可能还留着这份档案的旧编辑副本，一起清掉。
      if (editing?.id === saved.id) setEditing(null);
      await loadProfiles();
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "更换失败", "error");
    } finally {
      setBusy(false);
      setReplacingId(null);
      requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(
        `[data-profile-id="${profile.id}"] .settings-service-row__main`
      )?.focus());
    }
  };

  /** 测试连接：主进程对所选端点发一次最小请求（见 providers.mjs 的 testModelProfile）。 */
  const testProfile = async () => {
    if (!editing || busy) return;
    if (!isLocalServiceProfile(editing)) {
      const validationError = saveValidationError(editing);
      if (validationError) { setStatus(null); return; }
    }
    const keyAtStart = statusKey;
    setBusy(true);
    setBusyAction("test");
    // 立即给出"已在测试"的反馈：远程接口的测试可能要数秒到 20 秒，
    // 只禁用按钮没有任何文字变化，用户会以为点击没生效。
    pushStatus(localModelEditor ? "正在检查模型…" : "正在测试连接…", "info", keyAtStart);
    try {
      const result = await api.models.test(editing, apiKey.trim() || undefined);
      // 测试只更新草稿；只有保存动作才能持久化配置与密钥。
      const tested = result.visualSummaryVerifiedAt && result.visualSummaryVerifiedFingerprint ? {
        ...editing,
        options: { ...editing.options, visualSummaryVerifiedAt: result.visualSummaryVerifiedAt, visualSummaryVerifiedFingerprint: result.visualSummaryVerifiedFingerprint }
      } : editing;
      setEditing(tested);
      pushStatus(result.message, "success", profileStatusKey(tab, tested));
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "连接失败", "error", keyAtStart);
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  };

  const updateTranscriptionOptions = async (options: ModelProfile["options"]) => {
    if (!editing) return;
    const previous = editing;
    const next = {...editing, options};
    setEditing(next);
    if (!isLocalWhisperTransport(editing.transport) && !isLocalAsrTransport(editing.transport) && editing.transport !== "apple-speech") return;
    const scope = editorScope;
    setBusy(true);
    try {
      const saved = mergeSavedProfile(await api.models.save(next));
      if (latestEditorScope.current === scope) {
        setEditing(saved);
        pushStatus("已生效，无需再保存。", "success", profileStatusKey(tab, saved));
      }
      await loadProfiles();
    } catch (error) {
      if (latestEditorScope.current === scope) {
        setEditing(previous);
        pushStatus(error instanceof Error ? error.message : "保存失败", "error", profileStatusKey(tab, previous));
      }
    } finally { setBusy(false); }
  };

  const changeModelName = (model: string) => {
    setEditing((current) => {
      if (!current || current.model === model) return current;
      if (current.kind === "stt") return switchTranscriptionModel(current, { transport: current.transport, model });
      return { ...current, model, options: invalidateVisualVerification(current.options) };
    });
  };

  /** 本机服务（Apple 在线识别）改动即写入：保存失败回滚开关并用红字说明。 */
  const updateAppleServerMode = async (allowServer: boolean) => {
    if (!editing) return;
    const previous = editing;
    const next = { ...editing, options: { ...editing.options, allowServer } };
    setEditing(next);
    setBusy(true);
    pushStatus("正在保存…", "info");
    try {
      const saved = mergeSavedProfile(await api.models.save(next));
      setEditing(saved);
      await loadProfiles();
      pushStatus("已生效，无需再保存。", "success", profileStatusKey(tab, saved));
    } catch (error) {
      setEditing(previous);
      pushStatus(error instanceof Error ? error.message : "保存失败", "error", profileStatusKey(tab, previous));
    } finally {
      setBusy(false);
    }
  };

  /** 本机档案的即时写入：声纹高级字段这类零散改动直接落库，不需要底栏保存。 */
  const saveLocalProfile = async (next: ModelProfile) => {
    const named = { ...next, name: localProfileName(next) };
    setBusy(true);
    pushStatus("正在保存…", "info");
    try {
      const saved = mergeSavedProfile(await api.models.save(named));
      setEditing(saved);
      await loadProfiles();
      pushStatus("已生效，无需再保存。", "success", profileStatusKey(tab, saved));
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "保存失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const deleteProfile = async (target: ModelProfile) => {
    const id = target.id;
    if (!id || busy || switchBusy) return;
    setProfileMenuOpen(false);
    const consequences = ["历史会议和已生成的内容会保留。"];
    if (target.options.modelPath || target.kind === "diarization") consequences.push("本地模型文件会保留。");
    if (target.isDefault) {
      consequences.push(profiles.some((profile) => profile.id !== id && profile.kind === target.kind)
        ? "同类服务会自动选出新的默认配置。"
        : "使用此类服务的新任务需要重新配置模型。");
    }
    if (!(await profileConfirm.confirm({
      title: `删除「${target.name}」？`,
      body: consequences.join(""),
      confirmLabel: "删除配置",
      destructive: true
    }))) return;
    setBusy(true);
    try {
      const { nextDefaultId } = await api.models.delete(id);
      const remaining = useMeetingStore.getState().profiles.filter((profile) => profile.id !== id);
      const nextDefault = remaining.find((profile) => profile.id === nextDefaultId);
      setProfiles(nextDefaultId ? remaining.map((profile) => profile.kind === target.kind
        ? { ...profile, isDefault: profile.id === nextDefaultId } : profile) : remaining);
      forgetDraft(settingsDraftKey(target, draftSession.current.id));
      draftSession.current = { id: "", baseline: null };
      setEditing(null);
      setApiKey("");
      setModelView("overview");
      pushStatus(nextDefault ? `已删除配置，默认服务已改为「${nextDefault.name}」。` : "已删除配置。", "success", profileStatusKey(tab, null));
      if (modelView === "overview") requestAnimationFrame(() => {
        (dialogRef.current?.querySelector<HTMLElement>(".settings-service-group:not(.settings-draft-group) .settings-service-row__main")
          ?? dialogRef.current?.querySelector<HTMLElement>(".settings-add-service"))?.focus();
      });
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "删除失败", "error");
    } finally {
      setBusy(false);
    }
  };

  /** 标题区「⋯」：删除已保存的密钥（档案保留，副标题会提示缺少 API Key）。 */
  const deleteProfileSecret = async () => {
    if (!editing?.secretId) return;
    setProfileMenuOpen(false);
    const target = editing;
    // 「会上用的模型」与原配置共用一把密钥：只解除这一份，另一份照常能用。
    const shared = profiles.some((profile) => profile.id !== target.id && profile.secretId === target.secretId);
    if (!(await profileConfirm.confirm({
      title: "删除已保存的密钥？",
      body: shared
        ? "配置会保留；需要重新填写 API Key 才能继续使用。另一个配置也在用这把密钥，它那一份不受影响。"
        : "配置会保留；需要重新填写 API Key 才能继续使用这个在线服务。",
      confirmLabel: "删除密钥"
    }))) return;
    setBusy(true);
    try {
      if (!shared) await api.models.deleteSecret(target.secretId!);
      const cleared = { ...target, secretId: undefined };
      setEditing(cleared);
      await api.models.save(cleared);
      await loadProfiles();
      pushStatus("密钥已删除。", "success", profileStatusKey(tab, cleared));
    } catch (error) {
      pushStatus(error instanceof Error ? error.message : "删除密钥失败", "error");
    } finally {
      setBusy(false);
    }
  };

  /** 「添加服务」选择：无模型可选的本机服务（Apple / 本机纪要）点选即落库；
   *  其余进入草稿，由模型选择或底部保存完成配置。 */
  const addService = async (key: "whisper" | "appleSpeech" | "senseVoice" | "funasr" | "parakeetTdt" | "qwen3Asr" | "openaiWhisper" | "sherpa" | "localSummary" | "ollama" | "openai") => {
    if (busy) return;
    setModelView("edit");
    setDraftPresetKey(key);
    const preset = providerPresets[key];
    // 本机服务天然只有一份：已有配置时直接打开，不产生同名副本。
    // 在线服务相反——「添加在线服务」就是要新建一份，不复用已有档案。
    const singleton = key === "whisper" || key === "appleSpeech" || key === "senseVoice" || key === "funasr" || key === "parakeetTdt" || key === "qwen3Asr" || key === "sherpa" || key === "localSummary" || key === "ollama";
    const reusable = singleton
      ? profiles
        .filter((profile) => profile.kind === preset.kind && (
          key === "whisper" ? isLocalWhisperTransport(profile.transport)
            : key === "sherpa" ? profile.transport === "sherpa-onnx"
            : profile.transport === preset.transport
        ))
        .sort(defaultFirst)[0]
      : undefined;
    if (reusable) {
      const pending = pendingDrafts[settingsDraftKey(reusable, "")];
      if (pending) { resumeDraft(pending); return; }
      const profile = normalizeLegacyProviderProfile(reusable);
      beginDraftSession(profile);
      setEditing(profile);
      setApiKey("");
      setStatus(null);
      setEditorGeneration((value) => value + 1);
      return;
    }
    if (key === "appleSpeech" || key === "localSummary") {
      const draft: ModelProfile = {
        ...emptyProfile,
        ...preset,
        options: { ...emptyProfile.options, ...(preset.options ?? {}) }
      };
      setEditing(draft);
      setApiKey("");
      setStatus(null);
      setEditorGeneration((value) => value + 1);
      setBusy(true);
      try {
        const saved = mergeSavedProfile(await api.models.save({ ...draft, name: localProfileName(draft) }));
        setEditing(saved);
        if (key === "localSummary") setModelView("overview");
        await loadProfiles();
      } catch (error) {
        pushStatus(error instanceof Error ? error.message : "添加失败", "error", profileStatusKey(tab, draft));
      } finally {
        setBusy(false);
      }
      return;
    }
    startPreset(key as Parameters<typeof startPreset>[0]);
  };

  /** 手动检查更新：主进程拉取并校验官网 JSON 清单（updates.mjs）。 */
  const checkUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const state = await api.updates.check();
      setUpdateState(state);
      if (state.readyVersion) {
        setDownloadState({
          status: "ready",
          version: state.readyVersion,
          receivedBytes: 0, totalBytes: 0, fraction: 1
        });
      } else if (state.downloading?.status === "downloading") {
        setDownloadState(state.downloading);
      }
    } catch (error) {
      setUpdateState({
        status: "error",
        currentVersion: updateState?.currentVersion || "",
        checkedAt: new Date().toISOString(),
        message: error instanceof Error ? error.message : "检查更新失败。"
      });
    } finally {
      setCheckingUpdate(false);
    }
  };

  /** 应用内下载更新：主进程负责下载、SHA-256 校验并打开安装程序。 */
  const downloadUpdate = async () => {
    setDownloadBusy(true);
    // 后台下载可能已在途（加入既有会话）：保留真实进度，不回跳 0%。
    setDownloadState((current) => current?.status === "downloading" ? current : {
      status: "downloading",
      version: updateState?.update?.version || "",
      receivedBytes: 0, totalBytes: 0, fraction: 0
    });
    try {
      await api.updates.download();
    } catch (error) {
      setDownloadState((current) => ({
        status: current?.status === "cancelled" ? "cancelled" : "error",
        version: current?.version || updateState?.update?.version || "",
        receivedBytes: current?.receivedBytes || 0,
        totalBytes: current?.totalBytes || 0,
        fraction: current?.fraction || 0,
        message: error instanceof Error ? error.message : "下载安装包失败。"
      }));
    } finally {
      setDownloadBusy(false);
    }
  };
  const cancelUpdateDownload = async () => {
    try {
      const result = await api.updates.cancelDownload();
      // 主进程会立即推送 cancelled；这里同步兜底一次，保证按钮点下后界面立刻离开下载态。
      if (result?.cancelled) {
        setDownloadState((current) => current && {
          ...current,
          status: "cancelled",
          message: "已取消下载。"
        });
      }
    } catch {
      // 取消失败不影响主进程的下载状态；错误会在下载通道里回到这里。
    }
  };

  /** macOS 自动更新就绪后的显式安装：原地替换并重启（录音期间由 UI 禁用）。 */
  const restartToUpdate = async () => {
    setInstallingUpdate(true);
    try {
      await api.updates.restartToUpdate();
    } catch (error) {
      setDownloadState((current) => ({
        status: "error",
        version: current?.version || updateState?.update?.version || "",
        receivedBytes: 0, totalBytes: 0, fraction: 0,
        message: error instanceof Error ? error.message : "启动更新失败。"
      }));
      setInstallingUpdate(false);
    }
  };

  /** 打开官网下载页：应用内下载不可用时的稳定兜底。 */
  const openUpdateDownload = async () => {
    try {
      await api.updates.openDownload();
    } catch (error) {
      setUpdateState((current) => ({
        status: "error",
        currentVersion: current?.currentVersion || "",
        checkedAt: new Date().toISOString(),
        message: error instanceof Error ? error.message : "无法打开官网下载地址。"
      }));
    }
  };

  const downloadPercent = Math.round((downloadState?.fraction || 0) * 100);
  const downloadSize = downloadState?.totalBytes
    ? `${(downloadState.receivedBytes / 1024 / 1024).toFixed(0)} / ${(downloadState.totalBytes / 1024 / 1024).toFixed(0)} MB`
    : "";
  /** 下载进度的可读文案：区分下载、校验、打开、就绪与完成。 */
  const downloadLabel = !downloadState
    ? ""
    : downloadState.status === "downloading"
      ? `正在后台下载更新 ${downloadPercent}%${downloadSize ? `（${downloadSize}）` : ""}${downloadState.message ? ` · ${downloadState.message}` : ""}`
      : downloadState.status === "verifying"
        ? "正在校验更新…"
        : downloadState.status === "ready"
          ? `新版本已下载并通过校验${recordingActive ? "；录音结束后可重启安装" : ""}。`
          : downloadState.status === "installing"
            ? "正在更新 MinuteFlow…"
            : downloadState.status === "opening"
              ? "正在打开安装程序…"
              : downloadState.status === "done"
                ? api.system.platform === "win32"
                  ? "安装包已打开：按安装程序提示完成升级，应用会自动重启。"
                  : "安装包已打开：把 MinuteFlow 拖入“应用程序”即可完成升级。"
                : downloadState.message || (downloadState.status === "cancelled" ? "已取消下载。" : "下载更新失败。");

  /** 安装方式：macOS 与 Windows 均支持后台自动下载并在退出时原地静默升级。 */
  const updateInstallHint = api.system.platform === "win32" || api.system.platform === "darwin"
    ? "新版本会在后台自动下载并校验完整性，退出应用时静默安装，也可随时点击立即重启完成升级。"
    : "只接受 HTTPS 官网清单与官方发布地址。";
  /** 后台自动更新已就绪的版本（下载校验完成，等待重启或退出时自动安装）。 */
  const updateReadyVersion = downloadState?.status === "ready"
    ? downloadState.version
    : updateState?.readyVersion || updateReadyVersionHint || "";

  /** 合并远端更新清单与内置离线更新日志，供升级前跨版本汇总、升级后回看与历史列表复用。 */
  const mergedChangelog = mergeChangelogReleases(updateState?.update?.changelog ?? [], bundledChangelog);
  const targetUpdateVersion = updateReadyVersion || (updateState?.status === "available" ? updateState.update?.version || "" : "");
  /** 升级前：汇总 (当前版本, 目标版本] 之间的全部变更；跨多版本升级也不漏项。 */
  const pendingReleaseNotes = (() => {
    if (!targetUpdateVersion) return [];
    const range = collectReleasesBetween(mergedChangelog, updateState?.currentVersion, targetUpdateVersion);
    if (range.length) return range;
    const exact = findReleaseEntry(mergedChangelog, targetUpdateVersion);
    return exact ? [exact] : [];
  })();
  /** 静默升级后首次启动：汇总 (上次运行版本, 当前版本] 之间的全部新功能与修复。 */
  const recentlyUpgradedNotes = !targetUpdateVersion && upgradedFromVersion && updateState?.currentVersion
    ? collectReleasesBetween(mergedChangelog, upgradedFromVersion, updateState.currentVersion)
    : [];
  /** 顶部卡片已展示的版本集合，下方历史日志排除重复，避免同一版本上下出现两次。 */
  const featuredVersions = new Set([...pendingReleaseNotes, ...recentlyUpgradedNotes].map((item) => item.version));
  const currentVersionRelease = (() => {
    const entry = findReleaseEntry(mergedChangelog, updateState?.currentVersion || "") ?? bundledChangelog[0] ?? null;
    return entry && !featuredVersions.has(entry.version) ? entry : null;
  })();
  const archivedReleases = mergedChangelog.filter(
    (item) => !featuredVersions.has(item.version) && item.version !== currentVersionRelease?.version
  );

  // 已保存档案按「本机 / 在线 / 说话人分离」分组展示：
  // 智谱式多可用——全部档案同时可用，组内默认档排在最前，任务开启时再按需勾选其他模型。
  const savedTranscriptionProfiles = [...profiles.filter((profile) => profile.kind === "stt")].sort(defaultFirst);
  const localSttProfiles = savedTranscriptionProfiles.filter(isLocalSttProfile);
  const onlineSttProfiles = savedTranscriptionProfiles.filter((profile) => !isLocalSttProfile(profile));
  const savedDiarizationProfiles = [...profiles.filter((profile) => profile.kind === "diarization")].sort(defaultFirst);
  const savedLlmProfiles = [...profiles.filter((profile) => profile.kind === "llm")].sort(defaultFirst);
  const localLlmProfiles = savedLlmProfiles.filter(isLocalLlmProfile);
  const onlineLlmProfiles = savedLlmProfiles.filter((profile) => !isLocalLlmProfile(profile));

  const modelTab = tab === "llm" || tab === "transcription";
  const page = SETTINGS_PAGES.find((page) => page.id === tab)!;
  const transportInfo = editing ? describeTransport(editing) : null;
  const serviceItems = (items: ModelProfile[]): SettingsServiceItem[] => items.map((profile) => ({
    profile,
    draft: Boolean(pendingDrafts[settingsDraftKey(profile, "")]),
    subtitle: profileIssue(profile) ?? (isLocalWhisperTransport(profile.transport) ? `${whisperModelLabel(profile.model)} · 离线识别` : profile.transport === "apple-speech" ? "macOS 内置" : profile.transport === "sense-voice" ? "中英日韩粤 · 离线识别" : profile.transport === "paraformer" ? "Paraformer · 中英离线识别" : profile.transport === "parakeet-tdt" ? `${parakeetVariantLabel(profile.model)} · 离线识别` : profile.transport === "qwen3-asr" ? "实验性 · 需 GPU" : profile.transport === "local-summary" ? "已停用" : profile.model),
    issue: Boolean(profileIssue(profile)),
    replacement: replacementModel(profile)
  }));
  const serviceGroups = tab === "llm" ? [
    { title: "在本机运行", items: serviceItems(localLlmProfiles) },
    { title: "在线服务", items: serviceItems(onlineLlmProfiles) }
  ] : [
    { title: "在本机运行", items: serviceItems(localSttProfiles) },
    { title: "在线服务", items: serviceItems(onlineSttProfiles) },
    { title: "说话人分离", items: serviceItems(savedDiarizationProfiles) }
  ];
  const serviceChoices: SettingsServiceChoice[] = tab === "llm" ? [
    { key: "ollama", name: "Ollama", description: "使用已安装的本机模型服务", local: true },
    { key: "openai", name: "在线模型", description: "连接服务商或兼容接口 · 需要 API Key", local: false }
  ] : [
    { key: "whisper", name: "本地 Whisper", description: "离线识别 · 需下载模型", local: true },
    { key: "senseVoice", name: "SenseVoice", description: "中英日韩粤 · 需下载模型", local: true },
    { key: "funasr", name: "FunASR", description: "Paraformer · 中英混合离线转录", local: true },
    { key: "parakeetTdt", name: "Parakeet", description: "英文/欧洲语言 · 需下载模型", local: true },
    { key: "qwen3Asr", name: "Qwen3-ASR", description: "实验性 · 需 GPU · 需下载模型", local: true },
    ...(api.system.platform === "darwin" ? [{ key: "appleSpeech", name: "Apple 语音识别", description: "macOS 内置 · 无需下载模型", local: true }] : []),
    { key: "openaiWhisper", name: "在线模型", description: "上传音频进行转录 · 按服务商计费", local: false }
  ];
  const resumeDraft = (draft: SettingsProfileDraft) => {
    draftSession.current = { id: draft.id, baseline: draft.baseline };
    setEditing(draft.profile);
    setApiKey(draft.apiKey);
    setDraftPresetKey(draft.presetKey);
    setModelView("edit");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
  };
  const editService = (profile: ModelProfile) => {
    const draft = pendingDrafts[settingsDraftKey(profile, "")];
    if (draft) { resumeDraft(draft); return; }
    const normalized = normalizeLegacyProviderProfile(profile);
    beginDraftSession(normalized);
    setDraftPresetKey(null);
    setEditing(normalized);
    setModelView("edit");
    setApiKey("");
    setStatus(null);
    setEditorGeneration((value) => value + 1);
  };
  const discardDraft = (draft: SettingsProfileDraft) => {
    forgetDraft(settingsDraftKey(draft.profile, draft.id));
    requestAnimationFrame(() => (dialogRef.current?.querySelector<HTMLElement>(".settings-draft-group .settings-service-row__main") ?? dialogRef.current?.querySelector<HTMLElement>(".settings-add-service"))?.focus());
    if (editing && settingsDraftKey(editing, draftSession.current.id) === settingsDraftKey(draft.profile, draft.id)) {
      setEditing(draft.profile.id ? draft.baseline : null);
      setApiKey("");
      setStatus(null);
    }
  };
  const restoreProfile = () => {
    if (!editing || !draftSession.current.baseline) return;
    forgetDraft(settingsDraftKey(editing, draftSession.current.id));
    setEditing(draftSession.current.baseline);
    setApiKey("");
    setStatus(null);
    setModelMenuOpen(false);
    requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(".profile-editor input, .profile-editor select")?.focus());
  };
  const newDrafts = Object.values(pendingDrafts).filter((draft) => !draft.profile.id && (tab === "llm" ? draft.profile.kind === "llm" : draft.profile.kind === "stt" || draft.profile.kind === "diarization"));
  const profileDirty = hasSettingsDraftChanges(editing, draftSession.current.baseline, apiKey);
  const returnToServices = () => {
    if (busy) return;
    setTranscriptionInvalid(false);
    checkpointDraft();
    setModelView("overview");
    setModelMenuOpen(false);
    setProfileMenuOpen(false);
    setStatus(null);
  };
  const title = modelView === "downloads" && modelTab ? "已下载模型"
    : showLocalLibrary ? (backToModelConfig ? "管理模型" : "选择本地模型")
    : modelTab && modelView === "add" ? `添加${tab === "llm" ? "总结" : "转录"}服务`
    : modelTab && modelView === "edit" && editing ? summaryProfileDisplayName(editing)
    : tab === "space" && storageView !== "overview" ? STORAGE_VIEW_TITLES[storageView] : page.title;
  const description = (modelView === "downloads" && modelTab) || (tab === "space" && storageView !== "overview") ? undefined
    : showLocalLibrary ? localModelEditor?.name
    : modelTab && modelView === "edit" && editing
    ? `${transportInfo?.text ?? ""}${isLocalServiceProfile(editing) ? " · 更改后自动保存" : ""}`
    : modelTab && modelView === "add" ? "选择服务的运行方式。" : page.description;

  return (
    <div inert={!open} className={`modal-backdrop settings-backdrop ${closing ? "is-closing" : ""}`} onMouseDown={(event) => event.target === event.currentTarget && !guided && !closeBlocked && onClose()}>
      <div
        ref={dialogRef}
        className={`dialog settings-dialog${guided ? " settings-dialog--guided" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        onPointerMove={handleDialogPointerMove}
        onPointerLeave={handleDialogPointerLeave}
      >
        <div className="settings-layout">
          {!guided && <SettingsNavigation value={tab} onChange={selectSettingsTab} disabled={busy} showUpdates={showUpdateSettings} updateReady={Boolean(updateReadyVersion)} />}
          <main className="settings-main">
            <header className="settings-header">
              <div
                key={`${tab}:${modelView}:${showLocalLibrary ? "lib" : "cfg"}:${tab === "space" ? storageView : ""}`}
                className="settings-header__title"
                data-dir={tab === "space" && storageDirectionRef.current !== "idle" ? storageDirectionRef.current : drillDirectionRef.current !== "idle" ? drillDirectionRef.current : tabDirectionRef.current}
              >
                {guided && <button type="button" className="settings-back guided-settings-return" disabled={closeBlocked} onClick={onClose}><CaretLeft size={14} />返回初始化引导</button>}
                {tab === "space" && storageView !== "overview" && <button className="settings-back" onClick={() => navigateStorage("overview")}><CaretLeft size={14} />{page.title}</button>}
                {modelTab && modelView !== "overview" && (!guided || backToModelConfig) && <button className="settings-back" disabled={closeBlocked} onClick={backToModelConfig ? () => setLibraryGeneration(null) : returnToServices}><CaretLeft size={14} />{backToModelConfig ? "模型配置" : page.title}</button>}
                <h1 id="settings-dialog-title">{title}</h1>{description && <p>{description}</p>}
              </div>
              <div className="settings-header__actions">
                {!guided && modelTab && modelView === "edit" && editing?.id && !backToModelConfig && (
                  <button type="button" className="button button--small settings-remove-action settings-delete-profile" disabled={busy || !!switchBusy} onClick={() => void deleteProfile(editing)}><Trash size={15} />删除配置</button>
                )}
                {!guided && modelTab && modelView === "edit" && editing?.id && editing.secretId && !backToModelConfig && <div className="profile-menu" ref={profileMenuRef}>
                  <button type="button" className="icon-button" aria-label="更多操作" aria-expanded={profileMenuOpen} disabled={busy} onClick={() => setProfileMenuOpen((value) => !value)}><DotsThree size={20} /></button>
                  {profileMenuOpen && <div className="profile-menu__panel" role="menu">
                    <button type="button" role="menuitem" className="is-danger" onClick={() => void deleteProfileSecret()}>删除密钥</button>
                  </div>}
                </div>}
                {!guided && <button className="icon-button settings-close-btn" onClick={onClose} aria-label="关闭设置" disabled={busy}><X size={19} /></button>}
              </div>
            </header>
          <div key={tab} data-tab-dir={tabDirectionRef.current} className={`settings-content ${(tab === "llm" || tab === "transcription") ? "settings-content--models" : `settings-content--${tab}`}`}>
            {(tab === "llm" || tab === "transcription") && (
              <fieldset className="model-settings" disabled={busy}>
                {modelView === "overview" ? (
                  <div className="settings-services-page" data-drill-dir={drillDirectionRef.current}>
                    <div className="settings-section-heading">
                      <h2>{tab === "llm" ? "总结服务" : "转录服务"}</h2>
                      <div className="settings-section-heading__actions">
                        {tab === "transcription" && <button type="button" className="button button--small settings-downloaded-models" onClick={() => { setStatus(null); setModelView("downloads"); }}><HardDrive size={15} />已下载模型</button>}
                        <button type="button" className="button button--small settings-add-service" onClick={() => setModelView("add")}><Plus size={15} />添加服务</button>
                      </div>
                    </div>
                    {visibleStatus && <div className={statusClass(visibleStatus.tone)} role={visibleStatus.tone === "error" ? "alert" : "status"}>{visibleStatus.text}</div>}
                    {!!newDrafts.length && <SettingsDraftList drafts={newDrafts} onResume={resumeDraft} onDiscard={discardDraft} />}
                    <SettingsServiceList groups={serviceGroups} onEdit={editService} onDefault={(profile) => void makeDefaultProfile(profile)} onDelete={(profile) => void deleteProfile(profile)} onReplaceModel={(profile, model) => void replaceModel(profile, model)} switchingId={switchBusy} replacingId={replacingId} disabled={busy} />
                    {!newDrafts.length && !serviceGroups.some((group) => group.items.length) && <p className="settings-empty">尚未添加{tab === "llm" ? "总结" : "转录"}服务</p>}
                    {tab === "transcription" && !savedDiarizationProfiles.length && <SettingsEnhancementEntry disabled={busy} onClick={() => void addService("sherpa")} />}
                  </div>
                ) : modelView === "downloads" ? (
                  <div className="settings-drill-pane" data-drill-dir={drillDirectionRef.current}>
                    <DownloadedModels confirm={profileConfirm.confirm} />
                  </div>
                ) : modelView === "add" ? (
                  <div className="settings-services-page" data-drill-dir={drillDirectionRef.current}><SettingsServiceChooser choices={serviceChoices} disabled={busy} onChoose={(key) => void addService(key as Parameters<typeof addService>[0])} /></div>
                ) : editing ? (
                  <div key={`${editorGeneration}:${showLocalLibrary ? "library" : "editor"}`} data-drill-dir={drillDirectionRef.current} className={`profile-editor-wrap${isLocalServiceProfile(editing) ? "" : " profile-editor-wrap--remote"}`}>
                  <div className="profile-editor">

                    {!isLocalServiceProfile(editing) && (
                    <div className="form-grid">
                      {!editing.id && (
                      <label className="field form-grid__full"><span>服务商</span>
                        <select aria-label="服务商" value={activePresetKey} onChange={(event) => {
                          if (!event.target.value) {
                            startCustomProfile();
                            return;
                          }
                          startPreset(event.target.value);
                        }}>
                          <option value="">自定义配置</option>
                          {tab === "llm" ? (<>
                            {llmProviderGroups.map((group) => <optgroup label={group.label} key={group.label}>{group.providers.map((provider) => <option value={provider.key} key={provider.key}>{provider.name}</option>)}</optgroup>)}
                            <option value="ollama">Ollama（本机服务）</option>
                          </>) : (<>
                            <option value="openaiWhisper">OpenAI Whisper</option>
                            <option value="newApiWhisper">New API</option>
                          </>)}
                        </select>
                        {(() => {
                          const describe = describePreset(activePresetKey);
                          if (!describe) return <small className="preset-describe">自由填写端点与密钥的 OpenAI 兼容服务</small>;
                          return <small className="preset-describe">{describe.text}{describe.protocol ? ` · ${describe.protocol}` : ""}</small>;
                        })()}
                      </label>
                      )}
                          {editing.transport !== "ollama" && (
                            <div className="field form-grid__full">
                              <label htmlFor="profile-api-key">API Key</label>
                              <div className="secret-input">
                                <input id="profile-api-key" type={showApiKey ? "text" : "password"} autoComplete="off" spellCheck={false} value={apiKey} aria-invalid={Boolean(fieldErrors.apiKey)} aria-describedby={fieldErrors.apiKey ? "profile-api-key-error" : undefined} onChange={(event) => { setApiKey(event.target.value); setEditing({ ...editing, options: invalidateVisualVerification(editing.options) }); }} placeholder={editing.secretId ? "已安全保存；留空保持不变" : "粘贴服务商提供的密钥"} />
                                <button type="button" className="icon-button" aria-label={showApiKey ? "隐藏密钥" : "显示密钥"} aria-pressed={showApiKey} onClick={() => setShowApiKey((value) => !value)}>{showApiKey ? <EyeSlash size={16} /> : <Eye size={16} />}</button>
                              </div>
                              {fieldErrors.apiKey && <small id="profile-api-key-error" className="field-error">{fieldErrors.apiKey}</small>}
                            </div>
                          )}
                          {!isLocalWhisperTransport(editing.transport) && editing.transport !== "local-summary" && editing.transport !== "sherpa-onnx" && editing.transport !== "apple-speech" && (
                            <div className="field field--model-picker form-grid__full" ref={modelMenuRef}>
                              <label htmlFor="profile-model">模型</label>
                              <div className={`model-picker ${modelMenuOpen ? "is-open" : ""}${editing.options.apiFlavor === "anthropic" || editing.options.apiFlavor === "gemini" ? " model-picker--native" : ""}`}>
                                <input
                                  id="profile-model" role="combobox" aria-expanded={modelMenuOpen} aria-controls="profile-model-options" aria-autocomplete="list" autoComplete="off" spellCheck={false} aria-invalid={Boolean(fieldErrors.model)} aria-describedby={fieldErrors.model ? "profile-model-error" : undefined}
                                  value={editing.model}
                                  onChange={(event) => { setModelQuery(event.target.value); setModelMenuOpen(true); changeModelName(event.target.value); }}
                                  onFocus={() => { setModelQuery(null); setModelMenuOpen(true); }}
                                  onKeyDown={(event) => {
                                    if (event.key === "Escape" && modelMenuOpen) { event.preventDefault(); event.stopPropagation(); setModelMenuOpen(false); }
                                    if (event.key === "ArrowDown") { event.preventDefault(); setModelMenuOpen(true); requestAnimationFrame(() => modelMenuRef.current?.querySelector<HTMLButtonElement>("[role='option']")?.focus()); }
                                  }}
                                  placeholder={tab === "llm" ? "点击右侧获取列表，或直接输入" : "例如 whisper-1"}
                                />
                                {editing.options.apiFlavor !== "anthropic" && editing.options.apiFlavor !== "gemini" && (
                                  <button type="button" className="model-picker__trigger" onClick={() => void fetchModelList()} disabled={modelListBusy} aria-label={modelList ? "展开或收起模型列表" : "获取可用模型列表"} title={modelList ? "展开/收起模型列表" : "从服务获取可用模型列表"}>
                                    {modelListBusy ? <span className="model-picker__spinner" aria-hidden="true" /> : <CaretDown size={14} />}
                                    <span>{modelListBusy ? "正在获取" : modelList ? "模型列表" : "获取模型列表"}</span>
                                  </button>
                                )}
                                {modelMenuOpen && (
                                  <div id="profile-model-options" className="model-picker__menu" role="listbox" aria-label="可用模型" onKeyDown={(event) => {
                                    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='option']"));
                                    const current = options.indexOf(document.activeElement as HTMLButtonElement);
                                    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); options[(current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length]?.focus(); }
                                    if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); document.getElementById("profile-model")?.focus(); setModelMenuOpen(false); }
                                  }}>
                                    {modelSuggestions.recommended.map((item) => (
                                      <button key={`rec-${item.id}`} type="button" role="option" aria-selected={item.id === editing.model} className={`model-picker__option is-recommended ${item.id === editing.model ? "is-current" : ""}`} onClick={() => { changeModelName(item.id); setModelMenuOpen(false); }}>
                                        <span>{item.id}</span><small>推荐</small>
                                      </button>
                                    ))}
                                    {!!modelSuggestions.recommended.length && !!modelSuggestions.fetched.length && <div className="model-picker__divider" />}
                                    {modelSuggestions.fetched.map((item) => {
                                      const size = editing.transport === "ollama" ? modelSizes?.[item.id] : undefined;
                                      const fit = size ? ollamaModelFit(size, hardware?.memoryBytes ?? 0) : "unknown";
                                      return (
                                        <button key={item.id} type="button" role="option" aria-selected={item.id === editing.model} className={`model-picker__option ${item.id === editing.model ? "is-current" : ""}`} onClick={() => { changeModelName(item.id); setModelMenuOpen(false); }}>
                                          <span>{item.id}</span>
                                          {size ? (
                                            <small className={fit === "heavy" ? "is-heavy" : fit === "best" ? "is-fit" : undefined}>
                                              {formatModelBytes(size)}{fit === "best" ? " · 适合本机" : fit === "heavy" ? " · 可能超出内存" : ""}
                                            </small>
                                          ) : null}
                                        </button>
                                      );
                                    })}
                                    {!modelSuggestions.recommended.length && !modelSuggestions.fetched.length && (
                                      <div className="model-picker__empty">{modelList ? "没有匹配的模型，将按输入内容保存。" : "点击右侧按钮获取可用模型列表。"}</div>
                                    )}
                                    {modelList && !!modelSuggestions.total && (
                                      <div className="model-picker__meta">服务返回 {modelSuggestions.total} 个模型{modelSuggestions.fetched.length < modelSuggestions.total ? `，显示前 ${modelSuggestions.fetched.length} 个匹配项` : ""}{editing.transport === "ollama" && modelSizes && hardware ? `；已按${formatHardwareLine(hardware)}标注适配` : ""}</div>
                                    )}
                                  </div>
                                )}
                              </div>
                              {fieldErrors.model && <small id="profile-model-error" className="field-error">{fieldErrors.model}</small>}
                              {modelListError && <small className="model-picker__hint">{modelListError}</small>}
                            </div>
                          )}
                    </div>
                    )}
                    {editing.transport === "local-summary" ? (
                      <>
                        <div className="settings-info-note"><Info size={18} /><p>规则摘要已停用。请添加 Ollama 或在线总结模型。</p></div>
                      </>
                    ) : localModelEditor ? (
                      showLocalLibrary
                        ? isLocalAsrTransport(editing.transport)
                          ? <LocalAsrModelManager profile={editing} onChange={finishModelSelection} />
                          : <LocalModelManager profile={editing} onChange={finishModelSelection} useAsDefault={guided} onBusyChange={guided ? setModelSetupBusy : undefined} />
                        : <LocalModelConfiguration
                            profile={editing}
                            hardware={hardware}
                            disabled={busy}
                            testing={busyAction === "test"}
                            onTest={() => void testProfile()}
                            onManage={() => { setProfileMenuOpen(false); setLibraryGeneration(editorGeneration); }}
                            onUse={guided ? saveProfile : undefined}
                            onComputeModeChange={(computeMode) => void updateTranscriptionOptions({ ...editing.options, computeMode })}
                          />
                    ) : editing.transport === "apple-speech" ? (
                      <>
                        <details className="advanced-provider-options">
                          <summary>权限与故障排除</summary>
                          <div className="readonly-control">首次测试或使用时，系统会请求「语音识别」权限；若识别反复超时，请到 系统设置 → 键盘 → 听写 下载对应语言的离线资源。</div>
                        </details>
                        <section className="visual-capability-setting">
                          <label>
                            <input
                              type="checkbox"
                              checked={editing.options.allowServer === true}
                              disabled={busy}
                              onChange={(event) => void updateAppleServerMode(event.target.checked)}
                            />
                            <span><strong>使用 Apple 在线识别</strong><small>连续讲话识别更完整；开启后音频会发送至 Apple。</small></span>
                          </label>
                        </section>
                        <div className="local-test-row">
                          <button type="button" className="text-button" disabled={busy} onClick={() => void testProfile()}>测试识别</button>
                          <small>用一段真实语音验证是否可用（首次会请求系统权限）</small>
                        </div>
                        {guided && <div className="guided-settings-actions">
                          <button className="button button--primary" disabled={busy} onClick={saveProfile}>{busyAction === "save" ? "正在保存…" : "使用 Apple 语音识别"}</button>
                        </div>}
                      </>
                    ) : editing.transport === "sherpa-onnx" ? (
                      <>
                        <DiarizationSetup key={editorGeneration} profile={editing} onChange={updateLocalEditor} onCommit={(next) => void saveLocalProfile(next)} onBusyChange={guided ? setModelSetupBusy : undefined} />
                        <VoiceprintBookCard />
                      </>
                    ) : (
                      <>
                        {editing.transport === "ollama" && (
                          <div className="field field--device-info"><span>本机配置</span><div className="readonly-control">
                            {hardware
                              ? <>{formatHardwareLine(hardware)}。{ollamaGuidance(hardware.memoryBytes)}</>
                              : "正在读取设备信息…"}
                          </div></div>
                        )}
                        {(!activePresetKey || ["newApiLlm", "newApiWhisper", "azure", "ollama"].includes(activePresetKey)) && (
                          <label className="field"><span>服务地址 · Base URL</span><input aria-invalid={Boolean(fieldErrors.baseUrl)} aria-describedby={fieldErrors.baseUrl ? "profile-url-error" : undefined} autoComplete="off" spellCheck={false} value={editing.baseUrl} onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value, options: invalidateVisualVerification(editing.options) })} placeholder={editing.transport === "ollama" ? "http://127.0.0.1:11434" : "https://example.com/v1"} />
                          {fieldErrors.baseUrl && <small id="profile-url-error" className="field-error">{fieldErrors.baseUrl}</small>}</label>
                        )}
                        {urlPresetSuggestion && (
                          <div className="url-recognize">
                            <span>已识别为 {providerPresets[urlPresetSuggestion as keyof typeof providerPresets].name} 端点</span>
                            <button type="button" className="text-button" onClick={() => applyUrlPreset(urlPresetSuggestion)}>套用预设</button>
                          </div>
                        )}
                        <details className="advanced-provider-options">
                          <summary>高级设置</summary>
                          <label className="field"><span>配置名称</span><input aria-invalid={Boolean(fieldErrors.name)} value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />{fieldErrors.name && <small className="field-error">{fieldErrors.name}</small>}</label>
                          {activePresetKey && !["newApiLlm", "newApiWhisper", "azure", "ollama"].includes(activePresetKey) && (
                            <label className="field"><span>服务地址 · Base URL</span><input aria-invalid={Boolean(fieldErrors.baseUrl)} autoComplete="off" spellCheck={false} value={editing.baseUrl} onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value, options: invalidateVisualVerification(editing.options) })} />{fieldErrors.baseUrl && <small className="field-error">{fieldErrors.baseUrl}</small>}</label>
                          )}
                          {editing.transport !== "ollama" && <>

                          {editing.transport === "openai-audio" ? (
                            <label className="field"><span>返回格式</span>
                              <select value={editing.options.responseFormat || (editing.options.apiFlavor === "new-api" ? "json" : "verbose_json")} onChange={(event) => setEditing({ ...editing, options: { ...editing.options, responseFormat: event.target.value as "json" | "verbose_json" | "text" } })}>
                                <option value="json">JSON（兼容性最好）</option>
                                <option value="verbose_json">Verbose JSON（含时间戳）</option>
                                <option value="text">纯文本</option>
                              </select>
                            </label>
                          ) : (
                            <label className="field"><span>兼容协议</span>
                              <select value={editing.options.apiFlavor || "openai"} onChange={(event) => setEditing({ ...editing, options: { ...invalidateVisualVerification(editing.options), apiFlavor: event.target.value as "openai" | "anthropic" | "gemini" } })}>
                                <option value="openai">OpenAI 兼容</option>
                                <option value="anthropic">Anthropic 原生</option>
                                <option value="gemini">Google Gemini 原生</option>
                              </select>
                            </label>
                          )}
                          {editing.transport === "openai-audio" ? (
                            <label className="field"><span>转录端点（可选）</span><input value={editing.options.transcriptionEndpoint || ""} onChange={(event) => setEditing({ ...editing, options: { ...editing.options, transcriptionEndpoint: event.target.value } })} placeholder="留空自动尝试 /v1/audio/transcriptions" /></label>
                          ) : (
                            <label className="field"><span>聊天端点（可选）</span><input value={editing.options.chatEndpoint || ""} onChange={(event) => setEditing({ ...editing, options: { ...invalidateVisualVerification(editing.options), chatEndpoint: event.target.value } })} placeholder="留空自动使用 /v1/chat/completions" /></label>
                          )}
                          </>}
                        </details>
                      </>
                    )}
                    {localModelEditor && !showLocalLibrary && visibleStatus && <div className={statusClass(visibleStatus.tone)} role={visibleStatus.tone === "error" ? "alert" : "status"}>{visibleStatus.text}</div>}
                    {editing.kind === "stt" && !showLocalLibrary && <TranscriptionOptionsSection key={`transcription-options:${editorGeneration}`} profile={editing} disabled={busy} onValidityChange={setTranscriptionInvalid} onChange={options => void updateTranscriptionOptions(options)} />}
                    {tab === "llm" && editing.transport !== "local-summary" && (
                      <section className="visual-capability-setting">
                        <label>
                          <input
                            type="checkbox"
                            checked={Boolean(editing.options.visualSummaryEnabled)}
                            onChange={(event) => setEditing({
                              ...editing,
                              options: {
                                ...invalidateVisualVerification(editing.options),
                                visualSummaryEnabled: event.target.checked
                              }
                            })}
                          />
                          <span><strong>启用视觉纪要</strong><small>最终纪要完成后，再用结构化内容生成可分享的信息图。</small></span>
                        </label>
                        <span className={editing.options.visualSummaryVerifiedAt ? "is-verified" : ""}>
                          {editing.options.visualSummaryVerifiedAt
                            ? "已通过结构验证"
                            : editing.options.visualSummaryEnabled
                              ? "保存或测试时自动验证"
                              : "开启后保存时自动验证"}
                        </span>
                      </section>
                    )}
                    {isLocalServiceProfile(editing) ? (
                      !localModelEditor && visibleStatus && <div className={statusClass(visibleStatus.tone)} role="status" aria-live="polite">{visibleStatus.text}</div>
                    ) : (
                      <div className="profile-actions">
                        {visibleStatus && <div className={statusClass(visibleStatus.tone)} role="status" aria-live="polite">{visibleStatus.text}</div>}
                        <small className="profile-actions__hint" data-dirty={profileDirty ? "true" : undefined}>{profileDirty ? "有未保存的更改" : !editing.id && !profiles.some((profile) => profile.kind === editing.kind) ? "首个服务将自动设为默认" : "保存后用于新任务"}</small>
                        {profileDirty && editing.id && <button type="button" className="text-button settings-restore" disabled={busy} onClick={restoreProfile}>还原更改</button>}
                        <button className="button" disabled={busy} onClick={testProfile}>{busyAction === "test" ? "正在测试…" : "测试连接"}</button>
                        <button className="button button--primary" disabled={busy || transcriptionInvalid} onClick={saveProfile}>{busyAction === "save" ? "正在保存…" : guided ? (editing.kind === "llm" ? "保存并查看示例" : "保存并继续") : "保存配置"}</button>
                      </div>
                    )}
                  </div>
                  </div>
                ) : null}
              </fieldset>
            )}
            {tab === "general" && (
              <div className="preference-settings settings-page">
                <section className="settings-preference-section"><h2>外观</h2><div className="settings-card">
                  <div className="settings-appearance-row">
                    <span><strong>主题</strong></span>
                    <div
                      className="segmented segmented--appearance"
                      role="radiogroup"
                      aria-label="外观"
                      style={{
                        "--seg-index": Math.max(0, APPEARANCE_OPTIONS.findIndex((o) => o.mode === (preferences.appearance ?? "system")))
                      } as CSSProperties}
                    >
                      <span className="segmented__thumb" aria-hidden="true" />
                      {APPEARANCE_OPTIONS.map(({ mode, label, Icon }) => {
                        const active = (preferences.appearance ?? "system") === mode;
                        return (
                          <button key={mode} type="button" role="radio" aria-checked={active} className={active ? "is-active" : ""} onClick={(event) => applyAppearanceWithRipple(mode, event)}>
                            <Icon size={16} weight={active ? "fill" : "regular"} /><span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div></section>
                <section className="settings-preference-section"><h2>会议偏好</h2><div className="settings-card">
                  <label><span><strong>新建会议默认模式</strong><small>一键开会与模板新建均沿用此模式，录音前或录音中可随时切换</small></span><select value={preferences.defaultMode} onChange={(event) => updatePreferences({ ...preferences, defaultMode: event.target.value as "online" | "offline" })}><option value="online">线上会议（麦克风 + 系统音频）</option><option value="offline">线下会议（仅麦克风）</option></select></label>
                  <label><span><strong>AI 会议纪要间隔</strong></span><select value={preferences.summaryIntervalSeconds} onChange={(event) => updatePreferences({ ...preferences, summaryIntervalSeconds: Number(event.target.value) })}><option value="30">约每 30 秒</option><option value="60">约每 1 分钟</option><option value="120">约每 2 分钟</option><option value="300">约每 5 分钟</option></select></label>
                  <label title="快速：单次直出；标准：导入后自动语义纠错 + 长会分章提取与综合；高精度：在标准之上增加独立事实核验与定点修订"><span><strong>纪要与纠错质量</strong></span><select aria-label="纪要与纠错质量" value={preferences.processingQuality ?? "standard"} onChange={(event) => updatePreferences({ ...preferences, processingQuality: event.target.value as "fast" | "standard" | "high" })}><option value="fast">快速</option><option value="standard">标准（推荐）</option><option value="high">高精度（含事实核验）</option></select></label>
                  <LiveModelRow profiles={profiles} preferences={preferences} onChange={updatePreferences} onProfileAdded={loadProfiles} />
                  {profiles.filter((item) => item.kind === "llm" && item.transport !== "local-summary").length >= 2 && (
                    <>
                      <label title="可选用更轻快的模型专门执行转写语义纠错"><span><strong>纠错模型</strong></span><select aria-label="纠错模型" value={preferences.correctionProfileId ?? ""} onChange={(event) => updatePreferences({ ...preferences, correctionProfileId: event.target.value })}><option value="">复用默认总结模型</option>{profiles.filter((item) => item.kind === "llm" && item.transport !== "local-summary").map((item) => <option key={item.id} value={item.id}>{summaryProfileDisplayName(item)}</option>)}</select></label>
                      <label title="高精度模式下用于独立事实核验的模型"><span><strong>审稿模型</strong></span><select aria-label="审稿模型" value={preferences.reviewProfileId ?? ""} onChange={(event) => updatePreferences({ ...preferences, reviewProfileId: event.target.value })}><option value="">复用默认总结模型</option>{profiles.filter((item) => item.kind === "llm" && item.transport !== "local-summary").map((item) => <option key={item.id} value={item.id}>{summaryProfileDisplayName(item)}</option>)}</select></label>
                    </>
                  )}
                </div></section>
                <section className="settings-preference-section"><h2>转写准确率</h2><div className="settings-card">
                  <label><span><strong>默认转写语言</strong><small>模型未单独设置时使用</small></span><select value={preferences.transcriptionLanguage ?? "zh"} onChange={(event) => updatePreferences({ ...preferences, transcriptionLanguage: event.target.value as "zh" | "en" | "auto" })}><option value="zh">中文（简体）</option><option value="en">English</option><option value="auto">自动识别</option></select></label>
                  <label><span><strong>音频增强</strong><small>高通滤除低频噪声并统一响度；音量偏低或底噪明显的录音提升最明显</small></span><select value={preferences.audioEnhancement === false ? "off" : "on"} onChange={(event) => updatePreferences({ ...preferences, audioEnhancement: event.target.value === "on" })}><option value="on">开启（推荐）</option><option value="off">关闭</option></select></label>
                  <label><span><strong>跳过静音与环境噪声</strong><small>在本机检测人声，跳过无人发言的片段，保留完整录音</small></span><select value={preferences.silenceSkip === false ? "off" : "on"} onChange={(event) => updatePreferences({ ...preferences, silenceSkip: event.target.value === "on" })}><option value="on">开启（推荐）</option><option value="off">关闭</option></select></label>
                  <ModelToggleRow feature="livePreview" preferences={preferences} onChange={(next) => void updatePreferences(next)} />
                  <ModelToggleRow feature="postMeetingRefine" preferences={preferences} onChange={(next) => void updatePreferences(next)} />
                  <p className="settings-section-note">设置即时生效于下一次录音与导入切块；已完成的逐字稿不会改动。低置信度片段与术语疑似误写会在逐字稿中标注，由你确认后才修改原文。</p>
                </div></section>
                <GlossarySettingsSection
                  glossary={preferences.glossary}
                  hotwordDomains={preferences.hotwordDomains ?? []}
                  vocabularyLearning={preferences.vocabularyLearning !== false}
                  onChangeGlossary={(glossary) => void updatePreferences({ ...preferences, glossary })}
                  onChangeDomains={(hotwordDomains) => void updatePreferences({ ...preferences, hotwordDomains })}
                  onChangeVocabularyLearning={(vocabularyLearning) => void updatePreferences({ ...preferences, vocabularyLearning })}
                />
                {onOpenOnboarding && <section className="settings-preference-section"><h2>初始化引导</h2><div className="settings-card"><div className="settings-card__action">
                  <span>转录、发言人识别与 AI 纪要</span><button type="button" className="button button--small" onClick={onOpenOnboarding}>打开引导</button>
                </div></div></section>}
                <section className="settings-preference-section"><h2>应用授权</h2><div className="settings-card license-card">
                  {licenseStatus?.state === "licensed" ? (
                    <>
                      <div className="settings-card__action license-card__row">
                        <span className="license-card__state"><CheckCircle size={16} weight="fill" />已激活{licenseStatus.licenseKeyMasked ? <> · <code className="license-card__key">{licenseStatus.licenseKeyMasked}</code></> : null}</span>
                        {deactivateConfirm ? (
                          <span className="license-card__confirm">
                            <small>停用将释放本机的设备占用，之后需重新激活。</small>
                            <button className="button button--small" disabled={deactivateBusy} onClick={() => { setDeactivateConfirm(false); setLicenseError(null); }}>取消</button>
                            <button className="button button--small button--danger" disabled={deactivateBusy} onClick={handleDeactivate}>{deactivateBusy ? "正在停用…" : "确认停用"}</button>
                          </span>
                        ) : (
                          <button className="button" onClick={() => { setDeactivateConfirm(true); setLicenseError(null); }}>停用本机授权</button>
                        )}
                      </div>
                      {licenseError && <p className="license-card__error">{licenseError}</p>}
                    </>
                  ) : (
                    <div className="settings-card__action">
                      <span>{licenseStatus?.state === "error" ? (licenseStatus.message || "授权状态读取异常，可稍后重试。") : "尚未激活，录制、转录与 AI 总结需要解锁后使用"}</span>
                      <button className="button" onClick={handleOpenCheckout}>前往购买页</button>
                    </div>
                  )}
                  <p className="settings-section-note">一个激活码最多可在 2 台设备上使用。</p>
                </div></section>
              </div>
            )}
            {tab === "space" && (
              <StorageSettings view={storageView} direction={storageDirectionRef.current} onNavigate={navigateStorage} confirm={profileConfirm.confirm} />
            )}
            {tab === "storage" && (
              <div className="storage-settings settings-page">
                <div className="settings-info-note"><ShieldCheck size={20} /><p>录音、笔记和索引默认保存在本机。使用在线转录时发送音频，使用在线总结时仅发送文本。</p></div>
                <section className="settings-preference-section"><h2>数据保留</h2><div className="settings-card"><label><span><strong>保留原始录音</strong><small>笔记与转写不会随原始录音删除</small></span><select value={preferences.retentionDays === null ? "forever" : String(preferences.retentionDays)} onChange={(event) => updatePreferences({ ...preferences, retentionDays: event.target.value === "forever" ? null : Number(event.target.value) })}><option value="forever">永久保留</option><option value="30">30 天</option><option value="7">7 天</option><option value="0">转录完成后删除</option></select></label></div></section>
                <AssistantAccessSection />
                <section className="settings-preference-section"><h2>系统权限</h2><div className="settings-card"><div className="settings-card__action"><span>{isElectronRuntime ? "桌面安全环境已启用" : "浏览器预览不会请求桌面权限"}</span><button className="button" disabled={!isElectronRuntime} onClick={() => api.system.openSettings()}>打开系统设置</button></div></div></section>
              </div>
            )}
            {tab === "updates" && (
              <div className="update-settings settings-page">
                <div className={`update-card update-card--${updateReadyVersion ? "available" : updateState?.status || "idle"}`}>
                  <div className="update-card__icon">
                    {updateReadyVersion
                      ? <CheckCircle size={28} weight="duotone" />
                      : updateState?.status === "available"
                        ? <CloudArrowDown size={28} weight="duotone" />
                        : updateState?.status === "up-to-date" ? <CheckCircle size={28} weight="duotone" /> : <ArrowClockwise size={28} />}
                  </div>
                  <div className="update-card__body">
                    <span className="update-card__eyebrow">当前版本 {updateState?.currentVersion || "读取中…"}</span>
                    <h4>{updateReadyVersion
                      ? `新版本 ${updateReadyVersion} 已就绪`
                      : updateState?.status === "available"
                        ? `新版本 ${updateState.update?.version} 可用`
                        : updateState?.status === "error"
                          ? "暂时无法检查更新"
                          : updateState?.status === "up-to-date"
                            ? (recentlyUpgradedNotes.length ? `已更新至 ${updateState.currentVersion}` : "已经是最新版本")
                            : updateState?.status === "unsupported" ? "请在桌面应用中检查更新" : "尚未检查更新"}</h4>
                    {updateState?.message && !updateReadyVersion && <p>{updateState.message}</p>}
                    {pendingReleaseNotes.length > 0 ? (
                      <div className="update-notes">
                        <strong>
                          {pendingReleaseNotes.length > 1
                            ? `更新内容（含 ${pendingReleaseNotes.length} 个版本）`
                            : "更新内容"}
                        </strong>
                        <ReleaseNotesList releases={pendingReleaseNotes} />
                      </div>
                    ) : updateState?.update?.notes && (updateState.status === "available" || Boolean(updateReadyVersion)) ? (
                      <div className="update-notes">
                        <strong>更新内容</strong>
                        <p>{updateState.update.notes}</p>
                      </div>
                    ) : recentlyUpgradedNotes.length > 0 ? (
                      <div className="update-notes">
                        <strong>本次更新内容</strong>
                        <ReleaseNotesList releases={recentlyUpgradedNotes} />
                      </div>
                    ) : null}
                    {updateState?.checkedAt && updateState.status !== "unsupported" && (
                      <small>上次检查：{new Date(updateState.checkedAt).toLocaleString("zh-CN")}</small>
                    )}
                  </div>
                </div>
                {downloadState && (
                  <div className={`update-progress update-progress--${downloadState.status}`} role="status" aria-live="polite">
                    <div className="update-progress__track">
                      <span style={{ width: `${downloadState.status === "downloading" ? downloadPercent : downloadState.status === "cancelled" ? 0 : 100}%` }} />
                    </div>
                    <small>{downloadLabel}</small>
                  </div>
                )}
                <div className="update-actions">
                  <button className="button" disabled={checkingUpdate || updateState?.status === "unsupported"} onClick={checkUpdate}>
                    <ArrowClockwise size={16} className={checkingUpdate ? "spin" : ""} />
                    {checkingUpdate ? "正在检查" : "检查更新"}
                  </button>
                  {updateReadyVersion ? (
                    <>
                      <button
                        className="button button--primary"
                        disabled={recordingActive || importActive || installingUpdate}
                        onClick={restartToUpdate}
                      >
                        <ArrowClockwise size={16} className={installingUpdate ? "spin" : ""} />
                        {installingUpdate ? "正在更新…" : `立即重启并更新到 ${updateReadyVersion}`}
                      </button>
                      {(recordingActive || importActive) && <small className="update-actions__note">{recordingActive ? "录音进行中，结束后可重启" : "音频导入处理中，结束后可重启"}</small>}
                    </>
                  ) : updateState?.status === "available" && (
                    <>
                      <button
                        className="button button--primary"
                        disabled={downloadBusy || downloadState?.status === "downloading"}
                        onClick={downloadUpdate}
                      >
                        <DownloadSimple size={16} />
                        {downloadState?.status === "downloading" ? `正在下载 ${downloadPercent}%` : "下载并安装"}
                      </button>
                      {downloadState?.status === "downloading" && (
                        <button className="text-button" onClick={cancelUpdateDownload}>取消下载</button>
                      )}
                      <button className="text-button" onClick={openUpdateDownload}>从官网下载</button>
                    </>
                  )}
                </div>
                {isElectronRuntime && (
                  <label className="update-auto-toggle">
                    <input
                      type="checkbox"
                      checked={preferences.autoDownloadUpdates !== false}
                      onChange={(event) => void updatePreferences({
                        ...preferences,
                        autoDownloadUpdates: event.target.checked
                      })}
                    />
                    <span>自动下载更新</span>
                  </label>
                )}
                {currentVersionRelease && (
                  <section className="update-history-current">
                    <header className="update-history-current__head">
                      <strong>当前版本更新内容 · v{currentVersionRelease.version}</strong>
                      {currentVersionRelease.date && <time dateTime={currentVersionRelease.date}>{currentVersionRelease.date}</time>}
                    </header>
                    <ReleaseNotesList releases={[currentVersionRelease]} />
                  </section>
                )}
                {archivedReleases.length > 0 && (
                  <details className="update-history">
                    <summary>历史版本更新日志（{archivedReleases.length} 个版本）</summary>
                    <ReleaseNotesList releases={archivedReleases} compact />
                  </details>
                )}
                {isElectronRuntime && <div className="update-security-note"><ShieldCheck size={17} /><p>{updateInstallHint}</p></div>}
              </div>
            )}
          </div>
          </main>
        </div>
      </div>
      {/* 删除档案 / 删除密钥的应用内确认：与设置弹窗同源渲染，退场动画一致。 */}
      <ConfirmDialog open={profileConfirm.open} request={profileConfirm.request} onSettle={profileConfirm.settle} />
    </div>
  );
}
