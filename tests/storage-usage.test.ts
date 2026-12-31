import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectLocalModels,
  collectMeetingUsage,
  collectStaleUpdates,
  collectTempLeftovers,
  isInside,
  isLoopbackUrl,
  isTempLeftoverName,
  modelUsage,
  ollamaModelUsage,
  pathSize,
  trashDisplayName
} from "../electron/services/storage-usage.mjs";
import {
  applyCleanup,
  formatStorageBytes,
  meetingsWithAudio,
  storageBarSegments,
  storageCategories
} from "../src/lib/storage-usage";
import type { StorageReport } from "../src/types";

const root = mkdtempSync(path.join(os.tmpdir(), "mf-storage-test-"));
const write = (relative: string, size: number) => {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(size));
  return file;
};
const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("存储空间统计（storage-usage.mjs）", () => {
  it("递归统计目录体积，不存在的路径为 0", async () => {
    write("size/a.bin", 100);
    write("size/nested/b.bin", 250);
    expect(await pathSize(path.join(root, "size"))).toBe(350);
    expect(await pathSize(path.join(root, "missing"))).toBe(0);
  });

  it("isInside 拒绝父目录本身与越界路径", () => {
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/b")).toBe(false);
    expect(isInside("/a/b", "/a/b/../c")).toBe(false);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
  });

  it("只认本应用命名的临时文件，并且只清理足够旧的", async () => {
    expect(isTempLeftoverName("minuteflow-refine-abc")).toBe(true);
    expect(isTempLeftoverName(`${uuid}-diarization.wav`)).toBe(true);
    expect(isTempLeftoverName(`${uuid}-enhanced.wav`)).toBe(true);
    expect(isTempLeftoverName(`${uuid}-会议录音.m4a`)).toBe(false);
    expect(isTempLeftoverName("other-app-cache")).toBe(false);

    const old = write("tmp/minuteflow-backfill-1/chunk.wav", 40);
    const fresh = write(`tmp/${uuid}-live.wav`, 30);
    write("tmp/someone-else.wav", 10);
    const now = Date.now();
    utimesSync(path.dirname(old), new Date(now - 7 * 3600_000), new Date(now - 7 * 3600_000));
    const found = await collectTempLeftovers(path.join(root, "tmp"), now);
    expect(found.map((item) => path.basename(item.path))).toEqual(["minuteflow-backfill-1"]);
    expect(found[0].sizeBytes).toBe(40);
    expect(fresh).toBeTruthy();
  });

  it("按会议统计录音，区分孤儿目录与导入切块残留", async () => {
    write("meetings/m1/audio/s-microphone.webm", 1000);
    write("meetings/m1/audio/s-mixed.m4a", 500);
    write(`meetings/m1/audio/transcription-${uuid}/chunk-00001.wav`, 70);
    write("meetings/gone/audio/x.webm", 300);
    const rows = [
      { id: "m1", title: "周会", scheduledAt: "2026-01-01", status: "complete", textBytes: 10 },
      { id: "m2", title: "空", scheduledAt: "2026-01-02", status: "draft", textBytes: 0 }
    ];
    const usage = await collectMeetingUsage(path.join(root, "meetings"), rows);
    expect(usage.meetings.find((item) => item.id === "m1")?.audioBytes).toBe(1500);
    expect(usage.meetings.find((item) => item.id === "m2")?.audioBytes).toBe(0);
    expect(usage.orphans).toEqual([{ path: path.join(root, "meetings", "gone"), sizeBytes: 300 }]);
    expect(usage.chunkLeftovers.map((item) => item.sizeBytes)).toEqual([70]);
  });

  it("列出托管模型并识别分离模型、多文件模型与未完成下载", async () => {
    write("models/whisper/ggml-small.bin", 400);
    write("models/whisper/3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx", 200);
    write("models/whisper/ggml-base.bin.download", 50);
    write("models/asr/sense-voice-2024-07-17-int8/model.onnx", 300);
    write("models/asr/sense-voice-2024-07-17-int8/tokens.txt", 5);
    const models = await collectLocalModels({
      whisperDirectory: path.join(root, "models", "whisper"),
      asrDirectory: path.join(root, "models", "asr"),
      whisperNames: new Map([["ggml-small.bin", "Whisper Small（GGML）"]])
    });
    expect(models.map((model) => [model.kind, model.name, model.sizeBytes])).toEqual([
      ["whisper", "Whisper Small（GGML）", 400],
      ["asr", "SenseVoice（中英日韩粤 · int8）", 305],
      ["diarization", "声纹识别模型（3D-Speaker 中文）", 200],
      ["partial", "ggml-base.bin", 50]
    ]);
  });

  it("模型使用方：任意配置路径引用或会后精修都算使用中", () => {
    const profiles = [
      { name: "本地 Whisper", options: { modelPath: "/m/whisper/ggml-small.bin" } },
      { name: "说话人分离", options: { segmentationModelPath: "/m/whisper/seg.onnx", embeddingModelPath: "/m/whisper/emb.onnx" } },
      { name: "在线", options: { model: "gpt" } }
    ];
    expect(modelUsage("/m/whisper/emb.onnx", { profiles })).toEqual(["说话人分离"]);
    expect(modelUsage("/m/whisper/ggml-small.bin", { profiles, refineModelPath: "/m/whisper/ggml-small.bin" })).toEqual(["本地 Whisper", "会后精修"]);
    expect(modelUsage("/m/whisper/ggml-tiny.bin", { profiles })).toEqual([]);
  });

  it("Ollama：按模型名匹配使用方，只允许删除本机实例的模型", () => {
    const profiles = [{ name: "本机总结", transport: "ollama", model: "qwen3:8b" }, { name: "云端", transport: "openai", model: "qwen3:8b" }];
    expect(ollamaModelUsage("qwen3:8b", profiles)).toEqual(["本机总结"]);
    expect(ollamaModelUsage("qwen3:8b:latest".replace(/:latest$/, ""), profiles)).toEqual(["本机总结"]);
    expect(ollamaModelUsage("llama3", profiles)).toEqual([]);
    expect(isLoopbackUrl("http://localhost:11434")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isLoopbackUrl("http://192.168.1.10:11434")).toBe(false);
  });

  it("更新包只清理非待安装版本；废纸篓名称去掉非法字符", async () => {
    write("updates/0.1.60/MinuteFlow.zip", 80);
    write("updates/0.1.69/MinuteFlow.zip", 90);
    const stale = await collectStaleUpdates(path.join(root, "updates"), ["0.1.69", "", undefined as unknown as string]);
    expect(stale.map((item) => path.basename(item.path))).toEqual(["0.1.60"]);
    expect(trashDisplayName("周会 / 复盘: Q3", " 的录音")).toBe("周会 复盘 Q3 的录音");
    expect(trashDisplayName("   ", "（已删除的会议）")).toBe("未命名会议（已删除的会议）");
  });
});

const report: StorageReport = {
  generatedAt: "",
  totalBytes: 0,
  databaseBytes: 2_000_000,
  meetings: [
    { id: "a", title: "A", scheduledAt: "2026-02-01", status: "complete", audioBytes: 5_000_000, textBytes: 1, busy: false },
    { id: "b", title: "B", scheduledAt: "2026-01-01", status: "complete", audioBytes: 9_000_000, textBytes: 1, busy: false },
    { id: "c", title: "C", scheduledAt: "2026-01-05", status: "complete", audioBytes: 0, textBytes: 1, busy: false },
    { id: "d", title: "D", scheduledAt: "2025-12-01", status: "complete", deletedAt: "2026-02-02", audioBytes: 1_000_000, textBytes: 1, busy: false }
  ],
  models: [{ path: "/m/x.bin", name: "X", kind: "whisper", sizeBytes: 100_000_000, usedBy: [], downloading: false }],
  ollama: [{ profileId: "p", name: "qwen", sizeBytes: 1, usedBy: [], removable: true }],
  cache: { parts: [{ key: "logs", sizeBytes: 3_000 }, { key: "temp", sizeBytes: 0 }], blockedReason: null }
};

describe("存储空间页的展示计算（src/lib/storage-usage.ts）", () => {
  it("字节数按平台进制可读化", () => {
    expect(formatStorageBytes(0)).toBe("0 KB");
    expect(formatStorageBytes(1)).toBe("1 KB");
    expect(formatStorageBytes(1_500_000)).toBe("1.5 MB");
    expect(formatStorageBytes(432_000_000)).toBe("432 MB");
    expect(formatStorageBytes(3_300_000_000)).toBe("3.3 GB");
    expect(formatStorageBytes(1024 ** 3, 1024)).toBe("1 GB");
  });

  it("类别：录音只算未删除会议，最近删除单列", () => {
    const categories = Object.fromEntries(storageCategories(report).map((item) => [item.key, item.bytes]));
    expect(categories).toEqual({ recordings: 14_000_000, screens: 0, models: 100_000_000, deleted: 1_000_000, text: 2_000_000, cache: 3_000 });
  });

  it("容量条：小类别也有最小可见宽度，总和为 100%", () => {
    const segments = storageBarSegments(storageCategories(report));
    const total = segments.reduce((sum, item) => sum + item.percent, 0);
    expect(total).toBeCloseTo(100, 5);
    expect(segments.find((item) => item.key === "cache")!.percent).toBeGreaterThan(0.5);
    expect(storageBarSegments([{ key: "text", label: "", bytes: 0 }])[0].percent).toBe(0);
  });

  it("录音列表隐藏无录音的会议并支持按大小 / 日期排序", () => {
    expect(meetingsWithAudio(report).map((item) => item.id)).toEqual(["b", "a"]);
    expect(meetingsWithAudio(report, "date").map((item) => item.id)).toEqual(["b", "a"]);
    expect(meetingsWithAudio({ ...report, meetings: [...report.meetings].reverse() }, "date").map((item) => item.id)).toEqual(["b", "a"]);
  });

  it("清理后的本地报告：只抹掉对应部分", () => {
    expect(applyCleanup(report, { kind: "meeting-audio", meetingIds: ["a"] }).meetings.find((item) => item.id === "a")?.audioBytes).toBe(0);
    expect(applyCleanup(report, { kind: "purge", meetingIds: null }).meetings.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(applyCleanup(report, { kind: "purge", meetingIds: ["x"] }).meetings).toHaveLength(4);
    expect(applyCleanup(report, { kind: "restore", meetingId: "d" }).meetings.find((item) => item.id === "d")?.deletedAt).toBeUndefined();
    expect(applyCleanup(report, { kind: "cache" }).cache.parts.every((part) => part.sizeBytes === 0)).toBe(true);
    expect(applyCleanup(report, { kind: "model", path: "/m/x.bin" }).models).toHaveLength(0);
    expect(applyCleanup(report, { kind: "ollama", name: "qwen" }).ollama).toHaveLength(0);
  });
});
