/** 应用更新流程：双端定期静默检查、后台下载校验、进度推送、就绪通知与 Windows 静默安装。 */
import { app, Notification } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { checkForAppUpdate, downloadUpdateInstaller } from "../services/updates.mjs";
import {
  MAC_AUTO_UPDATE_FALLBACK,
  downloadMacUpdate,
  macDownloadSnapshot,
  macDownloadedUpdateVersion
} from "../services/auto-update.mjs";
import { listImportJobs } from "../services/import-queue.mjs";
import { loadPreferences } from "./preferences.mjs";
import { activeImportModelStatuses, recordingFiles, runtime } from "./state.mjs";

/** 提供官网更新检测的桌面平台（macOS 自动更新/DMG 与 Windows Squirrel 安装器）。 */
export const UPDATE_PLATFORMS = new Set(["darwin", "win32"]);

/** 常驻运行时后台定期静默检查间隔（4 小时）。 */
export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** 录音或后台音频导入进行中时暂停自动检查与后台下载，不抢占 I/O 也不打断任务。 */
export function isAppBusyForUpdate() {
  if (recordingFiles.size > 0) return true;
  try {
    return listImportJobs().some((job) => activeImportModelStatuses.has(job.status));
  } catch {
    return false;
  }
}

/** 更新检查的初始状态：macOS 与 Windows 支持官网更新检测，其余平台直接标记 unsupported。 */
export function idleUpdateState() {
  const supported = UPDATE_PLATFORMS.has(process.platform);
  return {
    status: supported ? "idle" : "unsupported",
    currentVersion: app.getVersion(),
    checkedAt: "",
    message: supported ? "尚未检查更新。" : "当前平台暂不支持在线更新检测。"
  };
}

/** 返回已下载并校验就绪、可直接重启/退出安装的版本号（macOS 与 Windows 统一）。 */
export function readyUpdateVersion() {
  if (process.platform === "darwin") return macDownloadedUpdateVersion();
  if (process.platform === "win32") {
    const ready = runtime.windowsReadyUpdate;
    if (ready?.version && ready.installerPath && existsSync(ready.installerPath)) {
      return ready.version;
    }
    runtime.windowsReadyUpdate = null;
  }
  return "";
}

/** 返回进行中下载的进度快照（供 updates:get-state 水合设置页）。 */
export function activeUpdateDownloadSnapshot() {
  if (process.platform === "darwin") return macDownloadSnapshot();
  if (process.platform === "win32") return runtime.windowsDownloadSnapshot;
  return null;
}

/** 构造带就绪版本与下载快照的完整更新状态对象。 */
export function buildUpdateStateSnapshot(base = runtime.latestUpdateCheck ?? idleUpdateState()) {
  const readyVersion = readyUpdateVersion();
  const downloading = activeUpdateDownloadSnapshot();
  return {
    ...base,
    ...(readyVersion ? { readyVersion } : {}),
    ...(downloading ? { downloading } : {})
  };
}

/**
 * 把更新下载进度推送给渲染层（updates:download-progress）。
 * 手动下载与后台静默下载共用同一事件通道与 payload 结构。
 */
export function sendUpdateProgress(payload) {
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && !runtime.mainWindow.webContents.isDestroyed()) {
    runtime.mainWindow.webContents.send("updates:download-progress", payload);
  }
}

/**
 * 更新下载就绪的统一出口：渲染层轻量 toast（带「查看更新内容」与「立即重启」动作）
 * + 窗口未聚焦时的系统通知（点击回到「设置 → 软件更新」）。
 * 每个版本只提醒一次，避免重复打扰。
 */
export function notifyUpdateReady(version) {
  if (!version || runtime.updateReadyNotifiedVersion === version) return;
  runtime.updateReadyNotifiedVersion = version;
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && !runtime.mainWindow.webContents.isDestroyed()) {
    runtime.mainWindow.webContents.send("updates:ready", { version });
  }
  if (!Notification.isSupported()) return;
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && runtime.mainWindow.isFocused()) return;
  const notification = new Notification({
    title: "更新已就绪",
    body: `新版本 ${version} 已下载，重启应用即可完成更新。`
  });
  notification.on("click", () => {
    if (!runtime.mainWindow || runtime.mainWindow.isDestroyed()) return;
    if (runtime.mainWindow.isMinimized()) runtime.mainWindow.restore();
    runtime.mainWindow.show();
    runtime.mainWindow.focus();
    runtime.mainWindow.webContents.send("updates:open-settings");
  });
  notification.show();
}

/** 兼容旧导出名。 */
export const notifyMacUpdateReady = notifyUpdateReady;

/**
 * Windows 下载并校验 Squirrel Setup.exe，完成后进入 ready 态（不直接弹出安装窗口），
 * 等用户点「立即重启并更新」或下次退出应用时自动原地静默升级。
 * @param {object} update
 * @param {{ silentErrors?: boolean }} options
 */
export async function downloadWindowsUpdate(update, { silentErrors = false } = {}) {
  if (process.platform !== "win32" || !update?.version) {
    throw new Error("当前平台不支持 Windows 自动更新下载。");
  }
  if (runtime.windowsReadyUpdate?.version === update.version && existsSync(runtime.windowsReadyUpdate.installerPath)) {
    notifyUpdateReady(update.version);
    return { autoUpdate: true, version: update.version, path: runtime.windowsReadyUpdate.installerPath };
  }
  if (runtime.activeUpdateDownload) {
    if (silentErrors) return { autoUpdate: true, version: update.version };
    throw new Error("安装包正在下载，请稍候。");
  }
  const controller = new AbortController();
  runtime.activeUpdateDownload = controller;
  const push = (payload) => {
    runtime.windowsDownloadSnapshot = payload.status === "downloading" || payload.status === "verifying" ? payload : null;
    sendUpdateProgress(payload);
  };
  push({ status: "downloading", version: update.version, receivedBytes: 0, totalBytes: 0, fraction: 0 });
  try {
    const installer = await downloadUpdateInstaller({
      update,
      platform: "win32",
      directory: path.join(app.getPath("userData"), "updates", update.version),
      signal: controller.signal,
      onProgress: (progress) => push({ status: "downloading", version: update.version, ...progress })
    });
    push({
      status: "verifying",
      version: update.version,
      receivedBytes: installer.sizeBytes,
      totalBytes: installer.sizeBytes,
      fraction: 1
    });
    runtime.windowsReadyUpdate = {
      version: update.version,
      installerPath: installer.path
    };
    runtime.windowsDownloadSnapshot = null;
    sendUpdateProgress({
      status: "ready",
      version: update.version,
      receivedBytes: installer.sizeBytes,
      totalBytes: installer.sizeBytes,
      fraction: 1
    });
    notifyUpdateReady(update.version);
    return { autoUpdate: true, version: update.version, path: installer.path };
  } catch (error) {
    const cancelled = controller.signal.aborted;
    runtime.windowsDownloadSnapshot = null;
    if (cancelled) {
      sendUpdateProgress({
        status: "cancelled",
        version: update.version,
        receivedBytes: 0,
        totalBytes: 0,
        fraction: 0,
        message: "已取消下载。"
      });
      return { cancelled: true, version: update.version };
    }
    const message = error instanceof Error ? error.message : "下载安装包失败。";
    if (!silentErrors) {
      sendUpdateProgress({
        status: "error",
        version: update.version,
        receivedBytes: 0,
        totalBytes: 0,
        fraction: 0,
        message
      });
      throw new Error(message);
    }
    console.warn("[updates] Windows 后台静默下载失败：", message);
    return { failed: true, version: update.version };
  } finally {
    runtime.activeUpdateDownload = null;
  }
}

/**
 * Windows 拉起已校验好的 Squirrel Setup.exe 完成原地升级：
 * - silent=false（用户点「立即重启并更新」）：升级并自动重启到新版本；
 * - silent=true（用户普通退出应用）：后台静默原地替换，不弹启动画面也不强制重开。
 */
export function installWindowsUpdate({ silent = false } = {}) {
  const ready = runtime.windowsReadyUpdate;
  if (process.platform !== "win32" || !ready?.installerPath || !existsSync(ready.installerPath)) {
    throw new Error("尚未下载就绪的安装包，请先检查更新。");
  }
  runtime.windowsUpdateInstallLaunched = true;
  const child = spawn(ready.installerPath, silent ? ["--silent"] : [], {
    detached: true,
    stdio: "ignore",
    windowsHide: silent
  });
  child.unref();
  if (!silent) {
    app.quit();
  }
  return { installing: true, version: ready.version };
}

/**
 * 双端后台静默下载：发现新版本后不弹「发现新版本」打扰用户，直接在后台下载校验；
 * 就绪后通过 notifyUpdateReady 发一次轻量提示，失败时在后台完全静默。
 */
export function startBackgroundUpdateDownload(update) {
  if (!UPDATE_PLATFORMS.has(process.platform) || !update?.version) return;
  if (runtime.backgroundUpdateVersion === update.version || readyUpdateVersion() === update.version) return;
  runtime.backgroundUpdateVersion = update.version;

  if (process.platform === "darwin") {
    downloadMacUpdate({
      version: update.version,
      onProgress: (payload) => sendUpdateProgress({ ...payload, version: payload.version || update.version }),
      onReady: (version) => notifyUpdateReady(version || update.version)
    }).then((result) => {
      if (result?.cancelled && runtime.backgroundUpdateVersion === update.version) {
        runtime.backgroundUpdateVersion = "";
      }
    }).catch((error) => {
      if (runtime.backgroundUpdateVersion === update.version) runtime.backgroundUpdateVersion = "";
      if (error?.message !== MAC_AUTO_UPDATE_FALLBACK) {
        console.warn("[updates] macOS 后台自动下载更新失败：", error?.message || error);
      }
    });
    return;
  }

  if (process.platform === "win32") {
    downloadWindowsUpdate(update, { silentErrors: true }).then((result) => {
      if ((result?.cancelled || result?.failed) && runtime.backgroundUpdateVersion === update.version) {
        runtime.backgroundUpdateVersion = "";
      }
    }).catch((error) => {
      if (runtime.backgroundUpdateVersion === update.version) runtime.backgroundUpdateVersion = "";
      console.warn("[updates] Windows 后台自动下载更新失败：", error?.message || error);
    });
  }
}

/** 兼容旧导出名。 */
export const startBackgroundMacUpdateDownload = startBackgroundUpdateDownload;

/**
 * 执行一次桌面端更新检查并把结果缓存到 latestUpdateCheck（供 updates:get-state 读取）。
 * - background=true（启动 / 定期 / 唤醒）：录音或导入中直接跳过；发现新版本且偏好开启自动下载时
 *   静默启动后台下载，绝不弹「发现新版本」打扰，失败也完全静默。
 * - background=false（用户手动点「检查更新」）：始终执行；发现新版本且开启自动下载时立刻开始下载。
 */
export async function runUpdateCheck({ background = false } = {}) {
  if (background && isAppBusyForUpdate()) {
    return buildUpdateStateSnapshot();
  }
  runtime.lastUpdateCheckAt = Date.now();
  try {
    runtime.latestUpdateCheck = await checkForAppUpdate({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      systemVersion: typeof process.getSystemVersion === "function" ? process.getSystemVersion() : ""
    });
  } catch (error) {
    if (background) {
      // 后台检查失败完全静默，不覆盖已有的有效检查结果，也不打扰用户。
      console.warn("[updates] 后台静默检查更新失败：", error instanceof Error ? error.message : error);
      return buildUpdateStateSnapshot();
    }
    runtime.latestUpdateCheck = {
      status: "error",
      currentVersion: app.getVersion(),
      checkedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "检查更新失败。"
    };
  }
  if (runtime.latestUpdateCheck.status === "available" && runtime.latestUpdateCheck.update) {
    const preferences = await loadPreferences().catch(() => ({ autoDownloadUpdates: true }));
    if (preferences.autoDownloadUpdates !== false) {
      startBackgroundUpdateDownload(runtime.latestUpdateCheck.update);
    }
  }
  return buildUpdateStateSnapshot();
}

/**
 * 注册启动后与周期性后台静默更新检查（启动 5 秒后首次、每 4 小时定期、系统休眠唤醒超间隔补查）。
 */
export function startPeriodicUpdateChecks(powerMonitor) {
  if (!UPDATE_PLATFORMS.has(process.platform) || !app.isPackaged) return;
  const initialTimer = setTimeout(() => {
    void runUpdateCheck({ background: true });
  }, 5_000);
  if (typeof initialTimer.unref === "function") initialTimer.unref();

  const periodicTimer = setInterval(() => {
    void runUpdateCheck({ background: true });
  }, UPDATE_CHECK_INTERVAL_MS);
  if (typeof periodicTimer.unref === "function") periodicTimer.unref();

  powerMonitor?.on("resume", () => {
    if (Date.now() - runtime.lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS) return;
    const resumeTimer = setTimeout(() => {
      void runUpdateCheck({ background: true });
    }, 10_000);
    if (typeof resumeTimer.unref === "function") resumeTimer.unref();
  });
}
