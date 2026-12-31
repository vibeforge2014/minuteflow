/** 逐字时间：对齐、按停顿断开、在换人的那个字上切开。 */
import { describe, expect, it } from "vitest";
import { applyDiarization, applyTrackDiarization } from "../electron/services/diarization.mjs";
import { placeCharacters, speechSpans, splitBySpeaker, timingFromResult, timingFromTokens, transcriptSpans } from "../electron/services/speech-timing.mjs";

/** 每个字 200 毫秒，从 startMs 开始。 */
const spoken = (text: string, startMs: number) => [...text].map((char, index) => [char, startMs + index * 200] as const);
const timingOf = (...parts: Array<ReadonlyArray<readonly [string, number]>>) => {
  const flat = parts.flat();
  return { text: flat.map(([char]) => char).join(""), at: flat.map(([, at]) => at) };
};
const segment = (text: string, startMs: number, endMs: number, extra = {}) =>
  ({ id: "s1", text, startMs, endMs, speakerId: "me", speakerName: "我", status: "final", track: "microphone", ...extra });
const turn = (speakerId: string, startMs: number, endMs: number) => ({ speakerId, startMs, endMs });

describe("逐字时间从哪来", () => {
  it("识别器给的 token 时间换成毫秒，标点和续接标记不占位", () => {
    expect(timingFromTokens(["我", "来", "，", "S", "KU@@"], [0.1, 0.3, 0.5, 0.6, 0.8], 1_000))
      .toEqual({ text: "我来sku", at: [1_100, 1_300, 1_600, 1_800, 1_800] });
    expect(timingFromTokens(["我"], [], 0)).toBeNull();
  });

  it("只有整句起止时按长短估，并标出哪些字必须一起归人", () => {
    const timing = timingFromResult({ segments: [{ startMs: 0, endMs: 1_200, text: "谁来改？我来。" }] });
    expect(timing).toMatchObject({ text: "谁来改我来", unit: [0, 0, 0, 1, 1] });
    expect(timing!.at[0]).toBe(0);
  });

  it("什么时间都没有就返回空，走原来的做法", () => {
    expect(timingFromResult({ text: "你好", segments: [] })).toBeNull();
  });
});

describe("放回段落", () => {
  const timing = timingOf(spoken("报价单谁来改", 0), spoken("我来", 1_500));

  it("改过错字、换过术语也能对上，没对上的字按前后估", () => {
    const placed = placeCharacters(segment("报价单由谁来改？我来。", 0, 2_000), [timing]);
    expect(placed!.at).toHaveLength(9);
    expect(placed!.at.at(-2)).toBe(1_500);
    expect([...placed!.at].sort((left, right) => left - right)).toEqual(placed!.at);
  });

  it("整段被改写过就不用这份时间", () => {
    expect(placeCharacters(segment("下周三再开一次会讨论", 0, 2_000), [timing])).toBeNull();
  });

  it("按停顿断开说话的区间；没有时间的段落用整段", () => {
    expect(speechSpans(timing.at)).toEqual([{ startMs: 0, endMs: 1_240 }, { startMs: 1_500, endMs: 1_940 }]);
    expect(transcriptSpans([segment("别的话完全不同", 5_000, 8_000)], [timing])).toEqual([{ startMs: 5_000, endMs: 8_000 }]);
  });
});

describe("按说话人切开", () => {
  const text = "报价单谁来改？我来。什么时候能好？";
  const timing = timingOf(spoken("报价单谁来改", 0), spoken("我来", 1_500), spoken("什么时候能好", 2_200));
  const whole = segment(text, 0, 3_500);

  it("「我来」归给说这句话的人，标点跟着前一句", () => {
    const result = applyDiarization([whole], [turn("speaker-1", 0, 1_350), turn("speaker-2", 1_450, 1_950), turn("speaker-1", 2_150, 3_400)], { timings: [timing] });
    expect(result.map((item) => [item.speakerId, item.text])).toEqual([
      ["speaker-1", "报价单谁来改？"], ["speaker-2", "我来。"], ["speaker-1", "什么时候能好？"]
    ]);
    expect(result.map((item) => item.id)).toEqual(["s1", "s1:turn:1", "s1:turn:2"]);
    expect(result[1].startMs).toBe(1_500);
    expect(result.map((item) => item.text).join("")).toBe(text);
  });

  it("换人的时刻差一两个字时，挪到停顿上", () => {
    const pieces = splitBySpeaker(whole, placeCharacters(whole, [timing])!, [turn("speaker-1", 0, 950), turn("speaker-2", 950, 1_950), turn("speaker-1", 2_150, 3_400)]);
    expect(pieces.map((piece) => piece.text)).toEqual(["报价单谁来改？", "我来。", "什么时候能好？"]);
  });

  it("没有人的声音对得上就写不确定，不归给旁边的人", () => {
    const result = applyDiarization([whole], [turn("speaker-1", 0, 1_100), turn("speaker-1", 2_400, 3_400), turn("speaker-2", 20_000, 24_000)], { timings: [timing] });
    expect(result.map((item) => item.speakerName)).toEqual(["发言人1", "不确定", "发言人1"]);
    const alone = applyDiarization([segment("我来。", 9_000, 9_400)], [turn("speaker-1", 0, 3_000), turn("speaker-2", 20_000, 24_000)]);
    expect(alone[0]).toMatchObject({ speakerId: "unsure", speakerName: "不确定" });
  });

  it("两个人同时说话时不来回切，说完再换", () => {
    const pieces = splitBySpeaker(whole, placeCharacters(whole, [timing])!, [turn("speaker-1", 0, 3_400), turn("speaker-2", 900, 1_300)]);
    expect(pieces).toHaveLength(1);
  });

  it("只知道整句起止时，一小句不会从中间切开", () => {
    const loose = timingFromResult({ segments: [{ startMs: 0, endMs: 3_400, text }] })!;
    const result = applyDiarization([whole], [turn("speaker-1", 0, 1_000), turn("speaker-2", 1_000, 3_400)], { timings: [loose] });
    expect(result.map((item) => item.text)).toEqual(["报价单谁来改？", "我来。什么时候能好？"]);
  });

  it("手动改过名字的段落不动；音轨比会议晚开始时按偏移对齐", () => {
    const named = segment(text, 0, 3_500, { speakerName: "张三", speakerId: "p1" });
    expect(applyDiarization([named], [turn("speaker-1", 0, 3_400)], { timings: [timing], preserveManualLabels: true })).toEqual([named]);
    const shifted = timingOf(spoken("报价单谁来改", 10_000), spoken("我来", 11_500));
    const result = applyTrackDiarization([segment("报价单谁来改？我来。", 10_000, 12_000, { track: "system" })],
      [turn("a-1", 0, 1_350), turn("a-2", 1_450, 1_950)], { track: "system", offsetMs: 10_000, timings: [shifted] });
    expect(result.map((item) => item.speakerId)).toEqual(["a-1", "a-2"]);
  });
});
