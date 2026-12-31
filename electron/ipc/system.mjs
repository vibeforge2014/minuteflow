/** system:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { app, BrowserWindow, clipboard, desktopCapturer, ipcMain, shell, ShareMenu, systemPreferences } from "electron";
import { totalmem, cpus } from "node:os";
import { execFile } from "node:child_process";
import { senderIsTrusted, trustedHandle } from "../app/guards.mjs";
import { loadPreferences, persistPreferences } from "../app/preferences.mjs";
import { currentMacApplicationPath, showPermissionHelper } from "../app/windows.mjs";
import { runtime } from "../app/state.mjs";

// system:hardware — 本机芯片与内存（本地模型推荐用）：macOS 读 sysctl 的芯片名，
// Windows/其他回退 CPU 型号字符串；进程内缓存，硬件不会在会话中变化。
let cachedHardwareInfo = null;

/**
 * 向系统申请一次屏幕录制：macOS 会把应用登记进「录屏与系统录音」列表，用户只需打开开关。
 * 只在用户点「打开系统设置」时调用；未授权时申请本来就会失败，等待有上限。
 */
async function registerForScreenCapture() {
  if (systemPreferences.getMediaAccessStatus("screen") === "granted") return;
  let timer;
  await Promise.race([
    desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }).catch(() => []),
    new Promise((resolve) => { timer = setTimeout(resolve, 1500); })
  ]);
  clearTimeout(timer);
}

/** Windows 上过长的 mailto 打不开：这时把正文放进剪贴板，草稿里只带标题。 */
const MAX_WINDOWS_MAILTO = 1_900;

export function registerSystemIpc() {
  // system:compose-mail — 用默认邮件应用打开一封草稿，收件人留空。应用自己不发送。
  trustedHandle("system:compose-mail", async (_event, { subject, body }) => {
    const mailto = (text) => `mailto:?subject=${encodeURIComponent(subject)}${text ? `&body=${encodeURIComponent(text.replace(/\r?\n/g, "\r\n"))}` : ""}`;
    const copied = process.platform === "win32" && mailto(body).length > MAX_WINDOWS_MAILTO;
    if (copied) clipboard.writeText(body);
    await shell.openExternal(mailto(copied ? "" : body));
    return { copied };
  });

  // system:share-text — macOS 系统分享面板；选哪个应用、发给谁都由用户在系统界面里决定。
  trustedHandle("system:share-text", (event, text) => {
    if (process.platform !== "darwin") throw new Error("系统分享只在 macOS 上可用。");
    new ShareMenu({ texts: [text] }).popup({ window: BrowserWindow.fromWebContents(event.sender) ?? undefined });
  });

  // system:get-permissions — 查询系统麦克风/屏幕权限状态（按平台返回差异字段），
  // 首次运行授权向导调用。
  trustedHandle("system:get-permissions", () => {
    if (process.platform === "darwin") {
      return {
        microphone: systemPreferences.getMediaAccessStatus("microphone"),
        screen: systemPreferences.getMediaAccessStatus("screen"),
        systemAudioRequired: true,
        // CoreAudio Tap authorization is completed during first-run setup; the
        // app-controlled source avoids reopening the native picker per meeting.
        systemAudioPickerHint: false
      };
    }
    if (process.platform === "win32") {
      return {
        microphone: systemPreferences.getMediaAccessStatus("microphone"),
        screen: "granted",
        systemAudioRequired: false,
        systemAudioPickerHint: false
      };
    }
    return { microphone: "unknown", screen: "unknown", systemAudioRequired: false, systemAudioPickerHint: false };
  });

  trustedHandle("system:hardware", async () => {
    if (cachedHardwareInfo) return cachedHardwareInfo;
    let chipName = cpus()[0]?.model?.trim() || null;
    if (process.platform === "darwin") {
      try {
        const { stdout } = await new Promise((resolve, reject) => {
          execFile("sysctl", ["-n", "machdep.cpu.brand_string"], { timeout: 3000 }, (error, out, stderr) => {
            if (error) reject(error);
            else resolve({ stdout: String(out), stderr: String(stderr) });
          });
        });
        chipName = stdout.trim() || chipName;
      } catch {
        // sysctl 不可用时保留 os.cpus() 的型号字符串
      }
    }
    cachedHardwareInfo = { chipName, memoryBytes: totalmem(), platform: process.platform, arch: process.arch };
    return cachedHardwareInfo;
  });

  // system:request-microphone — 仅在 macOS 主动申请麦克风权限（其余平台由系统在录制时弹出）。
  trustedHandle("system:request-microphone", async () => {
    if (process.platform === "darwin") await systemPreferences.askForMediaAccess("microphone");
    return process.platform === "darwin" || process.platform === "win32"
      ? systemPreferences.getMediaAccessStatus("microphone")
      : "unknown";
  });

  // system:open-settings — 跳转到系统设置的对应隐私面板，权限被拒后的引导入口调用。
  trustedHandle("system:open-settings", async (_event, kind = "microphone") => {
    if (process.platform === "darwin") {
      const pane = kind === "screen" ? "Privacy_ScreenCapture" : "Privacy_Microphone";
      if (kind === "screen") await registerForScreenCapture();
      await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
      if (kind === "screen") await showPermissionHelper();
      return;
    }
    // Windows: route both microphone and screen capture to the microphone
    // privacy page (Windows treats desktop/audio capture under microphone
    // access). broadfilesystemaccess was the wrong pane.
    return shell.openExternal("ms-settings:privacy-microphone");
  });

  // system:reveal-application — 列表里没有应用时，在访达中定位真实 .app；
  // 用户随后可通过系统设置列表下方的“+”完成添加，不要求辅助功能权限。
  trustedHandle("system:reveal-application", async () => {
    if (process.platform !== "darwin") return;
    shell.showItemInFolder(currentMacApplicationPath());
  });

  // system:relaunch-for-permission-setup — macOS 在系统设置里改动屏幕录制权限后
  // 需要重启才能生效。先原子持久化恢复标记，再安全退出并由 Electron 拉起新进程。
  trustedHandle("system:relaunch-for-permission-setup", async () => {
    if (process.platform !== "darwin") return { relaunching: true };
    runtime.preferenceWriteQueue = runtime.preferenceWriteQueue.then(async () => {
      const preferences = await loadPreferences();
      return persistPreferences({ ...preferences, permissionSetupResume: true });
    }, async () => {
      const preferences = await loadPreferences();
      return persistPreferences({ ...preferences, permissionSetupResume: true });
    });
    await runtime.preferenceWriteQueue;
    setTimeout(() => {
      app.relaunch();
      app.quit();
    }, 80);
    return { relaunching: true };
  });

  ipcMain.on("system:close-permission-helper", (event) => {
    if (!senderIsTrusted(event)) return;
    runtime.permissionHelperWindow?.close();
  });
}
