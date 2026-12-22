import { describe, expect, it } from "vitest";
import { BANDS, ROWS_PER_SECOND, SyntheticMeeting } from "../src/site/gl/spectrum";

function record(seconds: number) {
  const source = new SyntheticMeeting();
  return Array.from({ length: Math.round(seconds * ROWS_PER_SECOND) }, () => {
    const line = new Float32Array(BANDS);
    const tone = source.next(line);
    return { tone, line: [...line] };
  });
}

describe("官网合成声谱", () => {
  const rows = record(20);

  it("能量始终在 0–1 内，有发言也有停顿", () => {
    const peaks = rows.map((row) => Math.max(...row.line));
    expect(Math.min(...rows.flatMap((row) => row.line))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(1);
    expect(Math.max(...peaks)).toBeGreaterThan(0.6);
    expect(Math.min(...peaks.slice(10))).toBeLessThan(0.05);
  });

  it("三位发言人都会轮到，且每次播放结果一致", () => {
    expect(new Set(rows.map((row) => row.tone))).toEqual(new Set(["a", "b", "c"]));
    expect(record(20)).toEqual(rows);
  });
});
