/**
 * storage:* IPC 通道：设置 → 存储空间页的占用统计与安全清理。由 ipc/index.mjs 统一注册。
 *
 * 安全策略：
 *  - 录音、会议目录、模型一律移到系统废纸篓（可放回），先移文件再改数据库；移动失败不动账目。
 *  - 只清理 userData 内应用自己写的东西；每个目标都经 isInside 兜底校验。
 *  - 正在录音 / 导入 / 精修 / 分离的会议不可清理；正在使用的模型不可删除。
 *  - 「清空最近删除」只作用于 deleted_at 非空的会议，声纹样本保留在声纹簿。
 */
import { app, session, shell } from "electron";
import { rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  deleteMeetingAudioRecords,
  listMeetingStorageRows,
  listModelProfiles,
  purgeDeletedMeeting
} from "../database.mjs";
import { trustedHandle } from "../app/guards.mjs";
import { activeImportModelStatuses, activePostRecordingDiarizations, recordingFiles, runtime } from "../app/state.mjs";
import { cancelPostMeetingRefine, findRefineModel, refineStatus } from "../app/post-meeting-refine.mjs";
import { loadPreferences } from "../app/preferences.mjs";
import { localModelDirectory, modelPathIdentity } from "../app/local-transcription.mjs";
import { activeUpdateDownloadSnapshot, readyUpdateVersion } from "../app/update-flow.mjs";
import { listImportJobs } from "../services/import-queue.mjs";
import { hasActiveModelDownloads, listDownloadedTranscriptionModels, localAsrModelDirectory } from "../services/local-models.mjs";
import {
  collectLocalModels,
  collectMeetingUsage,
  collectStaleUpdates,
  collectTempLeftovers,
  isInside,
  isLoopbackUrl,
  listEntries,
  modelUsage,
  ollamaModelUsage,
  pathSize,
  sumBytes,
  trashDisplayName
} from "../services/storage-usage.mjs";

const userDataPath = (...parts) => path.join(app.getPath("userData"), ...parts);

/**
 * 本应用写的日志文件（crash-guard.log 及其轮转）。开发版的日志目录是所有
 * 开发中 Electron 应用共用的 ~/Library/Logs/Electron，只能按名字认领。
 */
const OWN_LOG_PATTERN = /^crash-guard(?:[.-][\w.-]*)?\.log$/i;
async function ownLogFiles() {
  const directory = app.getPath("logs");
  const files = (await listEntries(directory)).filter((entry) => entry.isFile() && OWN_LOG_PATTERN.test(entry.name));
  return Promise.all(files.map(async (entry) => {
    const file = path.join(directory, entry.name);
    return { path: file, sizeBytes: await pathSize(file) };
  }));
}

/** 正在被录音、导入、精修或说话人分离占用的会议。 */
function busyMeetingIds(rows) {
  const ids = new Set();
  for (const record of recordingFiles.values()) ids.add(record.meetingId);
  for (const job of safeImportJobs()) {
    if (activeImportModelStatuses.has(job.status) || String(job.status).startsWith("waiting")) ids.add(job.meetingId);
  }
  for (const id of activePostRecordingDiarizations.keys()) ids.add(id);
  for (const row of rows) {
    if (row.status === "recording" || refineStatus(row.id)) ids.add(row.id);
  }
  return ids;
}

function safeImportJobs() {
  try { return listImportJobs(); } catch { return []; }
}

/** 应用级忙碌原因：清理缓存会碰临时文件与切块目录，任何后台处理期间都不做。 */
function cacheBlockedReason(rows) {
  if (recordingFiles.size) return "正在录音，结束后再清理。";
  if (busyMeetingIds(rows).size) return "有录音正在处理，完成后再清理。";
  if (activeUpdateDownloadSnapshot()) return "正在下载更新，完成后再清理。";
  return null;
}

function browserCacheSize() {
  return session.defaultSession.getCacheSize().catch(() => 0);
}

/** 本机 Ollama 的模型清单：/api/tags，失败即视为未运行。 */
async function fetchOllamaModels(base) {
  try {
    const response = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return [];
    const payload = await response.json();
    return (Array.isArray(payload?.models) ? payload.models : [])
      .filter((model) => model?.name && Number.isFinite(model.size) && model.size > 0)
      .map((model) => ({ name: model.name, sizeBytes: model.size }));
  } catch {
    return [];
  }
}

const ollamaBase = (profile) => String(profile.baseUrl || "http://localhost:11434").replace(/\/+$/, "").replace(/\/v1$/, "");

async function collectOllama(profiles) {
  const llmProfiles = profiles.filter((profile) => profile.kind === "llm");
  const bases = new Map();
  for (const profile of llmProfiles.filter((item) => item.transport === "ollama")) {
    const base = ollamaBase(profile);
    if (!bases.has(base)) bases.set(base, profile);
  }
  const groups = await Promise.all(Array.from(bases, async ([base, profile]) => {
    const models = await fetchOllamaModels(base);
    return models.map((model) => ({
      profileId: profile.id,
      name: model.name,
      sizeBytes: model.sizeBytes,
      usedBy: ollamaModelUsage(model.name, llmProfiles),
      removable: isLoopbackUrl(base)
    }));
  }));
  return groups.flat().sort((left, right) => right.sizeBytes - left.sizeBytes);
}

async function refineModelPath() {
  const preferences = await loadPreferences().catch(() => ({}));
  if (preferences?.postMeetingRefine === false) return null;
  return (await findRefineModel().catch(() => null))?.path ?? null;
}

async function localModels() {
  const whisperDirectory = localModelDirectory();
  const named = await listDownloadedTranscriptionModels(whisperDirectory).catch(() => []);
  const whisperNames = new Map(named.map((model) => [path.basename(model.path), model.name]));
  return collectLocalModels({ whisperDirectory, asrDirectory: localAsrModelDirectory(whisperDirectory), whisperNames });
}

async function collectCache(rows) {
  const [meetingUsage, temp, updates, logsBytes, browserBytes] = await Promise.all([
    collectMeetingUsage(userDataPath("meetings"), rows),
    collectTempLeftovers(tmpdir()),
    collectStaleUpdates(userDataPath("updates"), [readyUpdateVersion(), runtime.backgroundUpdateVersion, activeUpdateDownloadSnapshot()?.version]),
    ownLogFiles().then(sumBytes),
    browserCacheSize()
  ]);
  return { meetingUsage, temp: [...temp, ...meetingUsage.chunkLeftovers], updates, logsBytes, browserBytes };
}

let inflightReport = null;

async function buildReport() {
  const rows = listMeetingStorageRows();
  const profiles = listModelProfiles();
  const busy = busyMeetingIds(rows);
  const [cache, databaseBytes, models, refinePath, ollama] = await Promise.all([
    collectCache(rows),
    Promise.all(["", "-wal", "-shm"].map((suffix) => pathSize(userDataPath("data", `meetings.sqlite${suffix}`)))).then((sizes) => sizes.reduce((a, b) => a + b, 0)),
    localModels(),
    refineModelPath(),
    collectOllama(profiles)
  ]);
  const downloading = hasActiveModelDownloads();
  const cacheParts = [
    { key: "temp", sizeBytes: sumBytes(cache.temp) },
    { key: "orphans", sizeBytes: sumBytes(cache.meetingUsage.orphans) },
    { key: "updates", sizeBytes: sumBytes(cache.updates) },
    { key: "logs", sizeBytes: cache.logsBytes },
    { key: "browser", sizeBytes: cache.browserBytes }
  ];
  const meetings = cache.meetingUsage.meetings.map((meeting) => ({ ...meeting, busy: busy.has(meeting.id) }));
  const localModelItems = models.map((model) => ({
    ...model,
    usedBy: modelUsage(model.path, { profiles, refineModelPath: refinePath, identity: modelPathIdentity }),
    downloading: downloading && model.kind === "partial"
  }));
  const totalBytes = databaseBytes
    + meetings.reduce((sum, meeting) => sum + meeting.audioBytes + meeting.pageBytes, 0)
    + sumBytes(localModelItems)
    + sumBytes(cacheParts);
  return {
    generatedAt: new Date().toISOString(),
    totalBytes,
    databaseBytes,
    meetings,
    models: localModelItems,
    ollama,
    cache: { parts: cacheParts, blockedReason: cacheBlockedReason(rows) }
  };
}

/** 把目录改成可读名称再移到废纸篓；改名失败（跨卷、权限）就按原名移动。 */
async function trashDirectory(directory, displayName) {
  if (!existsSync(directory)) return 0;
  const size = await pathSize(directory);
  const named = path.join(path.dirname(directory), displayName);
  let target = directory;
  if (!existsSync(named)) {
    try {
      await rename(directory, named);
      target = named;
    } catch {
      target = directory;
    }
  }
  await shell.trashItem(target);
  return size;
}

function requireRow(rows, meetingId) {
  const row = rows.find((item) => item.id === meetingId);
  if (!row) throw new Error("会议不存在。");
  return row;
}

function notifyAssetsChanged(meetingId) {
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) {
    runtime.mainWindow.webContents.send("recordings:assets-updated", { meetingId });
  }
}

export function registerStorageIpc() {
  // storage:usage — 存储空间页的完整统计（异步遍历目录，同一时间只算一份）。
  trustedHandle("storage:usage", () => {
    inflightReport ??= buildReport().finally(() => { inflightReport = null; });
    return inflightReport;
  });

  // storage:trash-meeting-audio — 把一场会议的录音（分轨、混音、导入原件与播放副本）移到废纸篓，
  // 逐字稿、纪要与笔记保留。
  trustedHandle("storage:trash-meeting-audio", async (_event, meetingId) => {
    const rows = listMeetingStorageRows();
    const row = requireRow(rows, meetingId);
    if (busyMeetingIds(rows).has(meetingId)) throw new Error("这场会议正在录音或处理中，完成后再删除录音。");
    const meetingDirectory = userDataPath("meetings", meetingId);
    const audioDirectory = path.join(meetingDirectory, "audio");
    if (!isInside(userDataPath("meetings"), audioDirectory)) throw new Error("录音位置无效。");
    const freedBytes = await trashDirectory(audioDirectory, trashDisplayName(row.title, " 的录音"));
    deleteMeetingAudioRecords(meetingId);
    notifyAssetsChanged(meetingId);
    return { freedBytes };
  });

  // storage:purge-deleted — 永久删除「最近删除」里的会议（不传 id 即全部）；会议目录移到废纸篓。
  trustedHandle("storage:purge-deleted", async (_event, meetingIds) => {
    const rows = listMeetingStorageRows();
    const busy = busyMeetingIds(rows);
    const targets = rows.filter((row) => row.deletedAt && (!meetingIds || meetingIds.includes(row.id)));
    if (meetingIds && targets.length !== meetingIds.length) throw new Error("只能永久删除「最近删除」里的会议。");
    let freedBytes = 0;
    let purged = 0;
    const failures = [];
    for (const row of targets) {
      if (busy.has(row.id)) {
        failures.push(row.title);
        continue;
      }
      try {
        cancelPostMeetingRefine(row.id);
        const directory = userDataPath("meetings", row.id);
        if (!isInside(userDataPath("meetings"), directory)) throw new Error("会议位置无效。");
        freedBytes += await trashDirectory(directory, trashDisplayName(row.title, "（已删除的会议）"));
        if (purgeDeletedMeeting(row.id)) purged += 1;
      } catch (error) {
        console.error("永久删除会议失败：", row.id, error);
        failures.push(row.title);
      }
    }
    if (failures.length && !purged) throw new Error(`未能删除：${failures.slice(0, 3).join("、")}${failures.length > 3 ? " 等" : ""}`);
    return { purged, failed: failures.length, freedBytes };
  });

  // storage:clear-cache — 清理临时残留、导入切块残留、旧更新包、日志与网页缓存；
  // 已不属于任何会议的录音目录移到废纸篓。
  trustedHandle("storage:clear-cache", async () => {
    const rows = listMeetingStorageRows();
    const blocked = cacheBlockedReason(rows);
    if (blocked) throw new Error(blocked);
    const cache = await collectCache(rows);
    const meetingsRoot = userDataPath("meetings");
    const temporaryRoot = tmpdir();
    let freedBytes = 0;
    const remove = async (item, root) => {
      if (!isInside(root, item.path)) return;
      await rm(item.path, { recursive: true, force: true });
      freedBytes += item.sizeBytes;
    };
    for (const item of cache.temp) await remove(item, isInside(meetingsRoot, item.path) ? meetingsRoot : temporaryRoot).catch(() => {});
    for (const item of cache.updates) await remove(item, userDataPath("updates")).catch(() => {});
    for (const file of await ownLogFiles()) await remove(file, app.getPath("logs")).catch(() => {});
    for (const orphan of cache.meetingUsage.orphans) {
      if (!isInside(meetingsRoot, orphan.path)) continue;
      await shell.trashItem(orphan.path).then(() => { freedBytes += orphan.sizeBytes; }).catch(() => {});
    }
    await session.defaultSession.clearCache().then(() => { freedBytes += cache.browserBytes; }).catch(() => {});
    return { freedBytes };
  });

  // storage:trash-model — 把一个应用托管的本地模型移到废纸篓；正在使用或正在下载时拒绝。
  trustedHandle("storage:trash-model", async (_event, modelPath) => {
    const models = await localModels();
    const model = models.find((item) => item.path === modelPath);
    const modelsRoot = path.dirname(localModelDirectory());
    if (!model || !isInside(modelsRoot, model.path)) throw new Error("只能移除 MinuteFlow 下载的模型。");
    if (hasActiveModelDownloads()) throw new Error("正在下载模型，完成后再移除。");
    const usedBy = modelUsage(model.path, { profiles: listModelProfiles(), refineModelPath: await refineModelPath(), identity: modelPathIdentity });
    if (usedBy.length) throw new Error(`「${usedBy.join("、")}」正在使用这个模型，请先更换模型。`);
    await shell.trashItem(model.path);
    return { freedBytes: model.sizeBytes };
  });

  // storage:delete-ollama-model — 通过本机 Ollama 删除一个未被任何总结配置使用的模型（不可恢复）。
  trustedHandle("storage:delete-ollama-model", async (_event, profileId, modelName) => {
    const profiles = listModelProfiles();
    const profile = profiles.find((item) => item.id === profileId && item.transport === "ollama");
    if (!profile) throw new Error("Ollama 配置不存在。");
    const base = ollamaBase(profile);
    if (!isLoopbackUrl(base)) throw new Error("只能删除本机 Ollama 的模型。");
    const usedBy = ollamaModelUsage(modelName, profiles.filter((item) => item.kind === "llm"));
    if (usedBy.length) throw new Error(`「${usedBy.join("、")}」正在使用这个模型。`);
    const known = await fetchOllamaModels(base);
    const model = known.find((item) => item.name === modelName);
    if (!model) throw new Error("Ollama 里没有这个模型。");
    const response = await fetch(`${base}/api/delete`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelName, name: modelName }),
      signal: AbortSignal.timeout(15_000)
    }).catch(() => null);
    if (!response?.ok) throw new Error("Ollama 未能删除这个模型，请确认 Ollama 正在运行。");
    return { freedBytes: model.sizeBytes };
  });
}
