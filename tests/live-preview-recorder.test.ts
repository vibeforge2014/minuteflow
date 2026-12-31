/**
 * 录音时开着预览：定稿与关闭预览时逐字一致，预览随定稿撤掉，出错或没装模型都不影响录音。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LivePreviewEntry } from "../src/lib/live-preview";

const { processChunk, startPreview, preview } = vi.hoisted(() => ({
  processChunk: vi.fn(), startPreview: vi.fn(), preview: vi.fn()
}));

vi.mock("../src/lib/api", () => ({
  api: {
    system: { getPermissions: async () => ({ microphone: "granted", screen: "granted", systemAudioRequired: false }) },
    recordings: {
      start: async () => ({ sessionId: "session-1", startedAt: Date.now() }),
      append: async () => ({ ok: true }), stop: async () => ({}), abort: async () => ({ ok: true })
    },
    transcription: { processChunk, startPreview, preview }
  }
}));

import { MeetingRecorder } from "../src/services/recording";

class FakeRecorder {
  static isTypeSupported() { return true; }
  state = "inactive";
  mimeType = "audio/webm;codecs=opus";
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(public stream: unknown, public options?: { audioBitsPerSecond?: number }) {}
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  start() {
    this.state = "recording";
    if (this.options?.audioBitsPerSecond === 64_000) this.timer = setTimeout(() => this.stop(), 7_500);
  }
  stop() {
    if (this.state === "inactive") return;
    clearTimeout(this.timer);
    this.emit("dataavailable", { data: new Blob([new ArrayBuffer(256)], { type: this.mimeType }) });
    this.state = "inactive";
    this.emit("stop", {});
  }
  pause() { this.state = "paused"; }
  resume() { this.state = "recording"; }
  private emit(type: string, event: unknown) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
}

/** 每 100 毫秒送一段有人声的采样，代替真实的 AudioWorklet。 */
let taps: Array<{ port: { onmessage: ((event: { data: Float32Array }) => void) | null } }> = [];
let contexts = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  taps = [];
  contexts = 0;
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ active: true, getTracks: () => [] }) } });
  vi.stubGlobal("AudioContext", class {
    state = "running";
    audioWorklet = { addModule: async () => {} };
    constructor() { contexts += 1; }
    createAnalyser() { return { fftSize: 512, getByteTimeDomainData: (values: Uint8Array) => values.fill(128) }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async close() { this.state = "closed"; contexts -= 1; }
  });
  vi.stubGlobal("AudioWorkletNode", class {
    port = { onmessage: null };
    constructor() { taps.push(this); }
    disconnect() {}
  });
  setInterval(() => {
    for (const tap of taps) tap.port.onmessage?.({ data: Float32Array.from({ length: 1_600 }, (_, index) => (index % 2 ? 0.2 : -0.2)) });
  }, 100);
  processChunk.mockImplementation(async (payload: { startMs: number; endMs: number }) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { segments: [{ id: `seg-${payload.startMs}`, startMs: payload.startMs, endMs: payload.endMs, text: `定稿${payload.startMs}`, speakerId: "me", speakerName: "我", status: "final", track: "microphone" }] };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const mock of [processChunk, startPreview, preview]) mock.mockReset();
});

async function record(livePreview: boolean) {
  const log: string[] = [];
  const previews: Array<LivePreviewEntry[] | null> = [];
  const recorder = new MeetingRecorder({ id: "m1", mode: "offline" } as never, { id: "stt", kind: "stt", name: "stt" } as never, [], {
    onLevel: () => {}, onTranscriptionQueue: () => {}, onWarning: (message) => log.push(`warn:${message}`),
    onTranscript: (segment) => log.push(`${segment.startMs}-${segment.endMs}:${segment.text}`),
    onPreview: (entries) => previews.push(entries)
  }, { livePreview });
  await recorder.start();
  await vi.advanceTimersByTimeAsync(20_000);
  const during = previews.at(-1);
  const stopping = recorder.stop(20);
  await vi.advanceTimersByTimeAsync(1_000);
  await stopping;
  return { log, previews, during };
}

describe("录音时的预览", () => {
  it("定稿与关闭预览时逐字一致；预览随定稿撤掉，停录后清空并释放音频", async () => {
    startPreview.mockResolvedValue({ available: true });
    preview.mockImplementation(async ({ samples }: { samples: Float32Array }) => ({ text: "字".repeat(Math.round(samples.length / 1_600)) }));
    const off = await record(false);
    expect(startPreview).not.toHaveBeenCalled();
    taps = [];
    const on = await record(true);
    expect(on.log).toEqual(off.log);
    expect(on.log.length).toBeGreaterThan(2);
    // 20 秒时前两块已定稿，只剩正在说的第三块。
    expect(on.during).toMatchObject([{ key: "microphone:15000" }]);
    expect(on.previews.at(-1)).toBeNull();
    expect(contexts).toBe(0);
  });

  it("没装模型时不取音频，录音照常", async () => {
    startPreview.mockResolvedValue({ available: false });
    const { log, previews } = await record(true);
    expect(taps).toHaveLength(0);
    expect(previews).toEqual([]);
    expect(log.some((line) => line.startsWith("warn"))).toBe(false);
  });

  it("预览一直出错时自己停下，定稿不受影响", async () => {
    startPreview.mockResolvedValue({ available: true });
    preview.mockRejectedValue(new Error("坏了"));
    const { log, previews } = await record(true);
    expect(previews.at(-1)).toBeNull();
    expect(preview.mock.calls.length).toBeLessThanOrEqual(3);
    expect(log.filter((line) => line.includes("定稿")).length).toBeGreaterThan(2);
    expect(log.some((line) => line.startsWith("warn"))).toBe(false);
  });
});
