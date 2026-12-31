/**
 * 本机 sherpa 引擎的切块重叠：块首约 2 秒属于上一块，按 token 时间剔除后
 * 不能再重复写进转写；对不上时间戳时保持旧行为，绝不丢掉本块新内容。
 */
import { describe, expect, it } from "vitest";
import { isQuietAt, locateTokens, planSherpaChunkStart, trimSherpaLeadingOverlap } from "../electron/services/sherpa-overlap.mjs";
import { normalizeImportChunkSegments } from "../electron/services/import-chunk-segments.mjs";

const paraformerResult = {
  text: "做过一个小项目用的是 mate o s 在八个人的会议上",
  tokens: ["做", "过", "一", "个", "小", "项", "目", "用", "的", "是", "m@@", "ate", "o", "s", "在", "八", "个", "人", "的", "会", "议", "上"],
  timestamps: [0.1, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3, 2.1, 2.3, 2.5, 2.7, 2.8, 3.0, 3.1, 3.6, 3.8, 4.0, 4.2, 4.4, 4.6, 4.8, 5.0]
};

describe("locateTokens", () => {
  it("把 BPE 续接 token 和英文词定位到原文", () => {
    expect(locateTokens("用 mate o s", ["用", "m@@", "ate", "o", "s"])).toEqual([0, 2, 3, 7, 9]);
  });

  it("SentencePiece 词首标记也能定位", () => {
    expect(locateTokens("hello world", ["▁hello", "▁world"])).toEqual([0, 6]);
  });

  it("token 与文字不是同一份结果时返回 null", () => {
    expect(locateTokens("完全不同的文字", ["做", "过"])).toBeNull();
  });
});

describe("trimSherpaLeadingOverlap", () => {
  it("剔除起点落在重叠区内的文字，保留本块新内容与真实起点", () => {
    expect(trimSherpaLeadingOverlap(paraformerResult, 2000)).toEqual({
      text: "用的是 mate o s 在八个人的会议上",
      segments: [{ startMs: 2100, text: "用的是 mate o s 在八个人的会议上" }],
      // 逐字时间跟着文字一起截，按说话人切段时要用。
      tokens: paraformerResult.tokens.slice(7),
      timestamps: paraformerResult.timestamps.slice(7)
    });
  });

  it("首块或没有重叠时原样返回", () => {
    expect(trimSherpaLeadingOverlap(paraformerResult, 0)).toEqual({ ...paraformerResult, segments: [] });
    expect(trimSherpaLeadingOverlap(paraformerResult, 50)).toEqual({ ...paraformerResult, segments: [] });
  });

  it("整块都在重叠区内时不产出文字", () => {
    expect(trimSherpaLeadingOverlap(paraformerResult, 9000)).toEqual({ text: "", segments: [] });
  });

  it("没有时间戳或 token 对不上时保持旧行为", () => {
    expect(trimSherpaLeadingOverlap({ text: "只有文字" }, 2000)).toEqual({ text: "只有文字", segments: [] });
    expect(trimSherpaLeadingOverlap({ text: "只有文字", tokens: ["只"], timestamps: [0.1, 0.2] }, 2000))
      .toEqual({ text: "只有文字", segments: [] });
    expect(trimSherpaLeadingOverlap({ text: "完全不同", tokens: ["做"], timestamps: [3] }, 2000))
      .toEqual({ text: "完全不同", segments: [] });
  });

  it("经导入切块规整后，重叠区文字不会第二次出现", () => {
    // 上一块已经写入「做过一个小项目」；本块从 8 秒处抽取，名义起点 10 秒（2 秒重叠）。
    const previous = [{
      id: "c0:0", startMs: 7000, endMs: 10000, speakerId: "speaker-1", speakerName: "发言人1",
      text: "做过一个小项目", status: "final", track: "mixed"
    }];
    const before = normalizeImportChunkSegments(
      { text: paraformerResult.text, segments: [] }, 8000, 10000, 18000, "c1:", previous
    );
    expect(before.map((segment) => segment.text).join("")).toContain("做过一个小项目");

    const after = normalizeImportChunkSegments(
      trimSherpaLeadingOverlap(paraformerResult, 2000), 8000, 10000, 18000, "c1:", previous
    );
    expect(after.map((segment) => segment.text).join("")).toBe("用的是 mate o s 在八个人的会议上");
    expect(after[0].startMs).toBe(10100);
  });
});

describe("trimSherpaLeadingOverlap · 时间戳偏晚", () => {
  const lateStamp = {
    text: "队昨天有一次",
    tokens: ["队", "昨", "天", "有", "一", "次"],
    timestamps: [2.16, 2.42, 2.84, 3.02, 3.28, 3.46]
  };

  it("切点后容差内的字恰好接上上一块结尾时一并剔除", () => {
    expect(trimSherpaLeadingOverlap(lateStamp, 2000, { previousText: "runner 经常排队" }).text).toBe("昨天有一次");
  });

  it("接不上上一块结尾的字照常保留", () => {
    expect(trimSherpaLeadingOverlap(lateStamp, 2000, { previousText: "经常排期" }).text).toBe("队昨天有一次");
    expect(trimSherpaLeadingOverlap(lateStamp, 2000).text).toBe("队昨天有一次");
  });

  it("超出容差窗口的字即使重复也保留", () => {
    expect(trimSherpaLeadingOverlap(lateStamp, 2000, { previousText: "排队", toleranceMs: 300 }).text).toBe("昨天有一次");
    expect(trimSherpaLeadingOverlap(lateStamp, 2000, { previousText: "排队", toleranceMs: 100 }).text).toBe("队昨天有一次");
  });
});

describe("planSherpaChunkStart", () => {
  // 16 kHz 单声道：前 2 秒是语音（-12 dBFS 正弦），之后按需要接静音或继续语音。
  const wav = (segments: Array<"speech" | "silence">) => {
    const perSegment = 16_000;
    const samples = new Int16Array(perSegment * segments.length);
    segments.forEach((kind, segment) => {
      if (kind === "silence") return;
      for (let index = 0; index < perSegment; index += 1) {
        samples[segment * perSegment + index] = Math.round(8000 * Math.sin((2 * Math.PI * 220 * index) / 16_000));
      }
    });
    const buffer = Buffer.alloc(44 + samples.length * 2);
    buffer.write("RIFF", 0, "ascii");
    buffer.writeUInt32LE(36 + samples.length * 2, 4);
    buffer.write("WAVEfmt ", 8, "ascii");
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(16_000, 24);
    buffer.writeUInt32LE(32_000, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write("data", 36, "ascii");
    buffer.writeUInt32LE(samples.length * 2, 40);
    samples.forEach((value, index) => buffer.writeInt16LE(value, 44 + index * 2));
    return buffer;
  };

  it("切点落在停顿里：去掉重叠，从切点开始", () => {
    // 0–1 秒语音，1–3 秒静音（切点 2 秒在其中），3–4 秒语音。
    const buffer = wav(["speech", "silence", "silence", "speech"]);
    expect(isQuietAt(buffer, 2000)).toBe(true);
    const planned = planSherpaChunkStart(buffer, 2000);
    expect(planned.leadingMs).toBe(0);
    expect(planned.audio.length).toBe(44 + 2 * 16_000 * 2);
  });

  it("切点硬切进语音：保留重叠，交给时间戳剔重", () => {
    const buffer = wav(["speech", "speech", "speech", "speech"]);
    expect(isQuietAt(buffer, 2000)).toBe(false);
    expect(planSherpaChunkStart(buffer, 2000)).toEqual({ audio: buffer, leadingMs: 2000 });
  });

  it("没有重叠时不改音频", () => {
    const buffer = wav(["silence", "speech"]);
    expect(planSherpaChunkStart(buffer, 0)).toEqual({ audio: buffer, leadingMs: 0 });
  });
});
