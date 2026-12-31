/**
 * 存储空间页的纯计算：把主进程的 StorageReport 归成首页的类别、可读化字节数。
 * 与 UI 分开，便于单测。
 */
import type { StorageMeetingUsage, StorageReport } from "../types";

export type StorageCategoryKey = "recordings" | "screens" | "models" | "deleted" | "text" | "cache";

export interface StorageCategory {
  key: StorageCategoryKey;
  label: string;
  bytes: number;
}

export const STORAGE_CATEGORY_LABELS: Record<StorageCategoryKey, string> = {
  recordings: "录音",
  screens: "画面",
  models: "模型",
  deleted: "最近删除",
  text: "转写与纪要",
  cache: "缓存与日志"
};

/** 字节数可读化：macOS 与访达一致用 1000 进制，其他平台用 1024。 */
export function formatStorageBytes(bytes: number, base: 1000 | 1024 = 1000): string {
  const value = Math.max(0, Number(bytes) || 0);
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / base;
  let unit = 0;
  while (size >= base && unit < units.length - 1) {
    size /= base;
    unit += 1;
  }
  if (unit === 0) return `${value === 0 ? 0 : Math.max(1, Math.round(size))} KB`;
  const digits = size < 10 ? 1 : 0;
  return `${size.toFixed(digits).replace(/\.0$/, "")} ${units[unit]}`;
}

export const activeMeetings = (report: StorageReport) => report.meetings.filter((meeting) => !meeting.deletedAt);
export const deletedMeetings = (report: StorageReport) => report.meetings.filter((meeting) => Boolean(meeting.deletedAt));

/** 有录音文件的会议，默认按体积从大到小。 */
export function meetingsWithAudio(report: StorageReport, order: "size" | "date" = "size"): StorageMeetingUsage[] {
  const items = activeMeetings(report).filter((meeting) => meeting.audioBytes > 0);
  return items.sort(order === "size"
    ? (left, right) => right.audioBytes - left.audioBytes
    : (left, right) => Date.parse(left.scheduledAt) - Date.parse(right.scheduledAt));
}

export function storageCategories(report: StorageReport): StorageCategory[] {
  const sum = (items: Array<{ audioBytes?: number; sizeBytes?: number }>) =>
    items.reduce((total, item) => total + (item.audioBytes ?? item.sizeBytes ?? 0), 0);
  const pages = (items: StorageMeetingUsage[]) => items.reduce((total, item) => total + (item.pageBytes ?? 0), 0);
  const bytes: Record<StorageCategoryKey, number> = {
    recordings: sum(activeMeetings(report)),
    screens: pages(activeMeetings(report)),
    models: sum(report.models),
    deleted: sum(deletedMeetings(report)) + pages(deletedMeetings(report)),
    text: report.databaseBytes,
    cache: sum(report.cache.parts)
  };
  return (Object.keys(STORAGE_CATEGORY_LABELS) as StorageCategoryKey[]).map((key) => ({
    key,
    label: STORAGE_CATEGORY_LABELS[key],
    bytes: bytes[key]
  }));
}

/**
 * 容量条各段宽度（百分比）。非零类别至少占 0.8%，保证再小也看得见；
 * 总和归一到 100，不让最后一段溢出。
 */
export function storageBarSegments(categories: StorageCategory[]): Array<StorageCategory & { percent: number }> {
  const total = categories.reduce((sum, item) => sum + item.bytes, 0);
  if (total <= 0) return categories.map((item) => ({ ...item, percent: 0 }));
  const raw = categories.map((item) => (item.bytes > 0 ? Math.max(0.8, (item.bytes / total) * 100) : 0));
  const scale = 100 / raw.reduce((sum, value) => sum + value, 0);
  return categories.map((item, index) => ({ ...item, percent: raw[index] * scale }));
}

/** 在本地报告上抹掉已清理的部分，让界面先于重新统计给出反馈。 */
export function applyCleanup(report: StorageReport, change:
  | { kind: "meeting-audio"; meetingIds: string[] }
  | { kind: "purge"; meetingIds: string[] | null }
  | { kind: "restore"; meetingId: string }
  | { kind: "cache" }
  | { kind: "model"; path: string }
  | { kind: "ollama"; name: string }
): StorageReport {
  switch (change.kind) {
    case "meeting-audio":
      return { ...report, meetings: report.meetings.map((meeting) => (change.meetingIds.includes(meeting.id) ? { ...meeting, audioBytes: 0 } : meeting)) };
    case "purge":
      return { ...report, meetings: report.meetings.filter((meeting) => !meeting.deletedAt || (change.meetingIds !== null && !change.meetingIds.includes(meeting.id))) };
    case "restore":
      return { ...report, meetings: report.meetings.map((meeting) => (meeting.id === change.meetingId ? { ...meeting, deletedAt: undefined } : meeting)) };
    case "cache":
      return { ...report, cache: { ...report.cache, parts: report.cache.parts.map((part) => ({ ...part, sizeBytes: 0 })) } };
    case "model":
      return { ...report, models: report.models.filter((model) => model.path !== change.path) };
    case "ollama":
      return { ...report, ollama: report.ollama.filter((model) => model.name !== change.name) };
  }
}
