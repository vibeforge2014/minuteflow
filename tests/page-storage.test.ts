import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const tempDir = path.join(os.tmpdir(), `mf-pages-test-${process.pid}-${Date.now()}`);
mkdirSync(path.join(tempDir, "data"), { recursive: true });
vi.mock("electron", () => ({
  app: { getPath: () => tempDir },
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 1920, height: 1080 }) }) }
}));
/** 假的认字：图片内容就是文字，一行一个框。 */
let recognize: (text: string) => string[] | null = (text) => text.split("\n");
vi.mock("../electron/services/screen-text.mjs", () => ({
  recognizeImageText: async (file: string) => recognize(readFileSync(file).subarray(2).toString())
    ?.map((text, index) => ({ text, x: 0.1, y: 0.05 + index * 0.08, w: 0.3, h: index ? 0.03 : 0.06 })) ?? null,
  convertPhoto: async (_from: string, to: string) => { writeFileSync(to, "converted"); return { width: 1440, height: 1920 }; }
}));

const { createMeeting, listMeetings, listMeetingPages, loadMeeting, purgeDeletedMeeting, saveMeeting, saveMeetingPage, searchMeetingPages, softDeleteMeeting } = await import("../electron/database.mjs");
const { addMeetingPage, removeMeetingPage, resetShownPage } = await import("../electron/app/meeting-pages.mjs");

const jpeg = (text: string) => { const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(text)]); return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer; };
const renewal = ["三季度续约情况", "整体续约率 82%", "华东大区 91%", "华南大区 74%", "主要流失原因", "价格调整"].join("\n");
const projects = ["四季度重点项目", "客户成功平台", "数据迁移", "上线时间 11 月", "预算 120 万"].join("\n");
let meetingId = "";
let clock = 0;
/** 用例之间的会议都还在库里，只看这一场搜没搜到。 */
const found = (query: string) => listMeetings(query).some((meeting) => meeting.id === meetingId);
const see = (text: string, source: "screen" | "shot" | "photo" = "screen") => {
  clock += 10_000;
  return addMeetingPage({ meetingId, source, image: jpeg(text), startMs: clock, seenMs: clock + 4_000 });
};

beforeEach(() => {
  recognize = (text) => text.split("\n");
  meetingId = createMeeting({ title: "画面测试" }).id;
  clock = 0;
});
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

describe("画面入库", () => {
  it("翻页、改数字、翻回去：两页，各自的时间段都对", async () => {
    const outcomes = [];
    for (const text of [renewal, renewal, renewal.replace("82%", "79%"), projects, renewal.replace("82%", "79%")]) outcomes.push((await see(text)).outcome);
    expect(outcomes).toEqual(["new", "same", "continued", "new", "back"]);
    const pages = listMeetingPages(meetingId);
    expect(pages.map((page) => page.spans)).toEqual([
      [{ startMs: 10_000, endMs: 34_000 }, { startMs: 50_000, endMs: 54_000 }],
      [{ startMs: 40_000, endMs: 44_000 }]
    ]);
    expect(pages[0].text).toContain("79%");
    expect(readFileSync(pages[0].filePath).toString()).toContain("79%");
  });

  it("地址随内容更新变化，不把文件路径交给界面", async () => {
    const { page } = await see(renewal);
    expect(page?.url).toMatch(/^minuteflow-media:\/\/page\/[0-9a-f-]+\?v=/);
    expect(page).not.toHaveProperty("filePath");
  });

  it("同时送来的几张按顺序处理，不会重复建页", async () => {
    const results = await Promise.all([see(renewal), see(`${renewal}\n竞品替换`), see(`${renewal}\n竞品替换\n负责人周敏`)]);
    expect(results.map((result) => result.outcome)).toEqual(["new", "continued", "continued"]);
    expect(listMeetingPages(meetingId)).toHaveLength(1);
  });

  it("不能认字时：自动收录不留图，手动截图和照片照样保存", async () => {
    recognize = () => null;
    expect((await see(renewal)).outcome).toBe("empty");
    expect((await see(renewal, "shot")).outcome).toBe("new");
    expect((await see(projects, "photo")).outcome).toBe("new");
    expect(listMeetingPages(meetingId).map((page) => page.source)).toEqual(["shot", "photo"]);
  });

  it("手机照片先转格式；认不出的文件给出原因", async () => {
    const heic = Buffer.from("\0\0\0\x18ftypheic0000");
    const added = await addMeetingPage({ meetingId, source: "photo", image: heic.buffer.slice(heic.byteOffset, heic.byteOffset + heic.length) as ArrayBuffer, startMs: 0, seenMs: 0 });
    expect(added.page).toMatchObject({ width: 1440, height: 1920 });
    await expect(addMeetingPage({ meetingId, source: "photo", image: new TextEncoder().encode("GIF89a").buffer as ArrayBuffer, startMs: 0, seenMs: 0 })).rejects.toThrow("无法读取");
  });

  it("换了内容就清掉旧的读图结果", async () => {
    await see(renewal);
    const [stored] = listMeetingPages(meetingId);
    saveMeetingPage({ ...stored, reading: { kind: "chart", title: "续约率", facts: [] } });
    await see(renewal.replace("82%", "79%"));
    expect(listMeetingPages(meetingId)[0].reading).toBeUndefined();
  });

  it("重新开始收录后，同一页仍认得出来", async () => {
    await see(renewal);
    resetShownPage(meetingId);
    expect((await see(renewal)).outcome).toBe("back");
  });
});

describe("搜索与删除", () => {
  it("搜得到只出现在画面上的字，并指出是哪一页；会议再次保存后仍搜得到", async () => {
    await see(projects);
    expect(found("客户成功平台")).toBe(true);
    expect(searchMeetingPages("预算").find((hit) => hit.meetingId === meetingId)).toMatchObject({ startMs: 10_000, text: "预算 120 万" });
    saveMeeting({ ...loadMeeting(meetingId)!, title: "改名后" });
    expect(found("客户成功平台")).toBe(true);
  });

  it("删掉一页后图片和检索都没有了", async () => {
    const { page } = await see(projects);
    const [{ filePath }] = listMeetingPages(meetingId);
    await removeMeetingPage(page!.id);
    expect(existsSync(filePath)).toBe(false);
    expect(found("客户成功平台")).toBe(false);
  });

  it("删除的会议不再接收画面，彻底删除时画面记录一起清掉", async () => {
    await see(projects);
    softDeleteMeeting(meetingId);
    expect(searchMeetingPages("预算").some((hit) => hit.meetingId === meetingId)).toBe(false);
    await expect(see(renewal)).rejects.toThrow("不在会议库");
    purgeDeletedMeeting(meetingId);
    expect(listMeetingPages(meetingId)).toEqual([]);
  });
});
