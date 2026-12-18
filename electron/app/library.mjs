/** 会议库维护：导入结果通知、导出用音频清单与过期录音清理。 */
import { Notification } from "electron";
import { unlink } from "node:fs/promises";
import {
  deleteAudioPathRecord,
  listExpiredAudioPaths,
  listMeetingAudioAssets,
  listMeetingAudioPaths
} from "../database.mjs";
import { lastImportStatus, runtime } from "./state.mjs";
import { loadPreferences } from "./preferences.mjs";

/**
 * 后台导入结束提醒：窗口未聚焦时才发系统通知（聚焦时渲染层已有 Toast）。
 * 点击通知回到主窗口并打开对应会议，失败任务则停在会后文档的重试入口。
 */
export function notifyImportOutcome(job) {
  const previous = lastImportStatus.get(job.id);
  lastImportStatus.set(job.id, job.status);
  if (previous === job.status) return;
  if (job.status !== "complete" && job.status !== "failed") return;
  if (!Notification.isSupported()) return;
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed() && runtime.mainWindow.isFocused()) return;
  const notification = new Notification({
    title: job.status === "complete" ? "录音处理完成" : "录音处理失败",
    body: job.status === "complete"
      ? `「${job.title}」的转写与纪要已就绪。`
      : `「${job.title}」处理失败：${(job.error || "未知原因").slice(0, 100)}`
  });
  notification.on("click", () => {
    if (!runtime.mainWindow || runtime.mainWindow.isDestroyed()) return;
    if (runtime.mainWindow.isMinimized()) runtime.mainWindow.restore();
    runtime.mainWindow.show();
    runtime.mainWindow.focus();
    runtime.mainWindow.webContents.send("imports:open-meeting", job.meetingId);
  });
  notification.show();
}

/**
 * 导出用的音频清单：优先已归档的音频资产（带轨道名），回退到块记录
 * （录音中断只留下 .partial 时仍可导出）。按路径去重——双轨会议必须两条都给，
 * 只取第一条会把「系统声音」整条丢掉。
 * @param {string} meetingId 会议 id
 * @returns {Array<{path: string, label: string}>}
 */
export function meetingExportAudioFiles(meetingId) {
  const trackLabel = { microphone: "麦克风", system: "系统声音", mixed: "混音" };
  // 回放混音是由两条分轨派生的副本，导出只给原始分轨。
  const assets = listMeetingAudioAssets(meetingId)
    .filter((asset) => asset.sourceType !== "mixdown")
    .map((asset) => ({ path: asset.path, label: trackLabel[asset.track] ?? "" }))
    .filter((file) => Boolean(file.path));
  const source = assets.length
    ? assets
    : listMeetingAudioPaths(meetingId).map((filePath) => ({ path: filePath, label: "" }));
  return source.filter((file, index) => source.findIndex((item) => item.path === file.path) === index);
}

/**
 * 按保留天数清理已完成会议的音频：先删磁盘文件（ENOENT 视为已删），
 * 再删数据库中的 audio_chunks / audio_assets 记录。仅在启动时调用一次。
 */
export async function pruneExpiredRecordings() {
  const preferences = await loadPreferences();
  if (preferences.retentionDays === null) return;
  for (const audioPath of listExpiredAudioPaths(preferences.retentionDays)) {
    await unlink(audioPath).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    deleteAudioPathRecord(audioPath);
  }
}
