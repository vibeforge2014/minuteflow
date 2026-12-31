/**
 * Nemotron 3 Diarization 的流式运行逻辑（纯函数 + 注入的推理函数）。
 *
 * 模型直接判断每 10 毫秒有哪些人在说话（最多 8 人，允许同时说），不需要声纹聚类，
 * 所以「好，我来」这种不到 1.5 秒的话、两个人抢话都能归到人。同一个模型按攒多少声音再判
 * 分成两档：录音时用约 2 秒的一档，录完或导入时用约 30 秒的一档。
 *
 * 声谱在模型图里算；这里负责切窗、预加重、保管「说话人缓存 + 最近片段」，以及把逐帧结果
 * 整理成轮次。算法与常数移植自 sherpa-onnx 的 nemotron-diarization.cc（Apache-2.0，
 * Copyright 2026 Xiaomi Corporation），推理由调用方注入，便于单测。
 */

export const NEMOTRON_SAMPLE_RATE = 16_000;
export const NEMOTRON_SPEAKERS = 8;
/** 一帧 10 毫秒。 */
export const NEMOTRON_FRAME_MS = 10;

const HOP = 160;
const FFT = 512;
const WIN = 400;
const HIDDEN = 512;
/** 8 帧声谱合成一个编码帧（80 毫秒）。 */
const FACTOR = 8;
const CACHE = 264;
const HISTORY = (Math.floor(FFT / 2 / HOP) + 1) * HOP;
const PREEMPHASIS = Math.fround(0.97);

/** chunk / right：每步提交和向后多看的编码帧数；fifo / update：最近片段的上限和每次整理的帧数。 */
export const NEMOTRON_PROFILES = {
  /**
   * 攒够 2.3 秒判一次，录音时用。官方的 1.04 秒一档（9/4/264/222）在评测里错误率 12.2%，这一档 11.4%，
   * 处理器占用从一个核心的 46% 降到 16%，和原来逐块比声纹差不多，所以多等 1 秒。
   */
  live: { chunk: 25, right: 4, fifo: 188, update: 144 },
  /** 攒够 30.4 秒判一次，整场文件用：更准，也快得多。 */
  file: { chunk: 340, right: 40, fifo: 40, update: 300, whole: true }
};

const windowFrames = (profile) => (profile.chunk + profile.right) * FACTOR;
const committedFrames = (profile) => profile.chunk * FACTOR;

/** 凑够多少采样才能判下一步。 */
export function windowSamples(profile, first) {
  if (first || profile.whole) return (windowFrames(profile) - 1) * HOP + WIN / 2;
  return windowFrames(profile) * HOP + WIN - FFT / 2;
}

/** 这一步喂多少帧、提交多少帧、要不要更新缓存。 */
export function planChunk(profile, samples, full) {
  const valid = Math.floor(samples / HOP);
  if (profile.whole) {
    const commit = Math.min(committedFrames(profile), valid);
    return { frames: Math.min(windowFrames(profile), valid + 1), valid, commit, updateCache: valid > commit };
  }
  return { frames: valid, valid, commit: full ? committedFrames(profile) : valid, updateCache: full };
}

/** 取一段居中加窗的采样并做预加重；录音开头之前和结尾之后补零。 */
export function prepareWindow(samples, count, firstFrame, frames) {
  const start = firstFrame * HOP - FFT / 2;
  const window = new Float32Array((frames - 1) * HOP + FFT);
  const end = Math.min(count, start + window.length);
  for (let index = Math.max(0, start); index < end; index += 1) {
    const previous = index === 0 ? 0 : samples[index - 1];
    window[index - start] = Math.fround(samples[index] - Math.fround(PREEMPHASIS * previous));
  }
  return window;
}

/**
 * 缓存满了以后挑哪些帧留下：每人保留最有把握、且别人没在说的片段，另加一个静音锚点。
 * @param {Float32Array[]} probs 每个候选帧里 8 个人在说话的概率
 * @returns {Int32Array} 长度固定为 CACHE；等于 probs.length 的位置表示填静音
 */
export function selectCacheFrames(probs) {
  const count = probs.length;
  const stride = count + 1;
  const boost = Math.log(2);
  const budget = CACHE / NEMOTRON_SPEAKERS - 1;
  const scores = new Float64Array(NEMOTRON_SPEAKERS * stride).fill(-Infinity);
  const complements = new Float64Array(NEMOTRON_SPEAKERS);
  for (let frame = 0; frame < count; frame += 1) {
    let sum = 0;
    for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) {
      complements[speaker] = Math.log(Math.max(0.25, 1 - probs[frame][speaker]));
      sum += complements[speaker];
    }
    for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) {
      const probability = probs[frame][speaker];
      if (probability > 0.5) scores[speaker * stride + frame] = Math.log(probability) - complements[speaker] + sum + boost;
    }
  }
  const higher = (left, right) => scores[right] - scores[left] || left - right;
  // -Infinity 相减得 NaN，先单独比较。
  const byScore = (left, right) => (scores[left] === scores[right] ? left - right : higher(left, right));
  for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) {
    const base = speaker * stride;
    let positive = 0;
    for (let frame = 0; frame < count; frame += 1) if (scores[base + frame] > 0) positive += 1;
    for (let frame = 0; frame < count; frame += 1) {
      if (positive >= budget / 2 && scores[base + frame] <= 0) scores[base + frame] = -Infinity;
      else if (frame >= CACHE) scores[base + frame] += 0.05;
    }
    const order = Array.from({ length: count }, (_, frame) => base + frame).sort(byScore);
    const weak = Math.min(count, budget * 3 / 2);
    for (let rank = 0; rank < weak; rank += 1) {
      if (rank < budget * 3 / 4) scores[order[rank]] += 2 * boost;
      scores[order[rank]] += boost;
    }
    scores[base + count] = Infinity;
  }
  const order = Array.from({ length: scores.length }, (_, index) => index).sort(byScore).slice(0, CACHE);
  while (order.length < CACHE) order.push(scores.length);
  return Int32Array.from(order
    .map((index) => (index < scores.length && scores[index] === -Infinity ? scores.length : index))
    .sort((left, right) => left - right)
    .map((index) => (index === scores.length ? count : index % stride)));
}

const sigmoid = (value) => 1 / (1 + Math.exp(-value));

/** 说话人缓存加最近片段：每一步都作为上文一起喂给模型。 */
export class SpeakerCache {
  constructor(profile) {
    this.profile = profile;
    this.context = new Float32Array(0);
    this.cached = 0;
    this.saved = [];
  }

  get size() {
    return this.context.length / HIDDEN;
  }

  update(embeds, logits, silence) {
    const { chunk, fifo: fifoLimit, update } = this.profile;
    const end = this.size + chunk;
    const fifo = end - this.cached;
    if (fifo <= fifoLimit) {
      this.context = embeds.slice(0, end * HIDDEN);
      return;
    }
    const popped = Math.min(fifo, Math.max(update, fifo - fifoLimit));
    const candidates = this.cached + popped;
    if (candidates <= CACHE) {
      this.context = embeds.slice(0, end * HIDDEN);
      this.cached = candidates;
      return;
    }
    const probs = this.saved.slice(0, candidates);
    for (let frame = probs.length; frame < candidates; frame += 1) {
      const row = new Float32Array(NEMOTRON_SPEAKERS);
      for (let sub = 0; sub < FACTOR; sub += 1) {
        const offset = (frame * FACTOR + sub) * NEMOTRON_SPEAKERS;
        for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) row[speaker] += sigmoid(logits[offset + speaker]) / FACTOR;
      }
      probs.push(row);
    }
    const remaining = end - candidates;
    const context = new Float32Array((CACHE + remaining) * HIDDEN);
    const selected = selectCacheFrames(probs);
    this.saved = Array.from(selected, (frame, slot) => {
      const padded = frame === candidates;
      context.set(padded ? silence : embeds.subarray(frame * HIDDEN, (frame + 1) * HIDDEN), slot * HIDDEN);
      return padded ? new Float32Array(NEMOTRON_SPEAKERS) : probs[frame];
    });
    context.set(embeds.subarray(candidates * HIDDEN, end * HIDDEN), CACHE * HIDDEN);
    this.context = context;
    this.cached = CACHE;
  }
}

/**
 * 边收声音边判断谁在说话。
 * @param {(input: {samples: Float32Array, validFrames: number, context: Float32Array, contextFrames: number}) =>
 *   Promise<{logits: Float32Array, embeds: Float32Array, silence: Float32Array}>} infer 跑一步模型
 */
export class NemotronStream {
  constructor(infer, profile = NEMOTRON_PROFILES.live) {
    this.infer = infer;
    this.profile = profile;
    this.cache = new SpeakerCache(profile);
    this.audio = new Float32Array(0);
    this.length = 0;
    this.offset = 0;
    this.started = false;
    this.finished = false;
  }

  accept(samples) {
    if (this.length + samples.length > this.audio.length) {
      const grown = new Float32Array(Math.max(this.audio.length * 2, this.length + samples.length));
      grown.set(this.audio.subarray(0, this.length));
      this.audio = grown;
    }
    this.audio.set(samples, this.length);
    this.length += samples.length;
  }

  finish() {
    this.finished = true;
  }

  get pending() {
    return this.length - this.offset;
  }

  get ready() {
    return this.pending >= (this.finished ? 1 : windowSamples(this.profile, !this.started));
  }

  /** 判断下一步，返回新提交的逐帧结果：第 i 位为 1 表示第 i 个人在说话。 */
  async decode() {
    const needed = windowSamples(this.profile, !this.started);
    const available = Math.min(this.pending, needed);
    const plan = planChunk(this.profile, available, available === needed);
    const masks = [];
    if (plan.commit > 0) {
      const history = Math.min(this.offset, HISTORY);
      const from = this.offset - history;
      const samples = prepareWindow(this.audio.subarray(from, from + history + available), history + available, history / HOP, plan.frames);
      const contextFrames = this.cache.size;
      const { logits, embeds, silence } = await this.infer({
        samples, validFrames: plan.valid, context: this.cache.context, contextFrames
      });
      const base = contextFrames * FACTOR * NEMOTRON_SPEAKERS;
      for (let frame = 0; frame < plan.commit; frame += 1) {
        let mask = 0;
        for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) {
          if (logits[base + frame * NEMOTRON_SPEAKERS + speaker] > 0) mask |= 1 << speaker;
        }
        masks.push(mask);
      }
      if (plan.updateCache) this.cache.update(embeds, logits, silence);
      this.offset += plan.commit * HOP;
      this.started = true;
    }
    if (this.finished && this.pending > 0 && this.pending < HOP) {
      masks.push(0);
      this.offset = this.length;
    }
    // 已经判断过的声音不留，录一整天内存也不增长。
    if (this.offset > HISTORY && this.offset >= this.pending) {
      const from = this.offset - HISTORY;
      this.audio.copyWithin(0, from, this.length);
      this.length -= from;
      this.offset = HISTORY;
    }
    return masks;
  }
}

/**
 * 逐帧结果 → 轮次。两个人同时说话时各有一条，时间可以重叠。
 * 分几次转换时传同一个 ids，同一个人的编号前后一致。
 * @returns {Array<{speakerId: string, startMs: number, endMs: number}>} 按开始时间排序，编号按出现先后
 */
export function masksToTurns(masks, { minOnMs = 0, minOffMs = 0, offsetMs = 0, ids = new Map() } = {}) {
  const turns = [];
  for (let speaker = 0; speaker < NEMOTRON_SPEAKERS; speaker += 1) {
    const bit = 1 << speaker;
    let open = null;
    const flush = () => {
      if (open && (open.end - open.start) * NEMOTRON_FRAME_MS >= minOnMs) turns.push({ speaker, ...open });
      open = null;
    };
    for (let frame = 0; frame < masks.length; frame += 1) {
      if (!(masks[frame] & bit)) continue;
      if (open && (frame - open.end) * NEMOTRON_FRAME_MS <= minOffMs) open.end = frame + 1;
      else {
        flush();
        open = { start: frame, end: frame + 1 };
      }
    }
    flush();
  }
  turns.sort((left, right) => left.start - right.start || left.end - right.end);
  return turns.map(({ speaker, start, end }) => {
    if (!ids.has(speaker)) ids.set(speaker, `speaker-${ids.size + 1}`);
    return {
      speakerId: ids.get(speaker),
      startMs: offsetMs + start * NEMOTRON_FRAME_MS,
      endMs: offsetMs + end * NEMOTRON_FRAME_MS
    };
  });
}

/** 每个人单独说话的部分，用来取声纹：混着两个人的声音认不出是谁。 */
export function soloTurns(turns) {
  const edges = [...new Set(turns.flatMap((turn) => [turn.startMs, turn.endMs]))].sort((left, right) => left - right);
  const ordered = [...turns].sort((left, right) => left.startMs - right.startMs);
  const solo = [];
  let from = 0;
  for (let index = 0; index + 1 < edges.length; index += 1) {
    const [startMs, endMs] = [edges[index], edges[index + 1]];
    while (from < ordered.length && ordered[from].endMs <= startMs) from += 1;
    const speaking = [];
    for (let at = from; at < ordered.length && ordered[at].startMs < endMs; at += 1) {
      if (ordered[at].endMs > startMs) speaking.push(ordered[at]);
    }
    if (speaking.length !== 1) continue;
    const last = solo.at(-1);
    if (last && last.speakerId === speaking[0].speakerId && last.endMs === startMs) last.endMs = endMs;
    else solo.push({ speakerId: speaking[0].speakerId, startMs, endMs });
  }
  return solo;
}
