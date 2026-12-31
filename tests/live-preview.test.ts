/**
 * 边说边出字：哪些字算稳定、预览接在哪里、什么时候识别哪一块、跟不上时怎么退让。
 */
import { describe, expect, it } from "vitest";
import { agreedPrefix, arrangePreview, type LivePreviewEntry } from "../src/lib/live-preview";
import { LivePreviewScheduler } from "../src/services/live-preview";
import type { TranscriptSegment } from "../src/types";

const FRAME = 1_600;
const speech = () => Float32Array.from({ length: FRAME }, (_, index) => (index % 2 ? 0.2 : -0.2));
const silence = () => new Float32Array(FRAME);

const entry = (over: Partial<LivePreviewEntry> = {}): LivePreviewEntry => ({
  key: "microphone:10000", track: "microphone", speechStartMs: 10_000, speechEndMs: 12_000, stable: "", tentative: "我们先看预算", ...over
});
const segment = (over: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id: "s1", startMs: 2_000, endMs: 9_500, speakerId: "me", speakerName: "我", text: "先过一下上周的进度，", status: "final", track: "microphone", ...over
});

describe("稳定的开头", () => {
  it("两次一致的部分算稳定，后面的还会变", () => {
    expect(agreedPrefix("我们先看一下", "我们先看预算")).toBe("我们先看");
    expect(agreedPrefix("", "我们")).toBe("");
  });

  it("英文单词和数字认到一半不算", () => {
    expect(agreedPrefix("这个 pro", "这个 project")).toBe("这个 ");
    expect(agreedPrefix("一共 12", "一共 125 万")).toBe("一共 ");
    expect(agreedPrefix("看 ROI 吧", "看 ROI 的")).toBe("看 ROI ");
  });
});

describe("预览接在哪里", () => {
  it("同一条音轨、停顿不到 1.5 秒时接在上一段后面", () => {
    const { inline, paragraphs } = arrangePreview([entry()], segment());
    expect(inline).toHaveLength(1);
    expect(paragraphs).toHaveLength(0);
  });

  it("停顿久了、换了音轨、上一段已经满两句时另起一段", () => {
    expect(arrangePreview([entry({ speechStartMs: 11_200 })], segment()).inline).toHaveLength(0);
    expect(arrangePreview([entry({ track: "system" })], segment()).inline).toHaveLength(0);
    expect(arrangePreview([entry()], segment({ text: "进度正常。没有风险。" })).inline).toHaveLength(0);
    expect(arrangePreview([entry()], undefined).paragraphs).toHaveLength(1);
  });

  it("说得再长也留在原来的位置，不会说到一半跳走", () => {
    const long = entry({ tentative: "预算".repeat(80), speechEndMs: 22_000 });
    expect(arrangePreview([long], segment()).inline).toHaveLength(1);
  });

  it("等待定稿的几块连成一段；没有文字的块不显示", () => {
    const next = entry({ key: "microphone:12500", speechStartMs: 12_600, speechEndMs: 14_000 });
    const empty = entry({ key: "microphone:15000", speechStartMs: 15_000, tentative: "" });
    const { inline, paragraphs } = arrangePreview([next, empty, entry()], undefined);
    expect(inline).toHaveLength(0);
    expect(paragraphs.map((group) => group.map((item) => item.key))).toEqual([["microphone:10000", "microphone:12500"]]);
  });
});

/** 手动控制识别完成的时刻和耗时。 */
function harness() {
  let clock = 0;
  const calls: Array<{ length: number; finish(text: string, tookMs?: number): Promise<void>; fail(): Promise<void> }> = [];
  const published: LivePreviewEntry[][] = [];
  const gaveUp: string[] = [];
  const flush = async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); };
  const scheduler = new LivePreviewScheduler({
    now: () => clock,
    recognize: (samples) => new Promise((resolve, reject) => {
      calls.push({
        length: samples.length,
        finish: async (text, tookMs = 100) => { clock += tookMs; resolve({ text }); await flush(); },
        fail: async () => { reject(new Error("坏了")); await flush(); }
      });
    }),
    publish: (entries) => published.push(entries),
    onGiveUp: (reason) => gaveUp.push(reason)
  });
  const say = (track: "microphone" | "system", frames: number, make = speech) => {
    for (let index = 0; index < frames; index += 1) scheduler.push(track, make());
  };
  return { scheduler, calls, published, gaveUp, say };
}

describe("预览的调度", () => {
  it("说满 1 秒识别一次，每次都送整块；同时只有一次在途", async () => {
    const { scheduler, calls, published, say } = harness();
    scheduler.begin("microphone", 5_000);
    say("microphone", 9);
    expect(calls).toHaveLength(0);
    say("microphone", 1);
    expect(calls.map((call) => call.length)).toEqual([16_000]);
    say("microphone", 15);
    expect(calls).toHaveLength(1);
    await calls[0].finish("我们先看一下");
    // 上一次完成时又攒够了 1 秒，立刻接着识别，送的是从头到现在的 2.5 秒。
    expect(calls.map((call) => call.length)).toEqual([16_000, 40_000]);
    await calls[1].finish("我们先看预算");
    expect(published.at(-1)).toMatchObject([{ key: "microphone:5000", stable: "我们先看", tentative: "预算", speechStartMs: 5_000 }]);
  });

  it("没有人声不识别，人声开始的时间从听到的那一刻算", async () => {
    const { scheduler, calls, published, say } = harness();
    scheduler.begin("microphone", 0);
    say("microphone", 30, silence);
    expect(calls).toHaveLength(0);
    say("microphone", 1);
    await calls[0].finish("好");
    expect(published.at(-1)?.[0].speechStartMs).toBe(3_000);
    say("microphone", 30, silence);
    expect(calls).toHaveLength(1);
  });

  it("一块录完时把没识别过的尾巴再识别一次；定稿到了就撤掉", async () => {
    const { scheduler, calls, published, say } = harness();
    scheduler.begin("microphone", 0);
    say("microphone", 13);
    await calls[0].finish("先看预算");
    scheduler.seal("microphone");
    expect(calls.at(-1)?.length).toBe(13 * FRAME);
    scheduler.begin("microphone", 1_300);
    await calls[1].finish("先看预算吧");
    expect(published.at(-1)).toHaveLength(1);
    scheduler.settle("microphone:0");
    expect(published.at(-1)).toEqual([]);
  });

  it("定稿先到时，迟到的预览结果不再出现", async () => {
    const { scheduler, calls, published, say } = harness();
    scheduler.begin("microphone", 0);
    say("microphone", 10);
    scheduler.seal("microphone");
    scheduler.settle("microphone:0");
    await calls[0].finish("先看预算");
    expect(published.flat()).toEqual([]);
  });

  it("两条音轨都在说话时轮流识别", async () => {
    const { scheduler, calls, published, say } = harness();
    scheduler.begin("microphone", 0);
    scheduler.begin("system", 0);
    say("microphone", 10);
    say("system", 10);
    say("microphone", 10);
    await calls[0].finish("我这边");
    await calls[1].finish("远端");
    expect(published.at(-1)?.map((item) => item.track)).toEqual(["microphone", "system"]);
  });

  it("超过 1 秒就放慢到每 2 秒，仍跟不上就停掉；第一次载入模型不算", async () => {
    const { scheduler, calls, gaveUp, say } = harness();
    scheduler.begin("microphone", 0);
    say("microphone", 10);
    await calls[0].finish("一", 4_000);
    say("microphone", 10);
    await calls[1].finish("一二", 1_400);
    say("microphone", 10);
    expect(calls).toHaveLength(2);
    say("microphone", 10);
    expect(calls).toHaveLength(3);
    for (let round = 2; round < 5; round += 1) {
      await calls[round].finish("一二三", 2_500);
      if (round < 4) say("microphone", 20);
    }
    expect(gaveUp).toHaveLength(1);
    say("microphone", 40);
    expect(calls).toHaveLength(5);
  });

  it("连续三次识别失败就停掉", async () => {
    const { scheduler, calls, gaveUp, say } = harness();
    scheduler.begin("microphone", 0);
    for (let round = 0; round < 3; round += 1) {
      say("microphone", 10);
      await calls[round].fail();
    }
    expect(gaveUp).toEqual(["坏了"]);
  });
});
