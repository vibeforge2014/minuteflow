/** 偏好设置：默认值、读取与串行落盘。 */
import { SUMMARY_TEMPLATE_IDS } from "../../shared/summary-templates.mjs";
import { HOTWORD_DOMAIN_IDS } from "../../shared/hotword-domains.mjs";
import { app, nativeTheme } from "electron";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setAudioQualityPreferences } from "../services/audio-quality.mjs";
import { runtime } from "./state.mjs";

const APPEARANCES = ["light", "dark", "system"];

/**
 * 外观同步到 Electron nativeTheme：原生菜单、对话框、macOS 标题栏与窗口底色跟随应用外观，
 * 渲染层自身由 <html data-appearance> 切换。
 * @param {"light"|"dark"|"system"} appearance
 */
export function applyAppearance(appearance) {
  const mode = APPEARANCES.includes(appearance) ? appearance : "system";
  nativeTheme.themeSource = mode;
  runtime.mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#1c1a18" : "#fdfcfa");
}

/** 偏好设置默认值；字段集合需与 persistPreferences 的校验白名单保持一致。 */
export const defaultPreferences = {
  summaryIntervalSeconds: 60,
  summaryCadenceVersion: 1,
  appearance: "system",
  // 纪要模板：渲染层选项与主进程白名单共用 shared/summary-templates.mjs 的 id 集合。
  summaryTemplate: "general",
  defaultMode: "online",
  glossary: [],
  hotwordDomains: [],
  audioEnhancement: true,
  silenceSkip: true,
  postMeetingRefine: true,
  vocabularyLearning: true,
  retentionDays: null,
  onboardingCompleted: false,
  // 出厂 Apple Speech 预置只做一次：写完即为 true，渲染层旧状态不得回写重置。
  appleSpeechBootstrapCompleted: false,
  systemPermissionsCompleted: false,
  permissionsVersion: 0,
  permissionSetupResume: false,
  modelDownloadSourceKind: "official",
  modelDownloadCustomBase: "",
  processingQuality: "standard",
  correctionProfileId: "",
  reviewProfileId: "",
  // 后台静默下载新版本更新（默认开启；关闭后仍可手动检查与下载）。
  autoDownloadUpdates: true,
  // 上一次启动时运行的桌面版本号，用于静默升级后首次启动提示「已更新至 vX.Y.Z · 查看更新内容」。
  lastLaunchedVersion: ""
};

/** 偏好设置 JSON 文件路径（userData/config/preferences.json）。 */
export function preferencesPath() {
  return path.join(app.getPath("userData"), "config", "preferences.json");
}

/**
 * 读取偏好设置；文件缺失或 JSON 损坏时回退到默认值（容错兜底，不抛错）。
 * @returns {Promise<object>} 与默认值合并后的偏好对象
 */
export async function loadPreferences() {
  try {
    const stored = JSON.parse(await readFile(preferencesPath(), "utf8"));
    const preferences = {
      ...defaultPreferences,
      ...stored,
      // v1 将旧版默认的 2 分钟迁移为用户确认的智能约 1 分钟节奏。
      summaryIntervalSeconds: Number(stored.summaryCadenceVersion) >= 1
        ? Number(stored.summaryIntervalSeconds) || 60
        : 60,
      summaryCadenceVersion: 1
    };
    if (Number(stored.summaryCadenceVersion) < 1) await persistPreferences(preferences);
    setAudioQualityPreferences(preferences);
    return preferences;
  } catch {
    setAudioQualityPreferences(defaultPreferences);
    return defaultPreferences;
  }
}

/**
 * 校验并原子化写入偏好设置：字段逐一夹取到安全范围，先写 .tmp 再 rename，
 * 避免进程中途被杀留下半个 JSON 文件。
 * @param {object} preferences 任意来源的偏好输入
 * @returns {Promise<object>} 校验后的最终落盘值
 */
export async function persistPreferences(preferences) {
  // Apple Speech 出厂预置是一次性闩锁：只允许 false→true，绝不让渲染层
  // 缓存的旧偏好把它写回 false，否则用户删空档案后重启会被再次预置。
  let persistedBootstrap = false;
  try {
    persistedBootstrap = JSON.parse(await readFile(preferencesPath(), "utf8")).appleSpeechBootstrapCompleted === true;
  } catch { /* 首次写入/文件损坏：以入参为准 */ }
  const validated = {
    summaryIntervalSeconds: Math.max(30, Number(preferences.summaryIntervalSeconds) || 60),
    summaryCadenceVersion: 1,
    appearance: APPEARANCES.includes(preferences.appearance) ? preferences.appearance : "system",
    // 纪要模板必须原样落盘：漏掉这一项时 preferences:save 的回执会把渲染层的选择
    // 覆盖回默认值，用户看到的就是「选了又跳回去」。
    summaryTemplate: SUMMARY_TEMPLATE_IDS.includes(preferences.summaryTemplate)
      ? preferences.summaryTemplate
      : "general",
    defaultMode: preferences.defaultMode === "offline" ? "offline" : "online",
    glossary: Array.isArray(preferences.glossary)
      ? preferences.glossary.map((item) => String(item).trim()).filter(Boolean).slice(0, 500)
      : [],
    hotwordDomains: Array.isArray(preferences.hotwordDomains)
      ? [...new Set(preferences.hotwordDomains.filter((id) => HOTWORD_DOMAIN_IDS.includes(id)))]
      : [],
    // 语言未显式设置时省略字段：实时录音回落中文、导入回落自动识别，
    // 保证老用户升级后两条链路的默认行为都不变；用户一选就全链路统一。
    ...(["zh", "en", "auto"].includes(preferences.transcriptionLanguage)
      ? { transcriptionLanguage: preferences.transcriptionLanguage }
      : {}),
    // 两个音频开关用「显式 false 才关」：旧配置文件没有字段时默认开启。
    audioEnhancement: preferences.audioEnhancement !== false,
    silenceSkip: preferences.silenceSkip !== false,
    // 会后精修只在装了 Whisper turbo 时运行；开关缺省开启。
    postMeetingRefine: preferences.postMeetingRefine !== false,
    // 词汇记忆：从修改里学专有名词，只存本机；缺省开启。
    vocabularyLearning: preferences.vocabularyLearning !== false,
    retentionDays: preferences.retentionDays === null
      ? null
      : Math.max(0, Number(preferences.retentionDays) || 0),
    onboardingCompleted: Boolean(preferences.onboardingCompleted),
    appleSpeechBootstrapCompleted: persistedBootstrap || preferences.appleSpeechBootstrapCompleted === true,
    systemPermissionsCompleted: Boolean(preferences.systemPermissionsCompleted),
    permissionsVersion: Math.max(0, Number(preferences.permissionsVersion) || 0),
    permissionSetupResume: Boolean(preferences.permissionSetupResume),
    modelDownloadSourceKind: ["official", "mirror", "custom"].includes(preferences.modelDownloadSourceKind)
      ? preferences.modelDownloadSourceKind
      : "official",
    modelDownloadCustomBase: typeof preferences.modelDownloadCustomBase === "string"
      && /^https?:\/\//.test(preferences.modelDownloadCustomBase.trim())
        ? preferences.modelDownloadCustomBase.trim().slice(0, 500)
        : "",
    processingQuality: ["fast", "standard", "high"].includes(preferences.processingQuality)
      ? preferences.processingQuality
      : "standard",
    correctionProfileId: typeof preferences.correctionProfileId === "string"
      ? preferences.correctionProfileId.trim().slice(0, 128)
      : "",
    reviewProfileId: typeof preferences.reviewProfileId === "string"
      ? preferences.reviewProfileId.trim().slice(0, 128)
      : "",
    autoDownloadUpdates: preferences.autoDownloadUpdates !== false,
    lastLaunchedVersion: typeof preferences.lastLaunchedVersion === "string"
      ? preferences.lastLaunchedVersion.trim().slice(0, 32)
      : ""
  };
  const target = preferencesPath();
  const temporary = `${target}.tmp`;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  await rename(temporary, target);
  // 实时录音与导入队列都在主进程内，偏好一落盘就同步音频质量开关，下一次切块立即生效。
  setAudioQualityPreferences(validated);
  applyAppearance(validated.appearance);
  return validated;
}
