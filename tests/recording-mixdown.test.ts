/**
 * 线上会议回放混音：两轨按各自接入偏移对齐后混成一条，混音时间轴即会议时间轴。
 * 参数构造为纯函数单测；另用内置 FFmpeg 真跑一次，确认偏移与时长符合预期。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import { buildMixdownArgs, createRecordingMixdown } from "../electron/services/recording-mixdown.mjs";

describe("buildMixdownArgs", () => {
  it("系统轨晚接入时按偏移延迟，麦克风轨从 0 开始", () => {
    const args = buildMixdownArgs({
      microphonePath: "/a/mic.webm",
      systemPath: "/a/sys.webm",
      microphoneOffsetMs: 0,
      systemOffsetMs: 2350.4,
      durationMs: 61_250,
      outputPath: "/a/out.m4a"
    });
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toContain("[0:a]aformat=channel_layouts=mono,apad[mic]");
    expect(filter).toContain("[1:a]aformat=channel_layouts=mono,adelay=2350,apad[sys]");
    expect(filter).toContain("amix=inputs=2:duration=shortest,volume=2");
    // 只用 FFmpeg 4.1 已有的选项（Windows/Linux 打包的是 4.1）。
    expect(filter).not.toMatch(/all=|normalize=|weights=|whole_dur|pad_dur/);
    expect(args[args.indexOf("-t") + 1]).toBe("61.250");
    expect(args.slice(-3)).toEqual(["-f", "mp4", "/a/out.m4a"]);
    expect(args).toEqual(expect.arrayContaining(["-i", "/a/mic.webm", "-i", "/a/sys.webm", "-map", "[mix]"]));
  });

  it("负数或非法偏移按 0 处理", () => {
    const args = buildMixdownArgs({ microphonePath: "m", systemPath: "s", microphoneOffsetMs: -5, systemOffsetMs: Number.NaN, outputPath: "o" });
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toContain("[0:a]aformat=channel_layouts=mono,apad[mic]");
    expect(filter).toContain("[1:a]aformat=channel_layouts=mono,apad[sys]");
  });
});

const ffmpeg = ffmpegInstaller.path;

describe.skipIf(!existsSync(ffmpeg))("createRecordingMixdown（真实 FFmpeg）", () => {
  it("混音时长 = 系统轨偏移 + 系统轨时长，且不留下 .partial", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mixdown-"));
    try {
      const mic = path.join(dir, "mic.webm");
      const sys = path.join(dir, "sys.webm");
      execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=3", "-c:a", "libopus", mic]);
      execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=660:d=3", "-ac", "2", "-c:a", "libopus", sys]);
      const outputPath = path.join(dir, "mixed.m4a");
      const result = await createRecordingMixdown({
        ffmpegPath: ffmpeg,
        outputPath,
        microphonePath: mic,
        systemPath: sys,
        microphoneOffsetMs: 0,
        systemOffsetMs: 2000,
        durationMs: 5000
      });
      expect(result.byteLength).toBeGreaterThan(0);
      expect(await readdir(dir)).not.toContain("mixed.m4a.partial");
      const probe = (() => {
        try {
          execFileSync(ffmpeg, ["-hide_banner", "-i", outputPath], { stdio: ["ignore", "ignore", "pipe"] });
          return "";
        } catch (error) {
          return String((error as { stderr?: Buffer }).stderr ?? "");
        }
      })();
      const match = probe.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
      expect(match).not.toBeNull();
      const seconds = Number(match![1]) * 3600 + Number(match![2]) * 60 + Number(match![3]);
      expect(seconds).toBeGreaterThan(4.8);
      expect(seconds).toBeLessThan(5.3);
      expect(probe).toContain("mono");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("失败时清理 .partial 并抛错", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mixdown-"));
    try {
      await expect(createRecordingMixdown({
        ffmpegPath: ffmpeg,
        outputPath: path.join(dir, "mixed.m4a"),
        microphonePath: path.join(dir, "missing-mic.webm"),
        systemPath: path.join(dir, "missing-sys.webm"),
        microphoneOffsetMs: 0,
        systemOffsetMs: 0,
        durationMs: 1000
      })).rejects.toThrow(/FFmpeg/);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
