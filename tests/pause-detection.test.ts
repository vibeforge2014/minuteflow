import { describe, expect, it } from "vitest";
import { detectPauseMidpoints } from "../electron/services/chunk-planning.mjs";

const RATE = 16_000;

/** 按「毫秒时长 + 振幅」拼出一段信号；noise 为叠加的底噪振幅。 */
function signal(parts: Array<[number, number]>, noise = 0) {
  const total = parts.reduce((sum, [ms]) => sum + Math.round((ms * RATE) / 1000), 0);
  const samples = new Int16Array(total);
  let offset = 0;
  let seed = 1;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 1_073_741_824 - 1;
  };
  for (const [ms, amplitude] of parts) {
    const length = Math.round((ms * RATE) / 1000);
    for (let index = 0; index < length; index += 1) {
      const tone = amplitude * Math.sin((2 * Math.PI * 220 * (offset + index)) / RATE);
      samples[offset + index] = Math.round((tone + noise * random()) * 32767);
    }
    offset += length;
  }
  return samples;
}

describe("自适应停顿检测", () => {
  it("安静录音：在两句话之间找到停顿中点", () => {
    const samples = signal([[2_000, 0.3], [600, 0], [2_000, 0.3], [600, 0], [2_000, 0.3]]);
    const pauses = detectPauseMidpoints(samples, RATE);
    expect(pauses).toHaveLength(2);
    expect(Math.abs(pauses[0] - 2_300)).toBeLessThan(60);
    expect(Math.abs(pauses[1] - 4_900)).toBeLessThan(60);
  });

  it("底噪高于 -35 dBFS 的会议室：固定门限找不到的停顿仍能找到", () => {
    // 底噪约 -29 dBFS，人声约 -13 dBFS。
    const samples = signal([[2_000, 0.3], [600, 0], [2_000, 0.3], [600, 0], [2_000, 0.3]], 0.06);
    const pauses = detectPauseMidpoints(samples, RATE);
    expect(pauses).toHaveLength(2);
    expect(Math.abs(pauses[0] - 2_300)).toBeLessThan(90);
  });

  it("录得很轻（整体低于 -35 dBFS）：不会把整段都当成停顿", () => {
    const samples = signal([[2_000, 0.012], [600, 0], [2_000, 0.012], [600, 0], [2_000, 0.012]]);
    const pauses = detectPauseMidpoints(samples, RATE);
    expect(pauses).toHaveLength(2);
  });

  it("短于 300 毫秒的换气不算停顿", () => {
    const samples = signal([[2_000, 0.3], [150, 0], [2_000, 0.3], [600, 0], [2_000, 0.3]]);
    expect(detectPauseMidpoints(samples, RATE)).toHaveLength(1);
  });

  it("纯噪声、纯静音或一直有人说话时不下结论", () => {
    expect(detectPauseMidpoints(signal([[5_000, 0]], 0.05), RATE)).toEqual([]);
    expect(detectPauseMidpoints(new Int16Array(RATE * 5), RATE)).toEqual([]);
    expect(detectPauseMidpoints(signal([[5_000, 0.3]]), RATE)).toEqual([]);
  });

  it("贴近结尾的停顿不参与切界", () => {
    const samples = signal([[3_000, 0.3], [400, 0]]);
    expect(detectPauseMidpoints(samples, RATE)).toEqual([]);
  });
});
