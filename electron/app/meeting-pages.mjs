/**
 * 会议画面的保存与分页：收到一张图 → 本机认字 → 判断是哪一页 → 落盘入库。
 * 图片放在会议自己的目录里，随会议一起移到废纸篓；同一场会议的图按到达顺序逐张处理。
 */
import { app } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { nativeImage } from "electron";
import { deleteMeetingPage, listMeetingPages, loadMeeting, loadMeetingPage, saveMeetingPage } from "../database.mjs";
import { convertPhoto, recognizeImageText } from "../services/screen-text.mjs";
import { extendPageSpans, layoutPageText, matchScreenPage, SCREEN_PAGE_LIMIT } from "../../shared/screen-pages.mjs";

const PHOTO_EDGE = 1920;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

/** 每场会议正在展示的是哪一页，以及上一张图的指纹（完全相同就不用再认字）。 */
const showing = new Map();
const queues = new Map();

export const pagesDirectory = (meetingId) => path.join(app.getPath("userData"), "meetings", meetingId, "pages");

/** 给渲染层的样子：文件路径不外露，图片经 minuteflow-media 协议读取。 */
export function toClientPage(page) {
  const { filePath: _filePath, ...rest } = page;
  return { ...rest, url: `minuteflow-media://page/${page.id}?v=${encodeURIComponent(page.updatedAt)}` };
}

function imageKind(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "jpeg";
  if (/^ftyp(?:hei[cxms]|hev[cx]|mif1|msf1)/.test(buffer.toString("latin1", 4, 12))) return "heic";
  return null;
}

/** 开始或结束收录时调用：新一轮收录不沿用上一轮「正在展示」的页。 */
export function resetShownPage(meetingId) {
  showing.delete(meetingId);
}

export function addMeetingPage(input) {
  const previous = queues.get(input.meetingId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => storePage(input));
  queues.set(input.meetingId, next);
  const settle = () => { if (queues.get(input.meetingId) === next) queues.delete(input.meetingId); };
  next.then(settle, settle);
  return next;
}

async function storePage({ meetingId, source, image, startMs, seenMs }) {
  const meeting = loadMeeting(meetingId);
  if (!meeting || meeting.deletedAt) throw new Error("这场会议已不在会议库中。");
  const buffer = Buffer.from(image instanceof ArrayBuffer ? new Uint8Array(image) : new Uint8Array(image.buffer, image.byteOffset, image.byteLength));
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) throw new Error("这张图片太大或已损坏。");
  const kind = imageKind(buffer);
  if (!kind) throw new Error("这张图片无法读取，请使用 JPEG、PNG 或 HEIC。");

  const pages = listMeetingPages(meetingId);
  const shown = showing.get(meetingId);
  const current = pages.find((page) => page.id === shown?.pageId);
  const hash = createHash("sha1").update(buffer).digest("base64");
  const touch = (page) => saveMeetingPage({ ...page, spans: extendPageSpans(page.spans, startMs, seenMs) });
  if (source !== "photo" && current && shown.hash === hash) return { outcome: "same", page: toClientPage(touch(current)) };

  const directory = pagesDirectory(meetingId);
  await mkdir(directory, { recursive: true });
  const draft = path.join(directory, `.${randomUUID()}.jpg`);
  try {
    let size;
    if (kind === "heic") {
      const original = `${draft}.heic`;
      await writeFile(original, buffer);
      size = await convertPhoto(original, draft, PHOTO_EDGE).finally(() => unlink(original).catch(() => {}));
    } else {
      size = nativeImage.createFromBuffer(buffer).getSize();
      if (!size.width || !size.height) throw new Error("这张图片无法读取。");
      await writeFile(draft, buffer);
    }

    let boxes = null;
    try {
      boxes = await recognizeImageText(draft);
    } catch (error) {
      // 自动收录靠文字分页，认不出就放弃这一张；手动截图和照片先把图留下。
      if (source === "screen") throw error;
      console.error("画面认字失败：", error);
    }
    if (source === "screen" && !boxes) return { outcome: "empty" };
    boxes ??= [];

    const match = source === "photo" ? { outcome: "new" } : matchScreenPage(pages.filter((page) => page.source !== "photo"), current, boxes);
    const matched = match.pageId ? pages.find((page) => page.id === match.pageId) : null;
    if (match.outcome === "empty" && source === "screen") return { outcome: "empty" };
    if (matched && match.outcome !== "continued") {
      showing.set(meetingId, { pageId: matched.id, hash });
      return { outcome: match.outcome, page: toClientPage(touch(matched)) };
    }
    if (!matched && source === "screen" && pages.filter((page) => page.source === "screen").length >= SCREEN_PAGE_LIMIT) return { outcome: "limit" };

    const id = matched?.id ?? randomUUID();
    const filePath = path.join(directory, `${id}.jpg`);
    await rename(draft, filePath);
    // 认字和写盘期间会议可能已被删除：外键会拒绝写入，图片一并收走。
    let page;
    try {
      page = saveMeetingPage({
        id,
        meetingId,
        source: matched?.source ?? source,
        filePath,
        width: size.width,
        height: size.height,
        startMs: matched?.startMs ?? startMs,
        spans: extendPageSpans(matched?.spans, startMs, seenMs),
        text: layoutPageText(boxes),
        boxes
      });
    } catch (error) {
      await unlink(filePath).catch(() => {});
      throw error;
    }
    if (source !== "photo") showing.set(meetingId, { pageId: id, hash });
    return { outcome: matched ? "continued" : "new", page: toClientPage(page) };
  } finally {
    await unlink(draft).catch(() => {});
  }
}

export async function removeMeetingPage(id) {
  const page = loadMeetingPage(id);
  if (!page) return;
  await unlink(page.filePath).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  deleteMeetingPage(id);
}
