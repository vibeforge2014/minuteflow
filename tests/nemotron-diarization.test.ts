/** 移植来的流式运行逻辑：切窗、补零、缓存整理、轮次整理。推理用假的，不加载模型。 */
import { describe, expect, it } from "vitest";
import {
  masksToTurns,
  NEMOTRON_PROFILES,
  NemotronStream,
  planChunk,
  prepareWindow,
  selectCacheFrames,
  soloTurns,
  windowSamples
} from "../electron/services/nemotron-diarization.mjs";

const HIDDEN = 512;
const { live, file } = NEMOTRON_PROFILES;

/** 假模型：每个编码帧按「第几步」亮一个人，顺便记下每一步喂了什么。 */
function fakeModel(speakerAt: (step: number) => number) {
  const calls: Array<{ frames: number; context: number }> = [];
  return {
    calls,
    infer: async ({ validFrames, contextFrames }: { validFrames: number; contextFrames: number }) => {
      const speaker = speakerAt(calls.length);
      calls.push({ frames: validFrames, context: contextFrames });
      const encoded = contextFrames + Math.ceil(validFrames / 8);
      const logits = new Float32Array(encoded * 8 * 8).fill(-5);
      for (let frame = contextFrames * 8; frame < encoded * 8; frame += 1) logits[frame * 8 + speaker] = 5;
      return { logits, embeds: new Float32Array(encoded * HIDDEN), silence: new Float32Array(HIDDEN) };
    }
  };
}

async function drain(stream: NemotronStream) {
  const masks: number[] = [];
  while (stream.ready) masks.push(...await stream.decode());
  return masks;
}

describe("切窗", () => {
  it("录音档攒够约 2 秒就判一次，整场档约 30 秒", () => {
    expect(windowSamples(live, true) / 16_000).toBeCloseTo(2.32, 1);
    expect(windowSamples(file, true) / 16_000).toBeCloseTo(30.4, 1);
    expect(planChunk(live, windowSamples(live, true), true)).toMatchObject({ commit: 200, updateCache: true });
  });

  it("录音开头之前和结尾之后补零，中间做预加重", () => {
    const samples = Float32Array.from({ length: 800 }, () => 0.5);
    const window = prepareWindow(samples, samples.length, 0, 5);
    expect(window.slice(0, 256).every((value) => value === 0)).toBe(true);
    expect(window[256]).toBeCloseTo(0.5);
    expect(window[257]).toBeCloseTo(0.015);
    expect(window.at(-1)).toBe(0);
  });
});

describe("边收边判", () => {
  it("逐帧结果不多不少，正好盖住整段声音", async () => {
    for (const seconds of [0.5, 1.04, 3.217, 12]) {
      const stream = new NemotronStream(fakeModel(() => 0).infer, live);
      const samples = Math.round(seconds * 16_000);
      stream.accept(new Float32Array(samples));
      stream.finish();
      const masks = await drain(stream);
      expect(Math.abs(masks.length - samples / 160)).toBeLessThanOrEqual(1);
    }
  });

  it("一次给完和一小段一小段给，结果相同", async () => {
    const whole = new NemotronStream(fakeModel((step) => step % 3).infer, live);
    whole.accept(new Float32Array(160_000));
    whole.finish();
    const expected = await drain(whole);
    const pieces = new NemotronStream(fakeModel((step) => step % 3).infer, live);
    const actual: number[] = [];
    for (let at = 0; at < 160_000; at += 1_600) {
      pieces.accept(new Float32Array(1_600));
      actual.push(...await drain(pieces));
    }
    pieces.finish();
    actual.push(...await drain(pieces));
    expect(actual).toEqual(expected);
  });

  it("录很久，上文和留着的声音都不再增长", async () => {
    const model = fakeModel((step) => Math.floor(step / 40) % 4);
    const stream = new NemotronStream(model.infer, live);
    for (let second = 0; second < 180; second += 1) {
      stream.accept(new Float32Array(16_000));
      await drain(stream);
    }
    expect(Math.max(...model.calls.map((call) => call.context))).toBeLessThanOrEqual(264 + live.fifo);
    expect(stream.audio.length).toBeLessThan(16_000 * 8);
  });
});

describe("缓存里留哪些帧", () => {
  it("说话少的人也留得住，不会被说话多的人挤掉", () => {
    const only = (speaker: number) => Float32Array.from({ length: 8 }, (_, index) => (index === speaker ? 0.95 : 0.01));
    const probs = Array.from({ length: 480 }, (_, frame) => only(frame >= 100 && frame < 112 ? 1 : 0));
    const kept = [...selectCacheFrames(probs)];
    expect(kept).toHaveLength(264);
    expect(kept.filter((frame) => frame >= 100 && frame < 112)).toHaveLength(12);
  });

  it("没人说话的帧不占位，用静音补齐", () => {
    const kept = [...selectCacheFrames(Array.from({ length: 300 }, () => new Float32Array(8)))];
    expect(kept.every((frame) => frame === 300)).toBe(true);
  });
});

describe("整理成轮次", () => {
  it("两个人同时说话时各有一条，编号按出现先后", () => {
    const masks = [...Array(100).fill(0b100), ...Array(50).fill(0b101), ...Array(100).fill(0b001)];
    expect(masksToTurns(masks)).toEqual([
      { speakerId: "speaker-1", startMs: 0, endMs: 1_500 },
      { speakerId: "speaker-2", startMs: 1_000, endMs: 2_500 }
    ]);
  });

  it("短停顿接起来，太短的响动丢掉", () => {
    const masks = [...Array(60).fill(1), ...Array(15).fill(0), ...Array(60).fill(1), ...Array(50).fill(0), ...Array(5).fill(2)];
    expect(masksToTurns(masks, { minOnMs: 100, minOffMs: 200, offsetMs: 1_000 }))
      .toEqual([{ speakerId: "speaker-1", startMs: 1_000, endMs: 2_350 }]);
  });
});

describe("分几次整理结果", () => {
  it("同一个人在前后两段里编号一致", () => {
    const ids = new Map<number, string>();
    const first = masksToTurns(Array(50).fill(0b100), { ids });
    const second = masksToTurns([...Array(50).fill(0b001), ...Array(50).fill(0b100)], { ids, offsetMs: 500 });
    expect(first.map((turn) => turn.speakerId)).toEqual(["speaker-1"]);
    expect(second).toEqual([
      { speakerId: "speaker-2", startMs: 500, endMs: 1_000 }, { speakerId: "speaker-1", startMs: 1_000, endMs: 1_500 }
    ]);
  });

  it("取声纹只用一个人单独说话的部分", () => {
    expect(soloTurns([
      { speakerId: "a", startMs: 0, endMs: 3_000 }, { speakerId: "b", startMs: 2_000, endMs: 5_000 }, { speakerId: "a", startMs: 6_000, endMs: 7_000 }
    ])).toEqual([
      { speakerId: "a", startMs: 0, endMs: 2_000 }, { speakerId: "b", startMs: 3_000, endMs: 5_000 }, { speakerId: "a", startMs: 6_000, endMs: 7_000 }
    ]);
  });
});
