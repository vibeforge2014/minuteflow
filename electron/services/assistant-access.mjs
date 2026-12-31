/**
 * 外部助手（Claude、Codex 等）能读哪些会议，以及读过什么的记录。
 *
 * 授权单独存一个文件，不放进偏好设置：读会议的是另一个进程，每次查询前都重新读它，
 * 在设置里一关，正在连着的助手立刻就读不到了。
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** 没归进任何主题的会议。 */
export const UNFILED_TOPIC = "unfiled";

const MAX_READS = 200;

export function normalizeAccess(raw) {
  const topicIds = [...new Set((Array.isArray(raw?.topicIds) ? raw.topicIds : []).filter((id) => typeof id === "string" && id))].slice(0, 500);
  return { enabled: raw?.enabled === true, topicIds };
}

/** 只留下允许读的主题和会议；没选的在这里就不存在，查不到也打不开。 */
export function limitLibrary(store, access) {
  const allowed = new Set(access.topicIds);
  const inScope = (meeting) => Boolean(meeting) && !meeting.deletedAt && allowed.has(meeting.topicId || UNFILED_TOPIC);
  const load = (id) => {
    const meeting = store.load(id);
    return inScope(meeting) ? meeting : null;
  };
  return {
    topics: () => store.topics().filter((topic) => allowed.has(topic.id)),
    catalog: () => store.catalog().filter(inScope),
    load,
    pages: (id) => (load(id) ? store.pages?.(id) ?? [] : []),
    match: (term) => {
      const ids = new Set(store.catalog().filter(inScope).map((meeting) => meeting.id));
      return store.match(term).filter((hit) => ids.has(hit.id));
    }
  };
}

const readJson = async (file) => JSON.parse(await readFile(file, "utf8").catch(() => "null"));

/** 文件缺失或写坏了都按没有授权处理。 */
export async function loadAccess(file) {
  return normalizeAccess(await readJson(file).catch(() => null));
}

export async function saveAccess(file, access) {
  const value = normalizeAccess(access);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return value;
}

/* ---------------- 读过什么 ---------------- */

const CLIENTS = [[/^claude-code/i, "Claude Code"], [/^claude/i, "Claude"], [/^codex/i, "Codex"]];

/** 助手自报的名字，只用来显示。 */
export function clientLabel(name) {
  const text = String(name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return CLIENTS.find(([pattern]) => pattern.test(text))?.[1] ?? (text.slice(0, 40) || "外部助手");
}

/** 每读一场会记一行，只记编号，不记内容。 */
export async function recordReads(file, meetingIds, client, at = new Date()) {
  if (!meetingIds.length) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, meetingIds.map((meetingId) => `${JSON.stringify({ meetingId, client, at: at.toISOString() })}\n`).join(""), { encoding: "utf8", mode: 0o600 });
}

/** 最近读过的会议，新的在前；同一个助手反复读同一场只留最近一次。文件太长时顺手截短。 */
export async function listReads(file, limit = 20) {
  const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
  if (lines.length > MAX_READS * 5) await writeFile(file, `${lines.slice(-MAX_READS).join("\n")}\n`, "utf8").catch(() => {});
  const seen = new Set();
  return lines.slice(-MAX_READS).reverse().flatMap((line) => {
    try {
      const { meetingId, client, at } = JSON.parse(line);
      const key = `${client}\n${meetingId}`;
      if (typeof meetingId !== "string" || Number.isNaN(Date.parse(at)) || seen.has(key)) return [];
      seen.add(key);
      return [{ meetingId, client: clientLabel(client), at }];
    } catch {
      return [];
    }
  }).slice(0, limit);
}
