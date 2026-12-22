import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoudnessMeter, createWaveformReader, extractWaveform, toPeaks } from "../electron/services/waveform.mjs";

function pcm(values: number[]) {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => buffer.writeInt16LE(value, index * 2));
  return buffer;
}

describe("回放波形", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "waveform-test-")); });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("PCM 块从样本中间断开也不影响结果，含负值", () => {
    const data = pcm([16_384, -16_384, 1, -1, -32_768, 32_767, 300]);
    const whole = createLoudnessMeter(2);
    whole.push(data);
    const split = createLoudnessMeter(2);
    for (const byte of data) split.push(Buffer.from([byte]));
    const expected = whole.finish();
    expect(split.finish()).toEqual(expected);
    expect(expected.samples).toBe(7);
    expect(expected.frames[0]).toBeCloseTo(0.5, 5);
    expect(expected.frames).toHaveLength(4);
  });

  it("短促的声音不会被平均掉，全程静音不放大底噪", () => {
    const frames = new Array(1_000).fill(0.001);
    for (let index = 400; index < 440; index += 1) frames[index] = 0.2;
    const peaks = toPeaks(frames, 100);
    expect(peaks).toHaveLength(100);
    expect(peaks[41]).toBe(255);
    expect(peaks[10]).toBeLessThan(30);
    expect([...toPeaks(new Array(50).fill(0.0001), 10)]).toEqual(new Array(10).fill(0));
    expect(toPeaks([], 10)).toHaveLength(0);
  });

  it("真实音频：时长与响度来自解码结果", async () => {
    const filePath = path.join(__dirname, "..", "resources", "fixtures", "apple-speech-test-zh.wav");
    const waveform = await extractWaveform({ ffmpegPath: ffmpeg.path, filePath, signal: undefined });
    expect(waveform.durationMs).toBeGreaterThan(500);
    expect(Math.max(...waveform.peaks)).toBe(255);
  });

  it("损坏的文件报错而不是返回空波形", async () => {
    const filePath = path.join(directory, "broken.m4a");
    await writeFile(filePath, "not audio");
    await expect(extractWaveform({ ffmpegPath: ffmpeg.path, filePath, signal: undefined })).rejects.toThrow("波形解码失败");
  });

  it("并发共用一次解码、命中缓存、文件变化后重算、切换录音时中止上一份", async () => {
    const first = path.join(directory, "a");
    const second = path.join(directory, "b");
    await writeFile(first, "1");
    await writeFile(second, "2");
    const pending: Array<() => void> = [];
    const extract = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<{ peaks: Uint8Array; durationMs: number }>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      pending.push(() => resolve({ peaks: new Uint8Array(1), durationMs: 1 }));
    }));
    const read = createWaveformReader(extract as never);
    const load = (filePath: string) => read({ ffmpegPath: "", filePath });

    const pair = [load(first), load(first)];
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]();
    await Promise.all(pair);
    await load(first);
    expect(extract).toHaveBeenCalledTimes(1);

    await writeFile(first, "changed");
    const stale = expect(load(first)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const next = load(second);
    await stale;
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2]();
    await expect(next).resolves.toMatchObject({ durationMs: 1 });
  });
});
