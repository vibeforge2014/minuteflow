import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { decodePcmWav, encodePcmWav } from "../electron/services/file-transcription.mjs";
import { isNonSpeech, isNonSpeechWav } from "../electron/services/speech-activity.mjs";
import { setAudioQualityPreferences } from "../electron/services/audio-quality.mjs";

const speech = decodePcmWav(readFileSync("resources/fixtures/apple-speech-test-zh.wav"))!;
const hum = Int16Array.from({ length: 8 * 16000 }, (_, i) => Math.sin(i * Math.PI / 160) * 2500);
const nativeAvailable = (() => {
  try { return !!createRequire(import.meta.url)("sherpa-onnx-node").Vad; } catch { return false; }
})();

afterEach(() => setAudioQualityPreferences({ silenceSkip: true }));

describe("本机人声检测", () => {
  it("短回应、解析失败、关闭跳过时放行", async () => {
    expect(await isNonSpeechWav(Buffer.from("not PCM"))).toBe(false);
    expect(await isNonSpeechWav(encodePcmWav(hum.slice(0, 3000)))).toBe(false);
    setAudioQualityPreferences({ silenceSkip: false });
    expect(await isNonSpeechWav(encodePcmWav(hum))).toBe(false);
  });

  it.skipIf(!nativeAvailable)("预览和定稿都跳过持续噪声、敲击，保留低音量人声，轨道之间不串状态", async () => {
    let seed = 101;
    const noise = Float32Array.from(hum, (_, i) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 2 ** 32 - .5) * .06 + (i % 6400 < 10 ? .38 : 0);
    });
    expect(await isNonSpeech(noise)).toBe(true);
    expect(await isNonSpeechWav(encodePcmWav(speech.map((n) => n * .005)))).toBe(false);
    expect(await isNonSpeechWav(encodePcmWav(hum))).toBe(true);
    expect(await isNonSpeech(Float32Array.from(speech, (n) => n / 32768))).toBe(false);
  });

  it.skipIf(!nativeAvailable)("休息后开口即恢复，重叠里的旧人声不使下一块误判", async () => {
    const samples = new Int16Array(30 * 16000);
    samples.set(hum, 0);
    samples.set(speech, samples.length - speech.length);
    expect(await isNonSpeechWav(encodePcmWav(samples))).toBe(false);
    const overlap = new Int16Array(10 * 16000);
    overlap.set(speech.slice(0, 32000));
    overlap.set(hum, 32000);
    expect(await isNonSpeechWav(encodePcmWav(overlap), { leadingMs: 2000 })).toBe(true);
  });
});
