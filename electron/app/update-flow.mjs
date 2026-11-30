/** 应用更新流程：检查、后台下载、进度推送与就绪通知。 */
import { app, Notification } from "electron";
import { checkForAppUpdate } from "../services/updates.mjs";
import {
  MAC_AUTO_UPDATE_FALLBACK,
  downloadMacUpdate,
  macDownloadedUpdateVersion
} from "../services/auto-update.mjs";
import { runtime } from "../app/state.mjs";

/** 提供官网更新检测的桌面平台（macOS DMG / Windows squirrel 安装器）。 */
export const UPDATE_PLATFORMS = new Set(["darwin", "win32"]);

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

/**
 * 把更新下载进度推送给渲染层（updates:download-progress）。
 * 手动下载与 macOS 自动更新后台下载共用同一事件通道与 payload 结构。
 */
export function sendUpdateProgress(payload) {
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && !runtime.mainWindow.webContents.isDestroyed()) {
    runtime.mainWindow.webContents.send("updates:download-progress", payload);
  }
}

/**
 * 自动更新下载就绪的统一出口：渲染层 toast（含「立即重启并更新」动作）
 * + 窗口未聚焦时的系统通知（点击回到「设置 → 软件更新」）。
 * 只提醒一次；下次检查发现同版本仍就绪时不再打扰。
 */
export function notifyMacUpdateReady(version) {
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

/**
 * macOS 自动更新：发现新版本后立即开始后台静默下载（不打扰使用）。
 * 下载完成后：应用内 toast + （未聚焦时）系统通知；退出应用时自动安装；
 * 设置页可显式「立即重启并更新」。feed 不可用等失败保持静默——用户手动点
 * 「下载并安装」时会回退旧的手动 DMG 流程，设置页重开也能通过快照看到真实进度。
 */
export function startBackgroundMacUpdateDownload(update) {
  if (process.platform !== "darwin" || !update?.version) return;
  if (runtime.backgroundMacUpdateVersion === update.version || macDownloadedUpdateVersion()) return;
  runtime.backgroundMacUpdateVersion = update.version;
  downloadMacUpdate({
    version: update.version,
    onProgress: (payload) => sendUpdateProgress({ ...payload, version: payload.version || update.version }),
    onReady: (version) => notifyMacUpdateReady(version || update.version)
  }).then((result) => {
    // 用户取消后允许下次「检查更新」重新发起，而不是被启动守卫永久拦住。
    if (result?.cancelled && runtime.backgroundMacUpdateVersion === update.version) {
      runtime.backgroundMacUpdateVersion = "";
    }
  }).catch((error) => {
    if (runtime.backgroundMacUpdateVersion === update.version) runtime.backgroundMacUpdateVersion = "";
    if (error?.message !== MAC_AUTO_UPDATE_FALLBACK) {
      console.warn("[updates] 后台自动下载更新失败：", error?.message || error);
    }
  });
}

/**
 * 执行一次桌面端更新检查并把结果缓存到 latestUpdateCheck（供 updates:get-state 读取）。
 * @param {{notify?: boolean}} options notify=true 且发现新版本时向渲染层推送 updates:available 事件
 * @returns {Promise<object>} 检查结果（status: available / up-to-date / unsupported / error）
 * 副作用：网络请求（updates.mjs）；检查失败降级为 error 状态而不是抛出。
 */
export async function runUpdateCheck({ notify = false } = {}) {
  try {
    runtime.latestUpdateCheck = await checkForAppUpdate({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      systemVersion: typeof process.getSystemVersion === "function" ? process.getSystemVersion() : ""
    });
  } catch (error) {
    runtime.latestUpdateCheck = {
      status: "error",
      currentVersion: app.getVersion(),
      checkedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "检查更新失败。"
    };
  }
  if (runtime.latestUpdateCheck.status === "available") {
    startBackgroundMacUpdateDownload(runtime.latestUpdateCheck.update);
  }
  if (notify && runtime.latestUpdateCheck.status === "available") {
    // Guard against the window being closed during the 5s startup delay.
    if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && !runtime.mainWindow.webContents.isDestroyed()) {
      runtime.mainWindow.webContents.send("updates:available", runtime.latestUpdateCheck);
    }
  }
  return runtime.latestUpdateCheck;
}
