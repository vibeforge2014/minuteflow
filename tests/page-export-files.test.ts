import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ filePath: "" }));
vi.mock("electron", () => ({
  BrowserWindow: class {},
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target.filePath }) }
}));
const { exportMeeting } = await import("../electron/services/exports.mjs");

let root = "";
let stored: object[] = [];
// 一张 1×1 的 JPEG，足够让 Word 与压缩包带上真实字节。
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=", "base64");
const meeting = {
  id: "m", title: "季度复盘", scheduledAt: "2026-12-23", participants: ["我"], durationSeconds: 60, goals: [], notes: [], transcript: [],
  summary: { keyPoints: ["降到 1.7 秒"], actionItems: [], decisions: [], pageEvidence: [{ text: "降到 1.7 秒", pageId: "page:a" }] }
};

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mf-page-export-"));
  await mkdir(path.join(root, "pages"));
  stored = await Promise.all(["a", "b"].map(async (id, index) => {
    const filePath = path.join(root, "pages", `${id}.jpg`);
    await writeFile(filePath, jpeg);
    return { id, meetingId: "m", source: "screen", startMs: index * 60_000, spans: [], width: 1920, height: 1080, text: id === "a" ? "首屏加载" : "没人引用", boxes: [], filePath, createdAt: "", updatedAt: "" };
  }));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const save = async (format: string, name: string, options: object) => {
  target.filePath = path.join(root, name);
  await exportMeeting(meeting, format, null, [], options, stored);
  return target.filePath;
};

it("Word 里带上被引用的那一页，不勾选就不带", async () => {
  const media = async (includePages: boolean) => {
    const zip = await JSZip.loadAsync(await readFile(await save("docx", "a.docx", { scope: "summary", includePages })));
    return Object.keys(zip.files).filter((name) => /^word\/media\/.+\.jpg$/.test(name)).length;
  };
  expect(await media(true)).toBe(1);
  expect(await media(false)).toBe(0);
});

it("Markdown 把图片放进同名文件夹，链接指向实际写出的文件", async () => {
  const text = await readFile(await save("md", "复盘 终稿.md", { scope: "summary", includePages: true }), "utf8");
  expect(text).toContain("(<复盘 终稿-画面/P1.jpg>)");
  expect(await readdir(path.join(root, "复盘 终稿-画面"))).toEqual(["P1.jpg"]);
});

it("完整备份带上全部画面和识别文字，不写出本机路径", async () => {
  const zip = await JSZip.loadAsync(await readFile(await save("zip", "a.zip", {})));
  expect(Object.keys(zip.files)).toEqual(expect.arrayContaining(["画面/P1.jpg", "画面/P2.jpg"]));
  const json = await zip.file("季度复盘.json")!.async("string");
  expect(JSON.parse(json).pages.map((page: { text: string }) => page.text)).toEqual(["首屏加载", "没人引用"]);
  expect(json).not.toContain(root);
});
