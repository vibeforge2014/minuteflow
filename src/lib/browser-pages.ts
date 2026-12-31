/**
 * 浏览器预览的画面收录：不碰真实屏幕，用示例幻灯片走同一套分页与合并逻辑，只存在内存里。
 */
import type { AddPageInput, AddPageResult, MeetingAPI, MeetingPage } from "../types";
import { demoDeck, demoPages, drawSlide, slideUrl } from "../data/demo-pages";
import { api } from "./api";
import { imageInputFingerprint } from "../../shared/image-input.mjs";
import { normalizePageReading } from "../../shared/meeting-pages.mjs";
import { extendPageSpans, layoutPageText, matchScreenPage } from "../../shared/screen-pages.mjs";
import { pageSearchSnippet, parseSearchTerms } from "../../shared/meeting-search.mjs";

const SLIDE_MS = 9_000;
let pages: MeetingPage[] | null = null;
const all = () => (pages ??= demoPages());
const shown = new Map<string, string>();
/** 示例画面正在播放哪一页；没有在播放时，加进来的是用户自己的图片，预览里认不了字。 */
let playing: { startedAt: number } | null = null;
const currentSlide = () => (playing ? demoDeck[Math.floor((performance.now() - playing.startedAt) / SLIDE_MS) % demoDeck.length] : null);

/** 示例窗口的画面流：代替桌面版对真实窗口的采集。 */
export async function openDemoStream(): Promise<MediaStream> {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const context = canvas.getContext("2d")!;
  const images = await Promise.all(demoDeck.map(async (slide) => {
    const image = new Image();
    image.src = slideUrl(drawSlide(slide).svg);
    await image.decode();
    return image;
  }));
  playing = { startedAt: performance.now() };
  const draw = () => context.drawImage(images[demoDeck.indexOf(currentSlide() ?? demoDeck[0])], 0, 0);
  draw();
  const stream = canvas.captureStream(4);
  const timer = window.setInterval(draw, 250);
  const [track] = stream.getVideoTracks();
  const stop = track.stop.bind(track);
  track.stop = () => { window.clearInterval(timer); playing = null; stop(); };
  return stream;
}

/** 网页版的安全策略只放行 data 图片，所以不用 blob 地址。 */
const toUrl = (image: ArrayBuffer) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error("无法读取这张图片。"));
  reader.readAsDataURL(new Blob([image], { type: "image/jpeg" }));
});

export const pagesOfMeeting = (meetingId: string) => all().filter((page) => page.meetingId === meetingId);

export const browserPages: MeetingAPI["pages"] = {
  async list(meetingId) {
    return all().filter((page) => page.meetingId === meetingId);
  },
  async sources() {
    const thumbnail = (index: number) => slideUrl(drawSlide(demoDeck[index]).svg);
    return {
      status: "ready",
      textRecognition: true,
      windows: [
        { id: "demo:deck", name: "移动端体验复盘.pptx", thumbnail: thumbnail(0) },
        { id: "demo:plan", name: "灰度计划 - 飞书文档", thumbnail: thumbnail(2) },
        { id: "demo:board", name: "登录异常看板 - Chrome", thumbnail: thumbnail(3) }
      ]
    };
  },
  async capture(meetingId) {
    shown.delete(meetingId);
  },
  async add({ meetingId, source, image, startMs, seenMs }: AddPageInput): Promise<AddPageResult> {
    const slide = source === "photo" ? null : currentSlide();
    const boxes = slide ? drawSlide(slide).boxes : [];
    const url = await toUrl(image);
    const mine = all().filter((page) => page.meetingId === meetingId);
    const current = mine.find((page) => page.id === shown.get(meetingId));
    const match = slide ? matchScreenPage(mine.filter((page) => page.source !== "photo"), current, boxes) : { outcome: "new" as const };
    if (match.outcome === "empty") return { outcome: "empty" };
    const matched = mine.find((page) => page.id === ("pageId" in match ? match.pageId : undefined));
    const now = new Date().toISOString();
    const spans = extendPageSpans(matched?.spans, startMs, seenMs);
    const page: MeetingPage = matched && match.outcome !== "continued"
      ? { ...matched, spans }
      : {
          id: matched?.id ?? crypto.randomUUID(), meetingId, source: matched?.source ?? source, startMs: matched?.startMs ?? startMs, spans,
          width: 1280, height: 720, text: layoutPageText(boxes), boxes, url, createdAt: matched?.createdAt ?? now, updatedAt: now
        };
    pages = matched ? all().map((item) => (item.id === page.id ? page : item)) : [...all(), page];
    if (source !== "photo") shown.set(meetingId, page.id);
    return { outcome: match.outcome, page };
  },
  // 预览不发任何请求：手写页给一份示例结果，其余页把已有的文字整理成条目。
  async readImage(pageId) {
    await new Promise((resolve) => window.setTimeout(resolve, 900));
    const page = all().find((item) => item.id === pageId);
    if (!page) throw new Error("这一页画面已经删除。");
    const [title = "示例图片", ...rows] = page.text.split("\n");
    const raw = page.reading ?? { kind: page.source === "photo" ? "photo" : "chart", title, facts: rows.length ? rows.map((row) => row.replaceAll(" | ", "：")) : ["预览模式没有真的读图"] };
    const next: MeetingPage = {
      ...page, reading: { ...normalizePageReading(raw, page.text), model: "示例", readAt: new Date().toISOString() }, updatedAt: new Date().toISOString()
    };
    pages = all().map((item) => (item.id === pageId ? next : item));
    return next;
  },
  async cancelReading() {},
  async testImageInput(profileId) {
    const profile = (await api.models.list()).find((item) => item.id === profileId);
    if (!profile) throw new Error("没有找到这个模型，请重新选择。");
    return api.models.save({ ...profile, options: { ...profile.options, imageInputVerifiedFingerprint: imageInputFingerprint(profile) } });
  },
  async delete(pageId) {
    pages = all().filter((page) => page.id !== pageId);
  },
  async search(query) {
    const terms = parseSearchTerms(query);
    const hits = new Map<string, { meetingId: string; pageId: string; startMs: number; text: string }>();
    for (const page of all()) {
      const text = terms.length && !hits.has(page.meetingId) ? pageSearchSnippet(page, terms) : "";
      if (text) hits.set(page.meetingId, { meetingId: page.meetingId, pageId: page.id, startMs: page.startMs, text });
    }
    return [...hits.values()];
  }
};
