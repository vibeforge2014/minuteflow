import { describe, expect, it } from "vitest";
import {
  barHeights,
  conclusionMarkers,
  createSpringField,
  nearestMarker,
  NO_SPEAKER,
  sortedSpeech,
  speakerBins,
  speechAt
} from "../src/lib/soundscape";
import { SPEAKER_COLORS, speakerColor } from "../src/lib/speaker-color";
import type { TranscriptSegment } from "../src/types";

const segment = (id: string, speakerId: string, startMs: number, endMs: number): TranscriptSegment => ({
  id, speakerId, speakerName: speakerId, startMs, endMs, text: id, status: "final", track: "microphone"
});
const colorOf = (id: string) => SPEAKER_COLORS.indexOf(speakerColor(id));

describe("回放声音全景", () => {
  it("每根柱子归给说得最久的人，没人说话的留空", () => {
    const speech = sortedSpeech([
      segment("b", "guest", 1_600, 3_000),
      segment("a", "me", 0, 1_600),
      segment("empty", "me", 3_500, 3_500)
    ]);
    expect(speech.map((item) => item.id)).toEqual(["a", "b"]);
    expect([...speakerBins(speech, 4_000, 4)]).toEqual([colorOf("me"), colorOf("me"), colorOf("guest"), NO_SPEAKER]);
  });

  it("段落超出录音时长、时长未知或宽度为零都不越界", () => {
    const speech = [segment("a", "me", 500, 99_000)];
    expect([...speakerBins(speech, 1_000, 2)]).toEqual([NO_SPEAKER, colorOf("me")]);
    expect([...speakerBins(speech, 0, 2)]).toEqual([NO_SPEAKER, NO_SPEAKER]);
    expect(speakerBins(speech, 1_000, 0)).toHaveLength(0);
  });

  it("波形按绝对时间对齐：比播放器短时后半段留在底线，不拉伸", () => {
    const bins = new Uint8Array(4).fill(NO_SPEAKER);
    const heights = barHeights({ peaks: Uint8Array.from([255, 128]), durationMs: 2_000 }, bins, 4_000);
    expect(heights[0]).toBe(1);
    expect(heights[1]).toBeCloseTo(0.5, 1);
    expect(heights[2]).toBeLessThan(0.1);
    expect(heights[3]).toBeLessThan(0.1);
  });

  it("没有波形时只区分有话和没话", () => {
    const heights = barHeights(null, Uint8Array.from([0, NO_SPEAKER, 2]), 3_000);
    expect(heights[0]).toBe(heights[2]);
    expect(heights[0]).toBeGreaterThan(heights[1]);
  });

  it("按时间找到正在说的段落，重叠时取后开口的人", () => {
    const speech = sortedSpeech([segment("long", "me", 0, 10_000), segment("cut-in", "guest", 4_000, 5_000)]);
    expect(speechAt(speech, 1_000)?.id).toBe("long");
    expect(speechAt(speech, 4_500)?.id).toBe("cut-in");
    expect(speechAt(speech, 7_000)?.id).toBe("long");
    expect(speechAt(speech, 10_000)).toBeNull();
    expect(speechAt([], 0)).toBeNull();
  });

  it("结论标记优先用标题，跳过没有出处或越界的，吸附只在容差内", () => {
    const markers = conclusionMarkers(["全文一", "全文二", "全文三", "全文四"], [1_000, null, 90_000, 3_000], ["标题一", null, null, null], 10_000);
    expect(markers).toEqual([{ ms: 1_000, text: "标题一" }, { ms: 3_000, text: "全文四" }]);
    expect(nearestMarker(markers, 2_800, 300)?.ms).toBe(3_000);
    expect(nearestMarker(markers, 2_000, 300)).toBeNull();
  });

  it("弹簧会收敛并停下，长帧不发散", () => {
    const field = createSpringField(2);
    field.target.set([1, 0.5]);
    let frames = 0;
    while (field.advance(frames === 3 ? 5 : 1 / 60)) {
      expect(Math.abs(field.value[0])).toBeLessThan(1.6);
      frames += 1;
      expect(frames).toBeLessThan(120);
    }
    expect([...field.value]).toEqual([1, 0.5]);
    expect(field.advance(1 / 60)).toBe(false);
  });
});
