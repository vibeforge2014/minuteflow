/** updates:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { app, shell } from "electron";
import path from "node:path";
import { downloadUpdateInstaller, isOfficialHttpsUrl } from "../services/updates.mjs";
import {
  MAC_AUTO_UPDATE_FALLBACK,
  cancelMacDownload,
  downloadMacUpdate,
  installMacUpdate
} from "../services/auto-update.mjs";
import { runtime } from "../app/state.mjs";
import { trustedHandle } from "../app/guards.mjs";
import {
  buildUpdateStateSnapshot,
  downloadWindowsUpdate,
  installWindowsUpdate,
  isAppBusyForUpdate,
  notifyUpdateReady,
  runUpdateCheck,
  sendUpdateProgress
} from "../app/update-flow.mjs";

export function registerUpdatesIpc() {
  // updates:get-state — 读取最近一次更新检查结果（未检查时返回初始状态），更新卡片调用。
  // macOS 与 Windows 若自动更新已下载就绪，统一附带 readyVersion 与 downloading 快照。
  trustedHandle("updates:get-state", () => buildUpdateStateSnapshot());

  // updates:check — 手动触发一次更新检查，设置页"检查更新"按钮调用。
  trustedHandle("updates:check", () => runUpdateCheck({ background: false }));

  // updates:open-download — 打开官网下载页；下载地址必须再次通过 allow-list HTTPS 校验，
  // 作为应用内下载失败时的兜底入口保留。
  trustedHandle("updates:open-download", async () => {
    if (runtime.latestUpdateCheck?.status !== "available" || !runtime.latestUpdateCheck.update?.downloadUrl) {
      throw new Error("请先检查更新。");
    }
    if (!isOfficialHttpsUrl(runtime.latestUpdateCheck.update.downloadUrl)) {
      throw new Error("更新下载地址未通过安全校验。");
    }
    await shell.openExternal(runtime.latestUpdateCheck.update.downloadUrl);
    return { opened: true };
  });

  // updates:download — macOS：electron-updater 后台自动更新（sha512 + 签名校验，原地替换，
  // 无需拖拽 DMG），feed 不可用时回退下方官网直链手动流程；Windows：保持官网直链下载 +
  // 打开 Squirrel Setup.exe（运行时静默原地升级并自动重启）。
  trustedHandle("updates:download", async () => {
    const state = runtime.latestUpdateCheck;
    if (state?.status !== "available" || !state.update) throw new Error("请先检查更新。");
    const update = state.update;
    if (process.platform === "darwin") {
      try {
        const result = await downloadMacUpdate({
          version: update.version,
          onProgress: (payload) => sendUpdateProgress({ ...payload, version: payload.version || update.version }),
          onReady: (version) => notifyUpdateReady(version || update.version)
        });
        // 用户取消：服务已推送 cancelled 状态，不再当错误上报。
        if (result?.cancelled) return { cancelled: true, version: update.version };
        return { autoUpdate: true, version: update.version };
      } catch (error) {
        if (error?.message !== MAC_AUTO_UPDATE_FALLBACK) {
          const message = error instanceof Error ? error.message : "自动更新下载失败。";
          sendUpdateProgress({ status: "error", version: update.version, receivedBytes: 0, totalBytes: 0, fraction: 0, message });
          throw new Error(message);
        }
        // feed 不可用：继续走旧的手动 DMG 流程作为兜底。
      }
    }
    if (process.platform === "win32") {
      return downloadWindowsUpdate(update, { silentErrors: false });
    }
    if (runtime.activeUpdateDownload) throw new Error("安装包正在下载，请稍候。");
    const controller = new AbortController();
    runtime.activeUpdateDownload = controller;
    const sendProgress = sendUpdateProgress;
    sendProgress({ status: "downloading", version: update.version, receivedBytes: 0, totalBytes: 0, fraction: 0 });
    try {
      const installer = await downloadUpdateInstaller({
        update,
        platform: process.platform,
        directory: path.join(app.getPath("userData"), "updates", update.version),
        signal: controller.signal,
        onProgress: (progress) => sendProgress({ status: "downloading", version: update.version, ...progress })
      });
      sendProgress({
        status: "verifying", version: update.version,
        receivedBytes: installer.sizeBytes, totalBytes: installer.sizeBytes, fraction: 1
      });
      sendProgress({
        status: "opening", version: update.version,
        receivedBytes: installer.sizeBytes, totalBytes: installer.sizeBytes, fraction: 1
      });
      // shell.openPath 对 DMG 会挂载并打开 Finder，对 Setup.exe 会启动安装程序。
      const openError = await shell.openPath(installer.path);
      sendProgress({
        status: openError ? "error" : "done", version: update.version,
        receivedBytes: installer.sizeBytes, totalBytes: installer.sizeBytes, fraction: 1,
        message: openError || ""
      });
      if (openError) throw new Error(`安装包已下载，但无法自动打开：${openError}`);
      return { opened: true, path: installer.path, fileName: installer.fileName };
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const message = cancelled
        ? "已取消下载。"
        : error instanceof Error ? error.message : "下载安装包失败。";
      sendProgress({
        status: cancelled ? "cancelled" : "error", version: update.version,
        receivedBytes: 0, totalBytes: 0, fraction: 0, message
      });
      throw new Error(message);
    } finally {
      runtime.activeUpdateDownload = null;
    }
  });

  // updates:restart-to-update — macOS / Windows 显式安装：原地替换并重启到已下载就绪的新版本。
  // 渲染层在录音/导入期间禁用该入口，主进程双重校验；普通退出时双端均自动原地安装。
  trustedHandle("updates:restart-to-update", async () => {
    if (isAppBusyForUpdate()) {
      throw new Error("当前有录音或音频导入任务正在进行，请结束后再重启更新。");
    }
    if (process.platform === "darwin") {
      await installMacUpdate();
      return { installing: true };
    }
    if (process.platform === "win32") {
      installWindowsUpdate({ silent: false });
      return { installing: true };
    }
    throw new Error("当前平台暂不支持应用内重启更新。");
  });

  // updates:cancel-download — 中止正在进行的安装包下载并清理临时文件。
  trustedHandle("updates:cancel-download", async () => {
    if (process.platform === "darwin") {
      const macCancelled = await cancelMacDownload();
      if (macCancelled.cancelled) return macCancelled;
    }
    const cancelled = Boolean(runtime.activeUpdateDownload);
    runtime.activeUpdateDownload?.abort();
    return { cancelled };
  });
}
