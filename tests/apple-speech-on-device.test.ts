/**
 * Apple 语音识别的隐私边界：未打开在线识别、系统又不能在本机识别所选语言时，
 * helper 以 on_device_unsupported 退出。这里用假子进程验证服务层文案、参数与导入重试策略。
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn
}));
// helper 是构建产物，测试环境不一定有：只把它的路径视为存在。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: string) => String(target).includes("mf-apple-speech-darwin-universal") || actual.existsSync(target)
  };
});
vi.mock("electron", () => ({ app: { getPath: () => `/tmp/minuteflow-apple-test-${process.pid}` } }));

import { checkAppleSpeech, testAppleSpeech, transcribeWithAppleSpeech } from "../electron/services/apple-speech.mjs";
import { transcribeImportChunk } from "../electron/services/import-queue.mjs";
import { APPLE_ON_DEVICE_UNSUPPORTED, isAppleOnDeviceUnsupported } from "../shared/transcription-options.mjs";

const originalPlatform = process.platform;
const helperReplies = (payload: object, stderr = "") => spawn.mockImplementation(() => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  setImmediate(() => {
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.stdout.emit("data", Buffer.from(JSON.stringify(payload)));
    child.emit("close");
  });
  return child;
});
const helperArgs = (call = 0) => spawn.mock.calls[call][1] as string[];
const UNSUPPORTED = { ok: false, code: "on_device_unsupported", message: "raw" };
const wav = Buffer.from("RIFF");

beforeAll(() => { Object.defineProperty(process, "platform", { value: "darwin" }); });
afterAll(() => { Object.defineProperty(process, "platform", { value: originalPlatform }); });
beforeEach(() => { spawn.mockReset(); });

describe("不能在本机识别所选语言", () => {
  it("给出两条出路，不夹带系统日志，渲染层能认出", async () => {
    helperReplies(UNSUPPORTED, "No Assistant asset for language ja-JP");
    const error = await transcribeWithAppleSpeech({}, wav, "a.wav", "ja", undefined).catch((reason: Error) => reason) as Error & { appleSpeechCode?: string };
    expect(error.appleSpeechCode).toBe("on_device_unsupported");
    expect(error.message).toContain("ja-JP");
    expect(error.message).toContain("使用 Apple 在线识别");
    expect(error.message).toContain("本地 Whisper");
    expect(error.message).not.toContain("Assistant asset");
    expect(isAppleOnDeviceUnsupported(error.message)).toBe(true);
    expect(helperArgs()).not.toContain("--allow-server");
  });

  it("设置页「测试识别」走同一条提示", async () => {
    helperReplies(UNSUPPORTED);
    const fixture = path.join(__dirname, "..", "resources", "fixtures", "apple-speech-test-zh.wav");
    await expect(testAppleSpeech(fixture)).rejects.toThrow("使用 Apple 在线识别");
  });

  it("只有用户打开在线识别才带 --allow-server", async () => {
    helperReplies({ ok: true, text: "こんにちは", segments: [], onDeviceUsed: false });
    await transcribeWithAppleSpeech({}, wav, "a.wav", "ja", undefined, { allowServer: true });
    expect(helperArgs()).toContain("--allow-server");
  });

  it("导入不重试这个错误，其他偶发失败仍重试一次", async () => {
    const run = () => transcribeImportChunk("apple-speech", { options: {} }, wav, 0, "ja", new AbortController().signal, "");
    helperReplies(UNSUPPORTED);
    const error = await run().catch((reason: Error) => reason) as Error & { retryable?: boolean };
    expect(isAppleOnDeviceUnsupported(error.message)).toBe(true);
    // retryable 会让队列进入 waiting_for_network 并自动续跑：这里必须停下等用户处理。
    expect(error.retryable).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(1);

    spawn.mockReset();
    helperReplies({ ok: false, code: "recognition_failed", message: "transient" });
    await expect(run()).rejects.toThrow("transient");
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

describe("现场转写的失败横幅", () => {
  it("完整显示处理办法，不误报成网络或密钥问题", async () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { TranscriptView } = await import("../src/components/TranscriptPanel");
      const html = renderToStaticMarkup(createElement(TranscriptView, {
        meeting: { id: "m1", title: "会议", mode: "offline", status: "recording", participants: [], tags: [], transcript: [], summary: {} } as never,
        stage: "live",
        onChange: () => {},
        transcriptionFailure: { message: `${APPLE_ON_DEVICE_UNSUPPORTED}（ja-JP），音频没有发送。`, consecutive: 1, atMs: 0 }
      } as never));
      expect(html).toContain(`<p>${APPLE_ON_DEVICE_UNSUPPORTED}`);
      expect(html).toContain("打开 Apple 语音识别设置");
      expect(html).toContain("改用本地 Whisper");
      expect(html).not.toContain("网络、密钥或服务额度");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("能力检查", () => {
  it("如实返回本机识别支持情况", async () => {
    helperReplies({ ok: true, supportsOnDevice: false, localeAvailable: true, authorization: "notDetermined" });
    await expect(checkAppleSpeech("zh")).resolves.toMatchObject({ available: true, locale: "zh-CN", supportsOnDevice: false });
  });

  it("helper 先读能力再请求权限，并在创建识别任务前拦截", () => {
    const source = readFileSync(path.join(__dirname, "..", "resources", "apple-speech", "mf-apple-speech.swift"), "utf8");
    const position = (needle: string) => {
      const index = source.indexOf(needle);
      expect(index, needle).toBeGreaterThan(-1);
      return index;
    };
    expect(position('if command == "check"')).toBeLessThan(position("SFSpeechRecognizer.requestAuthorization"));
    expect(position("if !allowServer && !recognizer.supportsOnDeviceRecognition")).toBeLessThan(position("recognizer.recognitionTask("));
  });
});
