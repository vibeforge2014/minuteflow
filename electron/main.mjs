/**
 * Electron 主进程入口（装配层）。
 * 负责创建主窗口、配置系统权限与受信任页面白名单、注册全部 prefixed IPC 通道
 * （meetings:* / recordings:* / transcription:* / summary:* / models:* / notes:* /
 * imports:* / exports:* / preferences:* / licensing:* / updates:* / system:* / window:*），
 * 并在启动时装配 database、secrets、providers、licensing、local-models、
 * import-queue、updates、exports 等服务模块。
 * 本文件不导出符号，仅由 Electron 运行时加载；渲染层经 preload.cjs 暴露的
 * window.meetingAPI.* 调用这里注册的通道。
 */
import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  protocol
} from "electron";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import {
  finalizeAudioPath,
  listPendingAudioChunks,
  listModelProfiles,
  loadMeeting,
  loadMeetingPage,
  loadAudioAsset,
  markRunningJobsInterrupted,
  markInterruptedRecordings,
  normalizeExclusiveModelProfiles,
  saveAudioAsset,
  saveModelProfile
} from "./database.mjs";
import { flushSecrets, warmSecretCache } from "./services/secrets.mjs";
import { stopSpeechActivity } from "./services/speech-activity.mjs";
import { shutdownLocalAsr } from "./services/asr-runtime.mjs";
import { stopLivePreview } from "./services/live-preview.mjs";
import { stopLiveSpeakers } from "./services/live-speakers.mjs";
import { stopAllLiveDiarization } from "./services/live-diarization-runtime.mjs";
import { audioContentType, isMediaAssetId, parseByteRange } from "./services/media.mjs";
import { installCrashGuard } from "./services/crash-guard.mjs";
import { recoverInterruptedRecordings } from "./services/recording-recovery.mjs";
import {
  appleSpeechDefaultProfile,
  checkAppleSpeech,
  shouldSeedAppleSpeechProfile
} from "./services/apple-speech.mjs";
import { managedFfmpegPath } from "./services/local-models.mjs";
import { configureImportQueue, wakeImportQueue } from "./services/import-queue.mjs";
import { UUID_PATTERN } from "./app/guards.mjs";
import { recordingFiles, runtime } from "./app/state.mjs";
import { notifyImportOutcome, pruneExpiredRecordings } from "./app/library.mjs";
import { applyAppearance, loadPreferences, persistPreferences } from "./app/preferences.mjs";
import { learnedGlossaryForMeeting } from "./app/topic-vocabulary.mjs";
import { createMainWindow, buildApplicationMenu, configurePermissions } from "./app/windows.mjs";
import { installWindowsUpdate, readyUpdateVersion, startPeriodicUpdateChecks } from "./app/update-flow.mjs";
import { stopPath } from "./app/assistant-paths.mjs";
import { registerIpc } from "./ipc/index.mjs";

// minuteflow-media:// 是读取本机会议文件（录音、收录的画面）的自定义协议；必须在 app ready
// 之前注册为特权协议，才能支持 fetch 与流式传输（会议播放器按需读取本地音频文件）。
protocol.registerSchemesAsPrivileged([{ scheme: "minuteflow-media", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

// 单实例：第二个实例启动时的中断恢复会改名/删除第一个实例正在写的 .partial 录音、
// 并把运行中的导入任务重置为排队，造成录音丢失和重复导入。拿不到锁就立即退出，
// 由已在运行的实例把窗口带到前台。
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) app.exit(0);
app.on("second-instance", () => {
  const window = runtime.mainWindow;
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

app.whenReady().then(async () => {
  if (!hasInstanceLock) return;
  // 尽早安装崩溃守卫：后续启动装配中的异常也要能落盘并给出可见反馈。
  installCrashGuard({
    app,
    crashReporter,
    dialog,
    Notification,
    getMainWindow: () => runtime.mainWindow,
    logDirectory: app.getPath("logs")
  });
  // Windows 通知需要稳定的 AppUserModelID，否则系统会把通知归到 electron.exe。
  if (process.platform === "win32") app.setAppUserModelId("com.meetingassistant.desktop");
  // Resolve any existing Keychain-backed credentials once at app startup so
  // recording and finalization never become the first surprise access point.
  warmSecretCache();
  // 音频播放协议处理器：手动实现 Range 响应，保证 Chromium 可以渐进加载、拖动时间轴；
  // 直接把 Range 转给 file:// 在部分 Electron 版本会得到不可播放的空响应。
  protocol.handle("minuteflow-media", async (request) => {
    const { hostname, pathname } = new URL(request.url);
    const id = pathname.split("/").filter(Boolean).pop();
    if (hostname === "page") {
      const page = UUID_PATTERN.test(id ?? "") ? loadMeetingPage(id) : null;
      const image = page ? await readFile(page.filePath).catch(() => null) : null;
      return image
        ? new Response(image, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } })
        : new Response("Not found", { status: 404 });
    }
    if (!isMediaAssetId(id)) return new Response("Not found", { status: 404 });
    const asset = loadAudioAsset(id);
    if (!asset) return new Response("Not found", { status: 404 });
    const filePath = asset.playbackPath || asset.path;
    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat?.isFile() || fileStat.size <= 0) return new Response("Not found", { status: 404 });
    const rangeHeader = request.headers.get("range");
    const range = parseByteRange(rangeHeader, fileStat.size);
    if (rangeHeader && range === undefined) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${fileStat.size}` } });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? fileStat.size - 1;
    const headers = {
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
      "Content-Type": audioContentType(filePath),
      "Content-Length": String(end - start + 1),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${fileStat.size}` } : {})
    };
    if (request.method === "HEAD") return new Response(null, { status: range ? 206 : 200, headers });
    const stream = Readable.toWeb(createReadStream(filePath, { start, end }));
    return new Response(stream, { status: range ? 206 : 200, headers });
  });
  configurePermissions();
  registerIpc();
  // 启动即修复上次异常退出遗留的状态：录音中的会议标记 interrupted，
  // 进行中的导入任务复位为 queued 待重试。
  markInterruptedRecordings();
  markRunningJobsInterrupted();
  // 历史多启用档案收敛为同类单选「正在使用」（保留实际生效的那个，其余停用不删）。
  normalizeExclusiveModelProfiles();
  // 读取一次偏好，把音频增强/静音跳过开关同步进主进程模块单例（首块录音前就绪）。
  const preferences = await loadPreferences();
  // 创建窗口前同步外观，避免深色系统下先闪一帧浅色窗口底。
  applyAppearance(preferences.appearance);
  // 出厂初始化最多一次。用户删除最后一个档案后，空列表是合法状态。
  if (process.platform === "darwin" && !preferences.appleSpeechBootstrapCompleted) {
    const sttCount = listModelProfiles().filter((profile) => profile.kind === "stt").length;
    // 只读能力检查，不弹权限框；限时 5 秒，避免拖慢首次开窗。
    const support = sttCount === 0 ? await checkAppleSpeech(preferences.transcriptionLanguage, 5_000) : undefined;
    if (shouldSeedAppleSpeechProfile(process.platform, sttCount, preferences.appleSpeechBootstrapCompleted, support)) {
      saveModelProfile(appleSpeechDefaultProfile());
    }
    await persistPreferences({ ...preferences, appleSpeechBootstrapCompleted: true }).catch((error) => {
      console.error("无法保存 Apple 语音识别初始化状态：", error);
    });
  }
  // 导入队列的任务状态变化经 imports:job-updated 推送给渲染层（后台执行，不抢焦点）。
  configureImportQueue({
    notify: (job) => {
      if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.webContents.send("imports:job-updated", job);
      notifyImportOutcome(job);
    },
    notifyMeeting: (meeting) => {
      if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.webContents.send("imports:meeting-updated", meeting);
    },
    // 导入/重转写与实时录音共用同一份自定义术语与处理质量档位，避免行为分裂。
    getGlossary: async () => (await loadPreferences()).glossary ?? [],
    getPreferences: () => loadPreferences(),
    getLearnedGlossary: async (meeting) => learnedGlossaryForMeeting(meeting, await loadPreferences())
  });
  // 按保留策略清理过期音频；失败只记日志，不阻塞启动。
  await pruneExpiredRecordings().catch((error) => {
    console.error("录音保留策略清理失败：", error);
  });
  await createMainWindow();
  // 上次崩溃遗留的 .partial 录音：后台修复并登记为可回放资产，失败一律保留原文件。
  // 放在窗口创建之后，恢复完成才能给用户发系统通知；不阻塞启动流程。
  void recoverInterruptedRecordings({
    listPending: listPendingAudioChunks,
    ffmpegPath: managedFfmpegPath,
    finalizeAudioPath,
    saveAudioAsset,
    loadMeeting,
    notify: async (count) => {
      if (!Notification.isSupported()) return;
      new Notification({
        title: "已恢复未完成的录音",
        body: `上次异常退出遗留的 ${count} 段录音已恢复，可在对应会议中回放。`
      }).show();
    }
  }).catch((error) => {
    console.error("[recording-recovery] 恢复流程失败：", error);
  });
  // 原生菜单栏（编辑快捷键、⌘, 偏好设置、检查更新等）随主窗口一起就绪。
  buildApplicationMenu();
  // 主窗口就绪后立即唤醒导入队列（含因缺模型/组件而暂停等待的任务）。
  wakeImportQueue();

  // 打包后的 macOS / Windows 版本启动 5 秒后首次静默检查，此后每 4 小时定期及唤醒后补查；
  // 开启自动下载时静默下载并校验，就绪后仅提示一次，退出时自动原地安装，绝不自发重启。
  startPeriodicUpdateChecks(powerMonitor);

  // 系统休眠/唤醒事件转发给渲染层，便于暂停录音与恢复界面状态。
  powerMonitor.on("suspend", () => runtime.mainWindow?.webContents.send("system:suspend"));
  powerMonitor.on("resume", () => runtime.mainWindow?.webContents.send("system:resume"));

  // macOS 点击 dock 图标且无窗口时重建主窗口（平台惯例）。
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// 非 macOS 平台关闭所有窗口即退出应用（平台惯例）。
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

/** 退出握手最长等待：渲染层无响应时不能把用户永久卡在「关不掉」。 */
const RENDERER_FLUSH_TIMEOUT_MS = 2500;

/**
 * 让渲染层先冲刷编辑防抖与 10 秒逐字稿冲刷，再允许进程退出。
 * ipcRenderer.invoke 在 app.exit() 后不可能完成，所以这里必须由主进程主动
 * 发信号并等待回执；token 用于丢弃迟到的旧回执，来源必须是主窗口。
 */
async function waitForRendererFlush() {
  if (!runtime.mainWindow || runtime.mainWindow.isDestroyed() || runtime.mainWindow.webContents.isDestroyed()) return;
  const token = randomUUID();
  const channel = "app:flush-complete";
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      ipcMain.removeListener(channel, onComplete);
      resolve();
    };
    const onComplete = (event, received) => {
      if (received !== token || event.sender !== runtime.mainWindow.webContents) return;
      finish();
    };
    const timeout = setTimeout(finish, RENDERER_FLUSH_TIMEOUT_MS);
    ipcMain.on(channel, onComplete);
    runtime.mainWindow.webContents.send("app:flush-before-quit", token);
  });
}

// 退出前冲刷渲染层的编辑/逐字稿、录音写队列与密钥库。
app.on("before-quit", (event) => {
  // Electron does not await async before-quit handlers, so we must
  // preventDefault, drain everything explicitly, then exit.
  if (runtime.isQuitting) return;
  event.preventDefault();
  runtime.isQuitting = true;
  void (async () => {
    await waitForRendererFlush();
    for (const record of recordingFiles.values()) {
      record.closing = true;
      await record.writeQueue.catch(() => {});
      await record.handle.close().catch(() => {});
    }
    recordingFiles.clear();
    await flushSecrets().catch(() => {});
    stopSpeechActivity();
    shutdownLocalAsr();
    stopLivePreview();
    stopLiveSpeakers();
    stopAllLiveDiarization();
    // 外部助手拉起的只读服务也是这个程序：不退出，macOS 会一直等着不替换。
    if (process.platform === "darwin" && readyUpdateVersion()) await writeFile(stopPath(), "").catch(() => {});
    // Windows：若后台已下载校验好安装包且并非显式重启安装，普通退出时静默原地升级。
    if (process.platform === "win32" && runtime.windowsReadyUpdate && !runtime.windowsUpdateInstallLaunched) {
      try {
        installWindowsUpdate({ silent: true });
      } catch (error) {
        console.warn("[updates] Windows 退出静默安装启动失败：", error?.message || error);
      }
    }
    // 必须调用 app.quit() 而非 app.exit()：app.exit() 会跳过 will-quit，
    // 导致 macOS electron-updater 的 autoInstallOnAppQuit 无法触发。
    app.quit();
  })();
});
