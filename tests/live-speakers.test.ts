/** 录音时分清谁在说话：时间换算、编号与名字、结束后沿用。模型用假的，不加载。 */
import { describe, expect, it } from "vitest";
import { SpeakerRoster, SpeakerTimeline } from "../electron/services/live-speakers-core.mjs";
import { adoptKnownSpeakers } from "../electron/services/diarization.mjs";

const HIDDEN = 512;

/** 假模型：speakerAt 说这一步里谁在说话。 */
function timelineOf(speakerAt: (step: number) => number) {
  let step = 0;
  return new SpeakerTimeline(async ({ validFrames, contextFrames }) => {
    const encoded = contextFrames + Math.ceil(validFrames / 8);
    const logits = new Float32Array(encoded * 64).fill(-5);
    const speaker = speakerAt(step++);
    for (let frame = contextFrames * 8; frame < encoded * 8; frame += 1) logits[frame * 8 + speaker] = 5;
    return { logits, embeds: new Float32Array(encoded * HIDDEN), silence: new Float32Array(HIDDEN) };
  });
}

async function drain(timeline: SpeakerTimeline) {
  const results = [];
  while (timeline.ready) results.push(await timeline.decode());
  return results;
}

const half = () => new Float32Array(8_000);

describe("会议时间轴", () => {
  it("从录音的起点算时间，送来晚一点不会带歪后面", async () => {
    const timeline = timelineOf(() => 0);
    for (let index = 0; index < 12; index += 1) timeline.accept(half(), 60_000 + index * 500 + (index === 4 ? 250 : 0));
    timeline.finish();
    const results = await drain(timeline);
    expect(results[0].turns[0]).toMatchObject({ speaker: 0, startMs: 60_000 });
    expect(results.at(-1)!.throughMs).toBe(66_000);
  });

  it("中间暂停过：暂停后的话排在暂停后的时间", async () => {
    const timeline = timelineOf(() => 3);
    for (let index = 0; index < 8; index += 1) timeline.accept(half(), index * 500);
    for (let index = 0; index < 8; index += 1) timeline.accept(half(), 30_000 + index * 500);
    timeline.finish();
    const turns = (await drain(timeline)).flatMap((result) => result.turns);
    expect(turns.some((turn) => turn.startMs < 4_000 && turn.endMs > 4_100)).toBe(false);
    expect(turns.some((turn) => turn.startMs === 30_000)).toBe(true);
    expect(turns.at(-1)!.endMs).toBe(34_000);
  });
});

describe("会上有谁", () => {
  it("只有一个人时叫「我」，第二个人开口后才编号；一声响动不算人", () => {
    const roster = new SpeakerRoster();
    roster.add({ turns: [{ speaker: 2, startMs: 0, endMs: 2_000 }, { speaker: 5, startMs: 900, endMs: 1_050 }], throughMs: 2_000 });
    expect(roster.people).toEqual([{ id: "voice-1", name: "我" }]);
    roster.add({ turns: [{ speaker: 0, startMs: 2_100, endMs: 2_600 }], throughMs: 4_000 });
    expect(roster.people).toEqual([{ id: "voice-1", name: "发言人1" }, { id: "voice-2", name: "发言人2" }]);
    expect(roster.between(1_500, 3_000).map((turn) => turn.speakerName)).toEqual(["发言人1", "发言人2"]);
    expect(roster.fallback.speakerId).toBe("unsure");
  });

  it("线上会议的远端单独编号", () => {
    const roster = new SpeakerRoster({ remote: true });
    roster.add({ turns: [{ speaker: 0, startMs: 0, endMs: 900 }], throughMs: 1_000 });
    expect(roster.people).toEqual([{ id: "remote-voice-1", name: "远端发言人" }]);
    expect(roster.fallback).toEqual({ speakerId: "remote-voice-1", speakerName: "远端发言人" });
  });

  it("一句话跨过两次判断，仍是一条", () => {
    const roster = new SpeakerRoster();
    roster.add({ turns: [{ speaker: 0, startMs: 500, endMs: 2_000 }], throughMs: 2_000 });
    roster.add({ turns: [{ speaker: 0, startMs: 2_000, endMs: 2_900 }], throughMs: 4_000 });
    expect(roster.between(0, 4_000)).toMatchObject([{ startMs: 500, endMs: 2_900 }]);
  });
});

describe("结束后整场重新分过", () => {
  const segment = (speakerId: string, speakerName: string, startMs: number, endMs: number) => ({
    id: `${startMs}`, speakerId, speakerName, startMs, endMs, text: "话", status: "final" as const, track: "microphone" as const
  });
  const turn = (speakerId: string, startMs: number, endMs: number, speakerName?: string) => ({ speakerId, startMs, endMs, speakerName });

  it("沿用会上的编号和改过的名字，多出来的人用新编号", () => {
    const labels = adoptKnownSpeakers(
      [turn("speaker-1", 0, 4_000), turn("speaker-2", 4_000, 8_000), turn("speaker-3", 8_000, 9_000)],
      [segment("voice-2", "王敏", 1_000, 5_000), segment("voice-1", "发言人1", 5_000, 9_000)],
      { offsetMs: 1_000 }
    );
    expect(labels.map((item) => [item.speakerId, item.speakerName])).toEqual([["voice-2", "王敏"], ["voice-1", "发言人1"], ["voice-3", "发言人3"]]);
  });

  it("声纹簿认出的名字替换占位名，但不替换手动改的名字", () => {
    const labels = adoptKnownSpeakers(
      [turn("speaker-1", 0, 4_000, "刘婷"), turn("speaker-2", 4_000, 8_000, "陈涛")],
      [segment("voice-1", "发言人1", 0, 4_000), segment("voice-2", "小陈", 4_000, 8_000)]
    );
    expect(labels.map((item) => item.speakerName)).toEqual(["刘婷", "小陈"]);
  });

  it("原来的逐块标注编号不稳：只沿用改过的名字", () => {
    const labels = adoptKnownSpeakers(
      [turn("speaker-1", 0, 4_000), turn("speaker-2", 4_000, 8_000)],
      [segment("me", "我", 0, 4_000), segment("live-speaker-4", "王敏", 4_000, 8_000)]
    );
    expect(labels.map((item) => [item.speakerId, item.speakerName])).toEqual([["speaker-1", undefined], ["live-speaker-4", "王敏"]]);
  });

  it("整场其实只有一个人：仍叫「我」", () => {
    const labels = adoptKnownSpeakers([turn("me", 0, 9_000, "我")], [segment("voice-1", "发言人1", 0, 6_000), segment("voice-2", "发言人2", 6_000, 9_000)]);
    expect(labels[0].speakerName).toBe("我");
  });
});
