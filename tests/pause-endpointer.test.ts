import { describe, expect, it } from "vitest";
import {
  LIVE_CHUNK_FALLBACK_MS,
  LIVE_CHUNK_MAX_MS,
  LIVE_CHUNK_MIN_MS,
  PauseEndpointer
} from "../src/lib/pause-endpointer";

const SPEECH = 0.05;
const ROOM = 0.002;

/** 按 50 毫秒一次送入电平，返回断句器要求结束的时刻；level(ms) 给出该时刻的电平。 */
function endsAt(endpointer: PauseEndpointer, level: (ms: number) => number, stepMs = 50) {
  endpointer.startChunk();
  for (let ms = stepMs; ms <= 20_000; ms += stepMs) {
    if (endpointer.push(level(ms), ms)) return ms;
  }
  return Number.POSITIVE_INFINITY;
}

/** 先让断句器听一会儿，学到这条音轨的底噪和音量。 */
function warmedUp() {
  const endpointer = new PauseEndpointer();
  endsAt(endpointer, (ms) => (ms % 3_000 < 2_400 ? SPEECH : ROOM));
  return endpointer;
}

describe("实时转写停顿断句", () => {
  it("录满 5 秒后在第一个停顿处结束，而不是硬切在词中间", () => {
    // 6.2 秒处开始停顿。
    const end = endsAt(warmedUp(), (ms) => (ms < 6_200 ? SPEECH : ROOM));
    expect(end).toBeGreaterThanOrEqual(6_500);
    expect(end).toBeLessThanOrEqual(6_600);
  });

  it("5 秒之前的停顿不切，避免块太短", () => {
    // 2–3 秒有一次停顿，之后一直说到 7 秒。
    const end = endsAt(warmedUp(), (ms) => ((ms >= 2_000 && ms < 3_000) || ms >= 7_000 ? ROOM : SPEECH));
    expect(end).toBeGreaterThanOrEqual(7_300);
    expect(end).toBeLessThanOrEqual(7_400);
    expect(end).toBeGreaterThan(LIVE_CHUNK_MIN_MS);
  });

  it("一直没有停顿时在 12 秒上限结束", () => {
    expect(endsAt(warmedUp(), () => SPEECH)).toBe(LIVE_CHUNK_MAX_MS);
  });

  it("短于 0.3 秒的换气不算停顿", () => {
    // 6 秒处只停 150 毫秒，8 秒处才真正停下。
    const end = endsAt(warmedUp(), (ms) => ((ms >= 6_000 && ms < 6_150) || ms >= 8_000 ? ROOM : SPEECH));
    expect(end).toBeGreaterThanOrEqual(8_300);
  });

  it("整块没人说话时按原来的 8 秒结束，不产生更多空块", () => {
    expect(endsAt(warmedUp(), () => ROOM)).toBe(LIVE_CHUNK_FALLBACK_MS);
  });

  it("底噪大的环境里仍能分辨停顿", () => {
    const noisy = new PauseEndpointer();
    const noise = 0.02;
    endsAt(noisy, (ms) => (ms % 3_000 < 2_400 ? 0.08 : noise));
    const end = endsAt(noisy, (ms) => (ms < 6_000 ? 0.08 : noise));
    expect(end).toBeLessThanOrEqual(6_400);
  });

  it("电平采样被降频时退回 8 秒定长", () => {
    // 每秒才采到一次：看不清停顿。
    const end = endsAt(warmedUp(), (ms) => (ms < 6_000 ? SPEECH : ROOM), 1_000);
    expect(end).toBe(LIVE_CHUNK_FALLBACK_MS);
  });
});
