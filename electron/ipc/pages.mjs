/** 收录画面：窗口列表、收录开关、画面的增删查。图片和认字都在本机完成，只有用户发起的读图会把图片发出去。 */
import { BrowserWindow, desktopCapturer, systemPreferences } from "electron";
import { readFile } from "node:fs/promises";
import { imageInputFingerprint, imageInputStatus } from "../../shared/image-input.mjs";
import { libraryConsentKey } from "../../shared/meeting-chat.mjs";
import { normalizePageReading } from "../../shared/meeting-pages.mjs";
import { listMeetingPages, listModelProfiles, loadMeeting, loadMeetingPage, saveMeetingPage, saveModelProfile, searchMeetingPages } from "../database.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { readPageImage, testImageInput } from "../services/page-reading.mjs";
import { readSecret } from "../services/secrets.mjs";
import { loadPreferences } from "../app/preferences.mjs";
import { addMeetingPage, removeMeetingPage, resetShownPage, toClientPage } from "../app/meeting-pages.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";
import { screenTextAvailable, warmScreenText } from "../services/screen-text.mjs";

/** 进行中的读图请求，键为画面 id。 */
const activeReadings = new Map();

function findImageProfile(profileId) {
  const profile = listModelProfiles().find((item) => item.id === profileId && item.kind === "llm");
  if (!profile) throw new Error("没有找到这个模型，请重新选择。");
  return profile;
}
const keyOf = (profile) => (profile.transport === "ollama" ? "" : readSecret(profile.secretId));

export function registerPagesIpc() {
  trustedHandle("pages:list", (_event, meetingId) => {
    assertUuid(meetingId, "会议标识");
    return listMeetingPages(meetingId).map(toClientPage);
  });

  // 先看权限再列窗口：没有授权时列窗口会让系统弹出授权框，录音中绝不能发生。
  trustedHandle("pages:sources", async () => {
    const textRecognition = screenTextAvailable();
    if (!["darwin", "win32"].includes(process.platform)) return { status: "unsupported", textRecognition, windows: [] };
    if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      return { status: "denied", textRecognition, windows: [] };
    }
    const own = new Set(BrowserWindow.getAllWindows().map((window) => window.getMediaSourceId()));
    const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 320, height: 200 }, fetchWindowIcons: true });
    return {
      status: "ready",
      textRecognition,
      windows: sources
        .filter((source) => !own.has(source.id) && source.name.trim() && !source.thumbnail.isEmpty())
        .map((source) => ({
          id: source.id,
          name: source.name.trim(),
          thumbnail: source.thumbnail.toDataURL(),
          ...(source.appIcon && !source.appIcon.isEmpty() ? { icon: source.appIcon.resize({ width: 32 }).toDataURL() } : {})
        }))
    };
  });

  trustedHandle("pages:capture", (event, meetingId, active) => {
    assertUuid(meetingId, "会议标识");
    resetShownPage(meetingId);
    // 投屏时 MinuteFlow 往往被完全挡住，系统会把后台页面的定时器降到每分钟一次。
    event.sender.setBackgroundThrottling(!active);
    if (active) void warmScreenText().catch((error) => console.error("画面认字预热失败：", error));
  });

  trustedHandle("pages:add", (_event, input) => {
    assertUuid(input.meetingId, "会议标识");
    return addMeetingPage(input);
  });

  trustedHandle("pages:delete", (_event, pageId) => {
    assertUuid(pageId, "画面标识");
    return removeMeetingPage(pageId);
  });

  // 图片只在用户点名这一页、且同意过发给这个服务时才离开本机；界面和这里各查一次。
  trustedHandle("pages:read-image", async (_event, pageId, profileId) => {
    assertUuid(pageId, "画面标识");
    await requireLicense();
    const page = loadMeetingPage(pageId);
    const meeting = page && loadMeeting(page.meetingId);
    if (!meeting || meeting.deletedAt) throw new Error("这一页画面已经删除。");
    const profile = findImageProfile(profileId);
    if (imageInputStatus(profile) !== "ready") throw new Error("还没有确认这个模型能看图，请先用示例图测试。");
    const consentKey = libraryConsentKey(profile);
    if (consentKey && !(await loadPreferences()).imageReadingConsent?.includes(consentKey)) {
      throw new Error("还没有同意把图片发给这个服务。");
    }
    activeReadings.get(pageId)?.abort();
    const controller = new AbortController();
    activeReadings.set(pageId, controller);
    try {
      const reading = await readPageImage(profile, keyOf(profile), {
        title: meeting.title, page, transcript: meeting.transcript, image: await readFile(page.filePath), signal: controller.signal
      });
      controller.signal.throwIfAborted();
      const latest = loadMeetingPage(pageId);
      if (!latest) throw new Error("这一页画面已经删除。");
      // 读图期间这一页可能又补全了几行：按最新的文字重新核对。
      const checked = latest.text === page.text ? reading : { ...normalizePageReading(reading, latest.text), model: reading.model, readAt: reading.readAt };
      return toClientPage(saveMeetingPage({ ...latest, reading: checked }));
    } finally {
      if (activeReadings.get(pageId) === controller) activeReadings.delete(pageId);
    }
  });

  trustedHandle("pages:cancel-reading", (_event, pageId) => {
    activeReadings.get(pageId)?.abort();
  });

  // 只发内置样图，不含会议内容，所以不需要同意。
  trustedHandle("pages:test-image-input", async (_event, profileId) => {
    await requireLicense();
    const profile = findImageProfile(profileId);
    if (imageInputStatus(profile) === "unsupported") throw new Error("这个模型只收文字，请换一个能看图的模型。");
    await testImageInput(profile, keyOf(profile));
    const latest = findImageProfile(profileId);
    if (imageInputFingerprint(latest) !== imageInputFingerprint(profile)) throw new Error("测试期间模型配置改动过，请重新测试。");
    return saveModelProfile({ ...latest, options: { ...latest.options, imageInputVerifiedFingerprint: imageInputFingerprint(latest) } });
  });

  trustedHandle("pages:search", (_event, query) => searchMeetingPages(query));
}
