/**
 * 录音时分清谁在说话（纯逻辑，不碰进程和界面）。
 *
 * SpeakerTimeline 在独立进程里：把陆续送来的声音交给 Nemotron，再把结果换算到会议时间轴。
 * SpeakerRoster 在主进程里：记住这场会有哪些人、各自什么时候说过话，给转写贴标签。
 */
import { masksToTurns, NEMOTRON_FRAME_MS, NEMOTRON_PROFILES, NEMOTRON_SAMPLE_RATE, NemotronStream } from "./nemotron-diarization.mjs";
import { isNamedSpeaker, UNSURE_SPEAKER } from "../../shared/speakers.mjs";

/** 送来的声音比上一段晚了这么多，说明中间暂停过，重新对一次时间。 */
const ANCHOR_GAP_MS = 300;
/** 断开不到这么久算同一次说话。 */
const TURN_GAP_MS = 200;
/** 不到这么久的响动不算说话。 */
const TURN_MIN_MS = 100;
/** 累计说够这么久才算会上多了一个人，避免把一声咳嗽当成新的发言人。 */
const PERSON_MIN_MS = 300;

/** 录音时分清的人在转写里的编号。 */
export const LIVE_VOICE_ID = /^(?:remote-)?voice-(\d+)$/;

/**
 * 接着录一场会：上一段已经分出几个人时，这一段的人接着往后编号，不冒充前面的人；
 * 前面只有一个没写名字的「我」时，当作同一个人继续。
 */
export function firstVoiceNumber(transcript, remote) {
  const known = new Map();
  for (const segment of transcript ?? []) {
    const number = Number(LIVE_VOICE_ID.exec(segment.speakerId)?.[1]);
    if (number && segment.speakerId.startsWith("remote-") === remote) known.set(number, segment.speakerName);
  }
  const alone = known.size < 2 && ![...known.values()].some(isNamedSpeaker);
  return alone ? 0 : Math.max(0, ...known.keys());
}

const toMs = (samples) => (samples / NEMOTRON_SAMPLE_RATE) * 1_000;

/** 声音 → 会议时间轴上的「谁从几点说到几点」。 */
export class SpeakerTimeline {
  constructor(infer, profile = NEMOTRON_PROFILES.live) {
    this.stream = new NemotronStream(infer, profile);
    this.received = 0;
    this.frames = 0;
    /** 从 fromMs（收到的声音里的位置）起，加上 offsetMs 就是会议时间。 */
    this.anchors = [];
  }

  /** atMs：这段声音第一个采样在会议时间轴上的位置。 */
  accept(samples, atMs) {
    const fromMs = toMs(this.received);
    const offsetMs = atMs - fromMs;
    const last = this.anchors.at(-1);
    // 声音只会晚到不会早到：取见过的最小偏移，一次卡顿不会把后面的时间都带歪。
    if (!last || offsetMs > last.offsetMs + ANCHOR_GAP_MS) this.anchors.push({ fromMs, offsetMs });
    else last.offsetMs = Math.min(last.offsetMs, offsetMs);
    this.stream.accept(samples);
    this.received += samples.length;
  }

  finish() {
    this.stream.finish();
  }

  /** 还没判断的声音有多长。正常不超过一个窗口，越积越多就是跟不上了。 */
  get backlogMs() {
    return toMs(this.stream.pending);
  }

  get ready() {
    return this.stream.ready;
  }

  #split(startMs, endMs) {
    const parts = [];
    this.anchors.forEach((anchor, index) => {
      const from = Math.max(startMs, anchor.fromMs);
      const to = Math.min(endMs, this.anchors[index + 1]?.fromMs ?? Infinity);
      if (to > from) parts.push({ startMs: Math.round(from + anchor.offsetMs), endMs: Math.round(to + anchor.offsetMs) });
    });
    return parts;
  }

  /** 判断下一步。speaker 是模型里的位置（0–7），整场不变。 */
  async decode() {
    const masks = await this.stream.decode();
    const fromMs = this.frames * NEMOTRON_FRAME_MS;
    this.frames += masks.length;
    const ids = new Map(Array.from({ length: 8 }, (_, speaker) => [speaker, speaker]));
    const turns = masksToTurns(masks, { minOffMs: TURN_GAP_MS, offsetMs: fromMs, ids })
      .flatMap(({ speakerId, startMs, endMs }) => this.#split(startMs, endMs).map((part) => ({ speaker: speakerId, ...part })));
    const throughMs = this.frames * NEMOTRON_FRAME_MS;
    const anchor = this.anchors.findLast((item) => item.fromMs < throughMs) ?? { offsetMs: 0 };
    return { turns, throughMs: Math.round(throughMs + anchor.offsetMs) };
  }
}

/** 会上有哪些人、谁什么时候说过话。编号按开口先后。 */
export class SpeakerRoster {
  /** after：这场会前面几段已经用到的编号，从它后面接着编。 */
  constructor({ remote = false, after = 0 } = {}) {
    this.remote = remote;
    this.after = after;
    this.names = new Map();
    this.throughMs = 0;
    this.voices = new Map();
    this.turns = [];
  }

  add({ turns, throughMs }) {
    for (const turn of turns) {
      const last = this.turns.findLast((item) => item.speaker === turn.speaker);
      if (last && turn.startMs - last.endMs <= TURN_GAP_MS) last.endMs = Math.max(last.endMs, turn.endMs);
      else this.turns.push({ ...turn });
      const voice = this.voices.get(turn.speaker) ?? { spokenMs: 0, number: 0 };
      voice.spokenMs += turn.endMs - turn.startMs;
      if (!voice.number && voice.spokenMs >= PERSON_MIN_MS) voice.number = 1 + Math.max(this.after, ...[...this.voices.values()].map((item) => item.number));
      this.voices.set(turn.speaker, voice);
    }
    this.throughMs = Math.max(this.throughMs, throughMs);
  }

  #id(number) {
    return `${this.remote ? "remote-" : ""}voice-${number}`;
  }

  /** 会上有人写了名字，之后的话直接用这个名字。 */
  rename(id, name) {
    this.names.set(id, name);
  }

  /** 只听到一个人时叫「我」（线上会议的远端叫「远端发言人」），有第二个人开口才编号。写过名字的用名字。 */
  get people() {
    const known = [...this.voices.values()].filter((voice) => voice.number).sort((left, right) => left.number - right.number);
    const prefix = this.remote ? "远端发言人" : "发言人";
    const alone = known.length === 1 && !this.after;
    return known.map(({ number }) => {
      const id = this.#id(number);
      return { id, name: this.names.get(id) ?? (alone ? (this.remote ? prefix : "我") : `${prefix}${number}`) };
    });
  }

  /** 某段时间里谁在说，带上编号和名字。 */
  between(startMs, endMs) {
    const people = new Map(this.people.map((person) => [person.id, person]));
    return this.turns
      .filter((turn) => turn.startMs < endMs && turn.endMs > startMs && turn.endMs - turn.startMs >= TURN_MIN_MS)
      .flatMap((turn) => {
        const person = people.get(this.#id(this.voices.get(turn.speaker)?.number));
        return person ? [{ speakerId: person.id, speakerName: person.name, startMs: turn.startMs, endMs: turn.endMs }] : [];
      })
      .sort((left, right) => left.startMs - right.startMs);
  }

  /** 这段时间一个人都没听出来时，转写该写谁。 */
  get fallback() {
    const [only, second] = this.people;
    return only && !second ? { speakerId: only.id, speakerName: only.name } : UNSURE_SPEAKER;
  }
}
