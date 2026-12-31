/**
 * 存储空间统计与清理的纯逻辑（不依赖 Electron，便于单测）。
 *
 * 磁盘布局（userData 下）：
 *   data/meetings.sqlite(+wal/shm)      会议文字：逐字稿、纪要、笔记、声纹、词表
 *   meetings/<meetingId>/pages/         收录的画面与照片（JPEG）
 *   meetings/<meetingId>/audio/         录音分轨、线上会议回放混音、导入原件与播放副本
 *   models/whisper/                     Whisper 单文件模型 + 说话人分离/声纹 ONNX
 *   models/asr/<catalogId>/             SenseVoice / Paraformer 等多文件模型
 *   updates/<version>/                  已下载的更新包
 * 另有系统临时目录里精修/补转/分离等流程留下的残留文件，以及 Electron 日志目录。
 *
 * 所有体积统计都走异步 fs，按有限并发遍历，不阻塞主进程事件循环；符号链接只计链接本身。
 */
import diarizationModels from "../../shared/diarization-models.json" with { type: "json" };
import localAsrModels from "../../shared/local-asr-models.json" with { type: "json" };
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

/** 有限并发 map：遍历上百场会议目录时不一次性打开过多文件句柄。 */
export async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** 文件或目录的总字节数；不存在返回 0，目录递归累加，不跟随符号链接。 */
export async function pathSize(target) {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EACCES" || error?.code === "EPERM") return 0;
    throw error;
  }
  if (!info.isDirectory()) return info.size;
  let entries;
  try {
    entries = await readdir(target);
  } catch {
    return 0;
  }
  const sizes = await mapLimit(entries, 16, (name) => pathSize(path.join(target, name)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** 目录下的直接子项（不存在返回空数组）。 */
export async function listEntries(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
}

/** child 是否位于 parent 之内（不含 parent 本身）；清理前用它兜底，绝不越界删除。 */
export function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * MinuteFlow 在系统临时目录里留下的文件名：只认得出自本应用的命名，
 * 临时目录与其他应用共用，宁可漏掉也不能误删别人的文件。
 */
const TEMP_LEFTOVER_PATTERNS = [
  /^minuteflow-(?:refine|backfill|retranscribe)-/,
  /^mf-speech-/,
  new RegExp(`^${UUID}-(?:enhance|enhanced|live|live-asr|diarization)\\.[a-z0-9]+$`, "i")
];

/** 临时残留至少放置这么久才清理：正在进行的精修/分离写的临时文件一定比这新。 */
export const TEMP_LEFTOVER_MIN_AGE_MS = 6 * 60 * 60 * 1000;

export function isTempLeftoverName(name) {
  return TEMP_LEFTOVER_PATTERNS.some((pattern) => pattern.test(name));
}

/** 会议音频目录里导入流程的切块残留（正常结束会删，崩溃或强退时留下）。 */
export function isImportChunkLeftover(name) {
  return new RegExp(`^transcription-${UUID}$`, "i").test(name);
}

const diarizationByFile = new Map(diarizationModels.map((model) => [model.fileName, model]));
const asrById = new Map(localAsrModels.map((model) => [model.id, model]));
const WHISPER_EXTENSIONS = new Set([".bin", ".gguf", ".pt"]);

/**
 * 列出应用托管目录里的全部本地模型（含未完成的 .download 残留）。
 * @param {{ whisperDirectory: string, asrDirectory: string, whisperNames?: Map<string,string> }} options
 *   whisperNames：文件名 → 展示名（来自下载目录的预设名）
 * @returns {Promise<Array<{path:string,name:string,kind:"whisper"|"asr"|"diarization"|"partial"|"other",sizeBytes:number}>>}
 */
export async function collectLocalModels({ whisperDirectory, asrDirectory, whisperNames = new Map() }) {
  const [whisperEntries, asrEntries] = await Promise.all([listEntries(whisperDirectory), listEntries(asrDirectory)]);
  const files = whisperEntries.map(async (entry) => {
    const file = path.join(whisperDirectory, entry.name);
    const sizeBytes = await pathSize(file);
    if (entry.name.endsWith(".download")) return { path: file, name: entry.name.replace(/\.download$/, ""), kind: "partial", sizeBytes };
    const diarization = diarizationByFile.get(entry.name);
    if (diarization) return { path: file, name: diarization.name, kind: "diarization", sizeBytes };
    if (entry.isFile() && WHISPER_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      return { path: file, name: whisperNames.get(entry.name) ?? entry.name, kind: "whisper", sizeBytes };
    }
    return { path: file, name: entry.name, kind: "other", sizeBytes };
  });
  const bundles = asrEntries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const directory = path.join(asrDirectory, entry.name);
    const sizeBytes = await pathSize(directory);
    const preset = asrById.get(entry.name);
    return { path: directory, name: preset?.name ?? entry.name, kind: preset ? "asr" : "other", sizeBytes };
  });
  const models = await Promise.all([...files, ...bundles]);
  return models
    .filter((model) => model.sizeBytes > 0 || model.kind === "partial")
    .sort((left, right) => right.sizeBytes - left.sizeBytes);
}

/**
 * 模型正被谁使用：任意已保存配置的选项里引用了这个路径（转录 modelPath、
 * 说话人分离 segmentationModelPath / embeddingModelPath 等），或它是会后精修选中的模型。
 * @param {string} modelPath 模型文件或 bundle 目录
 * @param {{ profiles: Array<{name:string, options?:Record<string,unknown>}>, refineModelPath?: string|null, identity?: (file:string)=>string }} context
 * @returns {string[]} 使用方名称（空数组即未使用）
 */
export function modelUsage(modelPath, { profiles, refineModelPath = null, identity = (file) => path.resolve(file) }) {
  const target = identity(modelPath);
  const users = [];
  for (const profile of profiles) {
    const referenced = Object.values(profile.options ?? {}).some((value) => (
      typeof value === "string" && path.isAbsolute(value) && identity(value) === target
    ));
    if (referenced) users.push(profile.name);
  }
  if (refineModelPath && identity(refineModelPath) === target) users.push("会后精修");
  return Array.from(new Set(users));
}

/** Ollama 模型被哪些 AI 总结配置使用（按模型名匹配，兼容省略 :latest）。 */
export function ollamaModelUsage(modelName, profiles) {
  const normalize = (name) => String(name ?? "").replace(/:latest$/, "");
  const target = normalize(modelName);
  return profiles
    .filter((profile) => profile.transport === "ollama" && normalize(profile.model) === target)
    .map((profile) => profile.name);
}

/** 只允许删本机 Ollama 的模型：远端 Ollama 服务器上的模型可能属于别人。 */
export function isLoopbackUrl(value) {
  try {
    const { hostname } = new URL(value);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  } catch {
    return false;
  }
}

/** 移到废纸篓时用的可读名称：去掉路径分隔符等非法字符，避免废纸篓里一堆 UUID / audio。 */
export function trashDisplayName(title, suffix) {
  const cleaned = String(title ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return `${cleaned || "未命名会议"}${suffix}`;
}

/**
 * 汇总一场会议在磁盘上的音频占用。
 * @param {string} meetingsRoot userData/meetings
 * @param {Array<{id:string,title:string,scheduledAt:string,status:string,deletedAt?:string,textBytes:number}>} rows
 * @returns {Promise<{ meetings: object[], orphans: Array<{path:string,sizeBytes:number}>, chunkLeftovers: Array<{path:string,sizeBytes:number}> }>}
 */
export async function collectMeetingUsage(meetingsRoot, rows) {
  const known = new Map(rows.map((row) => [row.id, row]));
  const entries = (await listEntries(meetingsRoot)).filter((entry) => entry.isDirectory());
  const orphans = [];
  const chunkLeftovers = [];
  const audioBytes = new Map();
  const pageBytes = new Map();
  await mapLimit(entries, 8, async (entry) => {
    const directory = path.join(meetingsRoot, entry.name);
    if (!known.has(entry.name)) {
      orphans.push({ path: directory, sizeBytes: await pathSize(directory) });
      return;
    }
    const audioDirectory = path.join(directory, "audio");
    let total = 0;
    for (const child of await listEntries(audioDirectory)) {
      const childPath = path.join(audioDirectory, child.name);
      const size = await pathSize(childPath);
      if (child.isDirectory() && isImportChunkLeftover(child.name)) chunkLeftovers.push({ path: childPath, sizeBytes: size, meetingId: entry.name });
      else total += size;
    }
    audioBytes.set(entry.name, total);
    pageBytes.set(entry.name, await pathSize(path.join(directory, "pages")));
  });
  const meetings = rows.map((row) => ({ ...row, audioBytes: audioBytes.get(row.id) ?? 0, pageBytes: pageBytes.get(row.id) ?? 0 }));
  return { meetings, orphans, chunkLeftovers };
}

/** 临时目录里属于本应用且足够旧的残留文件。 */
export async function collectTempLeftovers(tempDirectory, now = Date.now()) {
  const found = [];
  for (const entry of await listEntries(tempDirectory)) {
    if (!isTempLeftoverName(entry.name)) continue;
    const file = path.join(tempDirectory, entry.name);
    const info = await lstat(file).catch(() => null);
    if (!info || now - info.mtimeMs < TEMP_LEFTOVER_MIN_AGE_MS) continue;
    found.push({ path: file, sizeBytes: await pathSize(file) });
  }
  return found;
}

/** 已安装或作废的更新包目录（保留待安装版本与正在下载的版本）。 */
export async function collectStaleUpdates(updatesDirectory, keepVersions) {
  const keep = new Set(keepVersions.filter(Boolean));
  const found = [];
  for (const entry of await listEntries(updatesDirectory)) {
    if (keep.has(entry.name)) continue;
    const directory = path.join(updatesDirectory, entry.name);
    found.push({ path: directory, sizeBytes: await pathSize(directory) });
  }
  return found;
}

export const sumBytes = (items) => items.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
