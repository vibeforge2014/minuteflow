/**
 * 声谱数据源：每一步产出一行频谱（低频 → 高频），交给粒子声场当作地形的高度。
 *
 * - SyntheticMeeting：三位发言人轮流说话的合成声谱（音节包络 × 三个共振峰），
 *   与页面其他演示共用同一组发言人和颜色；同样的步数永远得到同样的结果。
 * - MicrophoneSpectrum：访客点击后才启用的真实麦克风。只读取频谱数值，
 *   不录制、不保存、不发送；stop() 立即释放麦克风。
 */

export const BANDS = 64;
/** 每秒产出的频谱行数：地形向远处流动的速度由它决定。 */
export const ROWS_PER_SECOND = 34;

export type Tone = "a" | "b" | "c";

export interface SpectrumSource {
  /** 写入一行 0–1 的能量，返回这一行属于哪位发言人。 */
  next(out: Float32Array): Tone;
}

export const speakers: { name: string; tone: Tone }[] = [
  { name: "林舟", tone: "a" },
  { name: "陈曦", tone: "b" },
  { name: "王岚", tone: "c" }
];

/** 发言顺序与每轮时长（秒）：长短不一，听起来才像一场会；打开页面时轮到林舟。 */
const turns: { speaker: number; seconds: number }[] = [
  { speaker: 1, seconds: 2.2 },
  { speaker: 2, seconds: 3 },
  { speaker: 0, seconds: 3.6 },
  { speaker: 1, seconds: 2.4 },
  { speaker: 0, seconds: 1.8 },
  { speaker: 2, seconds: 2.6 }
];
const PAUSE_SECONDS = 0.42;

/** 每位发言人的共振峰偏移：音色不同，山脊的位置就不同。 */
const timbre = [0, 0.05, 0.09];

function hash(n: number) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

const bump = (x: number, center: number, width: number) => Math.exp(-(((x - center) / width) ** 2));

export class SyntheticMeeting implements SpectrumSource {
  private turn = 0;
  private elapsed = 0;
  private syllable = 0;
  private syllableAge = 0;
  private level = 0;
  private formants = [0.12, 0.42, 0.74];

  next(out: Float32Array): Tone {
    const dt = 1 / ROWS_PER_SECOND;
    const current = turns[this.turn % turns.length];
    this.elapsed += dt;
    this.syllableAge += dt;

    // 每个音节 0.13–0.26 秒，响度与元音各不相同。
    const length = 0.13 + hash(this.syllable * 3.1) * 0.13;
    if (this.syllableAge > length) {
      this.syllableAge = 0;
      this.syllable += 1;
    }

    const speaking = this.elapsed < current.seconds;
    const loudness = 0.45 + hash(this.syllable * 1.7) * 0.55;
    const shape = Math.sin(Math.min(1, this.syllableAge / length) * Math.PI);
    const target = speaking ? loudness * (0.35 + shape * 0.65) : 0;
    this.level += (target - this.level) * (target > this.level ? 0.55 : 0.28);

    const shift = timbre[current.speaker];
    const vowel = [
      0.05 + hash(this.syllable * 5.3) * 0.16 + shift,
      0.3 + hash(this.syllable * 7.9) * 0.24 + shift,
      0.68 + hash(this.syllable * 11.3) * 0.16
    ];
    for (let i = 0; i < 3; i += 1) this.formants[i] += (vowel[i] - this.formants[i]) * 0.3;

    for (let band = 0; band < BANDS; band += 1) {
      const x = band / (BANDS - 1);
      const harmonic = 0.82 + 0.18 * Math.sin(band * 1.9 + this.syllable);
      const energy =
        bump(x, this.formants[0], 0.1) +
        bump(x, this.formants[1], 0.075) * 0.72 +
        bump(x, this.formants[2], 0.06) * 0.42;
      out[band] = Math.min(1, energy * harmonic * this.level);
    }

    if (this.elapsed > current.seconds + PAUSE_SECONDS) {
      this.elapsed = 0;
      this.turn += 1;
    }
    return speakers[current.speaker].tone;
  }
}

export class MicrophoneSpectrum implements SpectrumSource {
  private readonly bins: Uint8Array<ArrayBuffer>;

  private constructor(
    private readonly stream: MediaStream,
    private readonly context: AudioContext,
    private readonly analyser: AnalyserNode
  ) {
    this.bins = new Uint8Array(analyser.frequencyBinCount);
  }

  static async open() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true }
    });
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.55;
    // 只接到分析节点，不接扬声器，也没有任何录制节点。
    context.createMediaStreamSource(stream).connect(analyser);
    await context.resume();
    return new MicrophoneSpectrum(stream, context, analyser);
  }

  next(out: Float32Array): Tone {
    this.analyser.getByteFrequencyData(this.bins);
    const hzPerBin = this.context.sampleRate / this.analyser.fftSize;
    for (let band = 0; band < BANDS; band += 1) {
      // 对数频率轴：人声集中的 90 Hz–6 kHz 占满整幅地形。
      const hz = 90 * (6000 / 90) ** (band / (BANDS - 1));
      const position = Math.min(this.bins.length - 2, hz / hzPerBin);
      const base = Math.floor(position);
      const value = this.bins[base] + (this.bins[base + 1] - this.bins[base]) * (position - base);
      out[band] = Math.min(1, Math.max(0, (value / 255 - 0.3) / 0.6)) ** 1.25;
    }
    return "a";
  }

  stop() {
    this.stream.getTracks().forEach((track) => track.stop());
    void this.context.close().catch(() => undefined);
  }
}
