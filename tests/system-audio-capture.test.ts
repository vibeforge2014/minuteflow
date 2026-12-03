import { describe, expect, it, vi } from "vitest";
import { buildRecordingReadiness } from "../src/lib/workspace";
import { SYSTEM_AUDIO_PERMISSION_REQUIRED } from "../src/lib/permissions";
import type { Meeting } from "../src/types";

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state: "inactive" | "recording" | "paused" = "inactive";
  mimeType = "audio/webm";
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, handler: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  start() { this.state = "recording"; }
  pause() { if (this.state === "recording") this.state = "paused"; }
  resume() { if (this.state === "paused") this.state = "recording"; }
  stop() {
    this.state = "inactive";
    for (const handler of this.listeners.get("stop") ?? []) handler({});
  }
}

class FakeTrack {
  enabled = true;
  stopped = false;
  constructor(public kind: "audio" | "video") {}
  addEventListener() {}
  stop() { this.stopped = true; }
}

class FakeMediaStream {
  active = true;
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[]) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
}

class FakeAudioContext {
  state = "running";
  createAnalyser() {
    return {
      fftSize: 512,
      getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128)
    };
  }
  createMediaStreamSource() {
    return { connect: () => {} };
  }
  close() { this.state = "closed"; return Promise.resolve(); }
}

function makeMeeting(mode: "online" | "offline"): Meeting {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title: "线上同步会",
    scheduledAt: "2026-12-03T10:00:00+08:00",
    durationSeconds: 0,
    status: "draft",
    mode,
    favorite: false,
    participants: ["我"],
    tags: [],
    goals: [],
    notes: [],
    notesMarkdown: "",
    summary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] },
    transcript: [],
    createdAt: "2026-12-03T10:00:00+08:00",
    updatedAt: "2026-12-03T10:00:00+08:00"
  };
}

describe("桌面系统/应用声音采集体验（准备卡状态、权限降级与录音中实时开关）", () => {
  it("buildRecordingReadiness 在 macOS 未授予系统音频权限时标出 attention 提示", () => {
    const blocked = buildRecordingReadiness({
      mode: "online",
      microphone: "granted",
      screen: "denied",
      systemAudioRequired: true,
      transcriptionProfileName: "本地 Whisper"
    });
    expect(blocked.systemAudioNeedsAttention).toBe(true);
    expect(blocked.items[0]).toMatchObject({
      id: "capture",
      value: "麦克风 + 系统音频",
      tone: "attention"
    });
    expect(blocked.items[0].detail).toContain("系统音频尚未授权");

    const offline = buildRecordingReadiness({
      mode: "offline",
      microphone: "granted",
      screen: "denied",
      systemAudioRequired: true,
      transcriptionProfileName: "本地 Whisper"
    });
    expect(offline.systemAudioNeedsAttention).toBe(false);
    expect(offline.items[0]).toMatchObject({ id: "capture", value: "仅麦克风", tone: "ready" });
  });

  it("线上模式启动时若系统音频未授权，不阻断麦克风录音并推送可引导去授权的降级提示", async () => {
    vi.resetModules();
    const getUserMedia = vi.fn().mockResolvedValue(new FakeMediaStream([new FakeTrack("audio")]));
    const getDisplayMedia = vi.fn().mockResolvedValue(new FakeMediaStream([new FakeTrack("audio"), new FakeTrack("video")]));
    let screenStatus: "denied" | "granted" = "denied";

    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("MediaStream", FakeMediaStream);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia, getDisplayMedia } });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      meetingAPI: {
        system: {
          platform: "darwin",
          getPermissions: vi.fn(async () => ({
            microphone: "granted",
            screen: screenStatus,
            systemAudioRequired: true,
            systemAudioPickerHint: false
          })),
          requestMicrophone: vi.fn(async () => "granted")
        },
        recordings: {
          start: vi.fn(async () => ({ sessionId: "22222222-2222-4222-8222-222222222222", startedAt: Date.now() })),
          append: vi.fn(async () => ({ ok: true })),
          stop: vi.fn(async () => ({})),
          abort: vi.fn(async () => ({ ok: true }))
        },
        transcription: {
          processChunk: vi.fn(async () => ({ segments: [], outcome: "silent" }))
        }
      }
    });

    try {
      const { MeetingRecorder } = await import("../src/services/recording");
      const warnings: string[] = [];
      const systemStates: boolean[] = [];
      const recorder = new MeetingRecorder(makeMeeting("online"), undefined, [], {
        onLevel: () => {},
        onTranscript: () => {},
        onProvisional: () => {},
        onProvisionalSettled: () => {},
        onTranscriptionQueue: () => {},
        onWarning: (msg) => warnings.push(msg),
        onSystemAudioChange: (active) => systemStates.push(active)
      });

      await recorder.start();
      // 麦克风正常启动，不因缺少屏幕权限而阻断；同时不私自触发 getDisplayMedia。
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(getDisplayMedia).not.toHaveBeenCalled();
      expect(systemStates.at(-1)).toBe(false);
      expect(warnings.some((msg) => msg.startsWith(SYSTEM_AUDIO_PERMISSION_REQUIRED))).toBe(true);

      // 模拟用户授权后在录音中动态点击开启应用声音，然后关闭再重新开启（不重复请求 getDisplayMedia）。
      screenStatus = "granted";
      expect(await recorder.enableSystemAudio()).toBe(true);
      expect(getDisplayMedia).toHaveBeenCalledTimes(1);
      expect(systemStates.at(-1)).toBe(true);

      recorder.disableSystemAudio();
      expect(systemStates.at(-1)).toBe(false);

      expect(await recorder.enableSystemAudio()).toBe(true);
      expect(getDisplayMedia).toHaveBeenCalledTimes(1);
      expect(systemStates.at(-1)).toBe(true);

      await recorder.stop(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
