/**
 * 实时转写的停顿断句（纯逻辑，无浏览器依赖）。
 *
 * 以前每 8 秒硬切一块：切点经常落在一个词中间，块首块尾的字容易认错或丢掉。
 * 现在一块录到 5 秒以后，等说话人停顿（约 0.3 秒）再切，最长 12 秒；切点落在停顿里，
 * 词不会被切成两半，说完一句就能送去识别，平均上屏也更快。
 *
 * 停顿的门限随这条音轨自己的底噪和音量浮动，状态跨块保留（见 detectPauseMidpoints 的同一思路）。
 * 电平采样被系统降频（窗口在后台时定时器会被拉长到约 1 秒）时看不清停顿，退回 8 秒定长。
 */

/** 一块至少录这么久才允许在停顿处切。 */
export const LIVE_CHUNK_MIN_MS = 5_000;
/** 一直没等到停顿时的硬上限。 */
export const LIVE_CHUNK_MAX_MS = 12_000;
/** 无法判断停顿（没有电平、采样被降频、整块没人说话）时沿用的定长。 */
export const LIVE_CHUNK_FALLBACK_MS = 8_000;
/** 电平低于门限持续这么久算一次停顿。 */
const PAUSE_HOLD_MS = 300;
/** 相邻两次采样间隔超过它，说明采样被降频，本块不再按停顿切。 */
const MAX_SAMPLE_GAP_MS = 250;
/** 本块内电平高于门限的采样达到这个数，才认为有人说话。 */
const SPEECH_MIN_SAMPLES = 3;

/** 估计底噪与音量用的最近采样数（50 毫秒一次，约 10 秒）。 */
const LEVEL_WINDOW = 200;
/** 窗口里至少有这么多采样才下判断。 */
const LEVEL_WINDOW_MIN = 40;
/** 人声与底噪至少相差这么多才分得清停顿；分不清时退回定长。 */
const MIN_RANGE_DB = 10;
const LEVEL_MIN_DB = -90;
/** 门限最多沿用这么多次采样（约 1 分钟）。 */
const THRESHOLD_MAX_AGE = 1_200;

export class PauseEndpointer {
  /** 最近的电平（dB），跨块保留。 */
  private levels: number[] = [];
  private quietSinceMs: number | null = null;
  private lastSampleMs: number | null = null;
  private speechSamples = 0;
  private degraded = false;

  /** 开始录新的一块：断句计时清零，底噪与音量估计保留。 */
  startChunk() {
    this.quietSinceMs = null;
    this.lastSampleMs = null;
    this.speechSamples = 0;
    this.degraded = false;
  }

  /** 最近一次算得出的门限及其年龄（采样数）。 */
  private lastThreshold: number | null = null;
  private lastThresholdAge = 0;

  /**
   * 当前的停顿门限（dB）；分不清人声和底噪时返回 null。
   * 最近 10 秒全是人声（一口气说很久）或全是底噪（长时间没人说话）时窗口里只剩一种电平，
   * 这时沿用上一次算出的门限（最多约 1 分钟），而不是当作无法判断。
   */
  private threshold() {
    this.lastThresholdAge += 1;
    if (this.levels.length >= LEVEL_WINDOW_MIN) {
      const sorted = [...this.levels].sort((left, right) => left - right);
      // 底噪取第 10 百分位，人声取第 95 百分位，与会后切块的 detectPauseMidpoints 一致。
      const floorDb = sorted[Math.floor((sorted.length - 1) * 0.1)];
      const peakDb = sorted[Math.floor((sorted.length - 1) * 0.95)];
      const range = peakDb - floorDb;
      if (range >= MIN_RANGE_DB) {
        this.lastThreshold = Math.min(floorDb + Math.min(15, Math.max(4, range * 0.35)), peakDb - 6);
        this.lastThresholdAge = 0;
      }
    }
    return this.lastThresholdAge <= THRESHOLD_MAX_AGE ? this.lastThreshold : null;
  }

  /**
   * 送入一次电平采样。
   * @param rms 线性 RMS（0–1）
   * @param elapsedMs 本块已录时长
   * @returns 现在是否应该结束这一块
   */
  push(rms: number, elapsedMs: number) {
    const level = Math.max(LEVEL_MIN_DB, 20 * Math.log10(Math.max(rms, 1e-6)));
    if (this.lastSampleMs !== null && elapsedMs - this.lastSampleMs > MAX_SAMPLE_GAP_MS) this.degraded = true;
    this.lastSampleMs = elapsedMs;
    this.levels.push(level);
    if (this.levels.length > LEVEL_WINDOW) this.levels.shift();

    const threshold = this.threshold();
    if (threshold !== null && level >= threshold) {
      this.speechSamples += 1;
      this.quietSinceMs = null;
    } else if (threshold !== null && this.quietSinceMs === null) {
      this.quietSinceMs = elapsedMs;
    }
    const inPause = this.quietSinceMs !== null && elapsedMs - this.quietSinceMs >= PAUSE_HOLD_MS;

    if (elapsedMs >= LIVE_CHUNK_MAX_MS) return true;
    // 采样被降频，或人声与底噪分不清（纯噪声、整段静音、噪声盖过人声）：按 8 秒定长。
    if (this.degraded || threshold === null) return elapsedMs >= LIVE_CHUNK_FALLBACK_MS;
    if (this.speechSamples >= SPEECH_MIN_SAMPLES) return elapsedMs >= LIVE_CHUNK_MIN_MS && inPause;
    // 整块没人说话：按原来的 8 秒节奏结束，不产生更多的空块；此刻正好有人开口就继续等停顿。
    return elapsedMs >= LIVE_CHUNK_FALLBACK_MS && inPause;
  }
}
