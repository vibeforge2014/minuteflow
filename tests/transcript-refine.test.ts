/**
 * 会后精修：整场重转结果并入会议时，用户改过的、精修期间新增或改动的段落必须原样保留；
 * 重转结果明显缺内容时不替换；说话人沿用实时转写里同音轨、时间重叠最多的段落。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assignSpeakersByOverlap,
  mergeRefinedTranscript,
  shouldAcceptRefinedTrack
} from "../shared/transcript-refine.mjs";
import { decodePcmWav, encodePcmWav, transcribeWavFile } from "../electron/services/file-transcription.mjs";
import { setAudioQualityPreferences } from "../electron/services/audio-quality.mjs";

type Segment = {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  track: string;
  speakerId: string;
  speakerName: string;
  status: string;
  edited?: boolean;
};

const seg = (id: string, startMs: number, endMs: number, text: string, extra: Partial<Segment> = {}): Segment => ({
  id, startMs, endMs, text, track: "microphone", speakerId: "me", speakerName: "我", status: "final", ...extra
});

describe("shouldAcceptRefinedTrack", () => {
  const live = [seg("a", 0, 8_000, "今天我们主要对齐一下下周的发布计划和测试安排"), seg("b", 8_000, 16_000, "测试那边需要两天时间回归")];

  it("accepts a refined track with comparable content", () => {
    expect(shouldAcceptRefinedTrack(live, [seg("r", 0, 16_000, "今天我们主要对齐一下下周的发布计划和测试安排，测试那边需要两天时间回归。")])).toBe(true);
  });

  it("rejects a refined track that collapsed to a fraction of the live text", () => {
    expect(shouldAcceptRefinedTrack(live, [seg("r", 0, 16_000, "嗯。")])).toBe(false);
    expect(shouldAcceptRefinedTrack(live, [])).toBe(false);
  });

  it("accepts anything non-empty when the live transcript is too short to compare", () => {
    expect(shouldAcceptRefinedTrack([seg("a", 0, 1_000, "好的")], [seg("r", 0, 1_000, "好。")])).toBe(true);
    expect(shouldAcceptRefinedTrack([], [])).toBe(true);
  });
});

describe("assignSpeakersByOverlap", () => {
  const live = [
    seg("a", 0, 10_000, "x", { speakerId: "s1", speakerName: "王磊" }),
    seg("b", 10_000, 20_000, "y", { speakerId: "s2", speakerName: "李娜" })
  ];

  it("takes the speaker of the live segment with the largest overlap", () => {
    const [first, second] = assignSpeakersByOverlap([seg("r1", 2_000, 11_000, "p"), seg("r2", 12_000, 25_000, "q")], live, { speakerId: "me", speakerName: "我" });
    expect(first.speakerName).toBe("王磊");
    expect(second.speakerName).toBe("李娜");
  });

  it("falls back to the nearest live segment, then to the track default", () => {
    expect(assignSpeakersByOverlap([seg("r", 21_000, 23_000, "p")], live, { speakerId: "me", speakerName: "我" })[0].speakerName).toBe("李娜");
    expect(assignSpeakersByOverlap([seg("r", 0, 1_000, "p")], [], { speakerId: "remote", speakerName: "远端发言人" })[0].speakerName).toBe("远端发言人");
  });
});

describe("mergeRefinedTranscript", () => {
  const snapshot = [
    seg("m1", 0, 8_000, "实时第一句"),
    seg("m2", 8_000, 16_000, "实时第二句"),
    seg("s1", 0, 8_000, "远端一句", { track: "system", speakerId: "remote", speakerName: "远端发言人" })
  ];
  const refined = {
    microphone: [seg("r1", 0, 7_800, "精修第一句"), seg("r2", 8_100, 15_900, "精修第二句")]
  };

  it("replaces the refined track and leaves other tracks alone", () => {
    const merged = mergeRefinedTranscript(snapshot, snapshot, refined);
    expect(merged.map((item) => item.id)).toEqual(["r1", "s1", "r2"]);
  });

  it("keeps segments the user edited, before or during refinement", () => {
    const current = [seg("m1", 0, 8_000, "实时第一句", { edited: true }), snapshot[1], snapshot[2]];
    expect(mergeRefinedTranscript(current, snapshot, refined).map((item) => item.text))
      .toEqual(["实时第一句", "远端一句", "精修第二句"]);
    const changedDuringRefine = [snapshot[0], seg("m2", 8_000, 16_000, "用户改的第二句"), snapshot[2]];
    expect(mergeRefinedTranscript(changedDuringRefine, snapshot, refined).map((item) => item.text))
      .toEqual(["精修第一句", "远端一句", "用户改的第二句"]);
  });

  it("keeps segments that arrived after refinement started (gap backfill)", () => {
    const current = [...snapshot, seg("late", 16_000, 20_000, "补转的一句")];
    expect(mergeRefinedTranscript(current, snapshot, refined).map((item) => item.id)).toEqual(["r1", "s1", "r2", "late"]);
  });

  it("without a snapshot only the edited flag protects (renderer merge path)", () => {
    const current = [seg("m1", 0, 8_000, "改过", { edited: true }), seg("m2", 8_000, 16_000, "实时第二句")];
    expect(mergeRefinedTranscript(current, null, refined).map((item) => item.text)).toEqual(["改过", "精修第二句"]);
  });

  it("is idempotent when the main process already applied the same result", () => {
    const once = mergeRefinedTranscript(snapshot, snapshot, refined);
    expect(mergeRefinedTranscript(once, snapshot, refined)).toEqual(once);
  });
});

describe("transcribeWavFile", () => {
  const speech = decodePcmWav(readFileSync("resources/fixtures/apple-speech-test-zh.wav"))!;
  const tone = (ms: number, amplitude: number) => {
    const samples = new Int16Array(Math.round((ms / 1000) * 16_000));
    for (let index = 0; index < samples.length; index += 1) samples[index] = Math.round(Math.sin(index / 6) * amplitude);
    return samples;
  };

  it("round-trips 16 kHz mono PCM", () => {
    const samples = tone(250, 4_000);
    expect(Array.from(decodePcmWav(encodePcmWav(samples)) ?? [])).toEqual(Array.from(samples));
    expect(decodePcmWav(Buffer.from("not a wav"))).toBeNull();
  });

  it("skips silent chunks, passes previous text and maps chunk times to the file timeline", async () => {
    setAudioQualityPreferences({ audioEnhancement: false, silenceSkip: true });
    const samples = new Int16Array(16_000 * 30);
    samples.set(speech, 0);
    samples.set(speech, 16_000 * 20);
    const calls: Array<{ index: number; previousText: string }> = [];
    const result = await transcribeWavFile({
      wav: encodePcmWav(samples),
      wavPath: "unused.wav",
      transport: "whisper-cpp",
      route: "whisper",
      boundaries: [0, 10_000, 20_000],
      plan: { overlapMs: 0, planning: { targetMs: 10_000, minMs: 5_000, maxMs: 15_000, windowMs: 2_500 } },
      runFfmpeg: async () => "",
      ffmpegPath: "",
      transcribe: async ({ index, previousText }) => {
        calls.push({ index, previousText });
        return { text: `第${index}块`, segments: [{ startMs: 0, endMs: 9_000, text: `第${index}块` }] };
      }
    });
    expect(calls.map((call) => call.index)).toEqual([0, 2]);
    expect(calls[1].previousText).toBe("第0块");
    expect(result.transcript.map((item) => [item.startMs, item.text])).toEqual([[0, "第0块"], [20_000, "第2块"]]);
    expect(result.durationMs).toBe(30_000);
  });

  it("画面上的专名只改结果，不进提示词", async () => {
    setAudioQualityPreferences({ audioEnhancement: false, silenceSkip: true });
    const seen: string[][] = [];
    const run = (snapTerms: string[]) => transcribeWavFile({
      wav: encodePcmWav(speech), wavPath: "unused.wav", transport: "whisper-cpp", route: "whisper", boundaries: [0],
      plan: { overlapMs: 0, planning: { targetMs: 10_000, minMs: 5_000, maxMs: 15_000, windowMs: 2_500 } },
      runFfmpeg: async () => "", ffmpegPath: "", glossary: ["灰度发布"], snapTerms,
      transcribe: async ({ glossary }) => {
        seen.push(glossary);
        return { text: "声文识别的难度大", segments: [{ startMs: 0, endMs: 9_000, text: "声文识别的难度大" }] };
      }
    });
    expect((await run([])).transcript[0].text).toBe("声文识别的难度大");
    expect((await run(["声纹识别"])).transcript[0].text).toBe("声纹识别的难度大");
    expect(seen).toEqual([["灰度发布"], ["灰度发布"]]);
  });
});
