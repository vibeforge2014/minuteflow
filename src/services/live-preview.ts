/**
 * 边说边出字：从录音流里取 16 kHz 采样，每说满约 1 秒就把当前这一块整块重新识别一遍。
 *
 * - 由音频数据驱动，不用定时器，窗口放到后台也照常；
 * - 同时只有一次识别在途，两条音轨都有人说话时轮流；没有人声就不识别；
 * - 一次识别超过 1 秒就放慢到每 2 秒，还跟不上就在本场关掉，录音和定稿不受影响。
 */
import { agreedPrefix, type LivePreviewEntry } from "../lib/live-preview";
import type { AudioTrackKind } from "../types";
import { computeAudioActivity, isQuietActivity } from "./audio-activity";
import tapUrl from "./pcm-tap.worklet.js?url&no-inline";

const SAMPLE_RATE = 16_000;
const FAST_STEP_MS = 1_000;
const SLOW_STEP_MS = 2_000;
/** 放慢之后仍连续这么多次跟不上，或连续这么多次失败，就停止预览。 */
const GIVE_UP_AFTER = 3;

type Track = Exclude<AudioTrackKind, "mixed">;

interface Block {
  key: string;
  track: Track;
  startMs: number;
  frames: Float32Array[];
  length: number;
  /** 最近一次送去识别时的长度，以及听到人声的范围（采样数）。 */
  decoded: number;
  voicedFrom: number;
  voicedTo: number;
  sealed: boolean;
  heard: string;
  stable: string;
  tentative: string;
}

export interface LivePreviewOptions {
  recognize(samples: Float32Array): Promise<{ text: string }>;
  publish(entries: LivePreviewEntry[]): void;
  /** 跟不上或识别失败，本场不再预览。 */
  onGiveUp(reason: string): void;
  now?(): number;
}

export const previewBlockKey = (track: AudioTrackKind, startMs: number) => `${track}:${startMs}`;

/** 预览的调度：什么时候识别哪一块、结果归到哪一块。不碰浏览器音频接口，可单独测试。 */
export class LivePreviewScheduler {
  private blocks = new Map<string, Block>();
  private open = new Map<Track, Block>();
  private busy = false;
  private closed = false;
  private stepMs = FAST_STEP_MS;
  private strikes = 0;
  private failures = 0;
  private completed = 0;
  private lastTrack: Track | null = null;

  constructor(private options: LivePreviewOptions) {}

  private now() {
    return this.options.now?.() ?? performance.now();
  }

  begin(track: Track, startMs: number) {
    if (this.closed) return;
    const block: Block = {
      key: previewBlockKey(track, startMs), track, startMs, frames: [], length: 0, decoded: 0,
      voicedFrom: -1, voicedTo: 0, sealed: false, heard: "", stable: "", tentative: ""
    };
    this.blocks.set(block.key, block);
    this.open.set(track, block);
  }

  /** 这一块录完了：不再收音频，末尾没识别过的部分再识别一次，然后等定稿。 */
  seal(track: Track) {
    const block = this.open.get(track);
    if (!block) return;
    this.open.delete(track);
    block.sealed = true;
    if (block.voicedFrom < 0) this.blocks.delete(block.key);
    this.pump();
  }

  /** 定稿到了，或这一块作废：撤掉它的预览。 */
  settle(key: string) {
    const block = this.blocks.get(key);
    if (!block) return;
    this.blocks.delete(key);
    if (this.open.get(block.track) === block) this.open.delete(block.track);
    if (block.heard) this.publish();
  }

  push(track: Track, frame: Float32Array) {
    const block = this.open.get(track);
    if (this.closed || !block) return;
    block.frames.push(frame);
    if (!isQuietActivity(computeAudioActivity(frame))) {
      if (block.voicedFrom < 0) block.voicedFrom = block.length;
      block.voicedTo = block.length + frame.length;
    }
    block.length += frame.length;
    this.pump();
  }

  close() {
    this.closed = true;
    this.blocks.clear();
    this.open.clear();
  }

  private due(block: Block) {
    if (block.voicedTo <= block.decoded) return false;
    return block.sealed || block.length - block.decoded >= (this.stepMs * SAMPLE_RATE) / 1_000;
  }

  private pump() {
    if (this.busy || this.closed) return;
    const due = [...this.blocks.values()].filter((block) => this.due(block));
    // 录完的块先收尾；两条音轨都在说话时轮流。
    const block = due.find((item) => item.sealed) ?? due.find((item) => item.track !== this.lastTrack) ?? due[0];
    if (!block) return;
    const samples = new Float32Array(block.length);
    let offset = 0;
    for (const frame of block.frames) {
      samples.set(frame, offset);
      offset += frame.length;
    }
    block.frames = block.sealed ? [] : [samples];
    block.decoded = block.length;
    this.lastTrack = block.track;
    this.busy = true;
    const startedAt = this.now();
    // block.frames 还留着同一份采样，交给 IPC 时会复制，不能转移所有权。
    this.options.recognize(samples).then(({ text }) => {
      this.failures = 0;
      this.pace(this.now() - startedAt);
      this.accept(block, text);
    }, (error: unknown) => {
      this.failures += 1;
      if (this.failures >= GIVE_UP_AFTER) this.giveUp(error instanceof Error ? error.message : "预览识别失败。");
    }).finally(() => {
      this.busy = false;
      this.pump();
    });
  }

  /** 按识别耗时决定节奏；第一次包含载入模型，不算。 */
  private pace(elapsedMs: number) {
    this.completed += 1;
    if (this.completed === 1) return;
    if (elapsedMs <= this.stepMs) {
      this.strikes = 0;
      return;
    }
    if (this.stepMs === FAST_STEP_MS) {
      this.stepMs = SLOW_STEP_MS;
      return;
    }
    this.strikes += 1;
    if (this.strikes >= GIVE_UP_AFTER) this.giveUp("这台设备跟不上预览。");
  }

  private giveUp(reason: string) {
    if (this.closed) return;
    this.close();
    this.options.onGiveUp(reason);
  }

  private accept(block: Block, text: string) {
    if (this.closed || this.blocks.get(block.key) !== block) return;
    const next = text.trim();
    block.stable = agreedPrefix(block.heard, next);
    block.tentative = next.slice(block.stable.length);
    block.heard = next;
    this.publish();
  }

  private publish() {
    const toMs = (samples: number) => Math.round((samples / SAMPLE_RATE) * 1_000);
    this.options.publish([...this.blocks.values()].filter((block) => block.heard).map((block) => ({
      key: block.key,
      track: block.track,
      speechStartMs: block.startMs + toMs(block.voicedFrom),
      speechEndMs: block.startMs + toMs(block.voicedTo),
      stable: block.stable,
      tentative: block.tentative
    })));
  }
}

/** 从录音流取采样：单独一个 16 kHz 的 AudioContext，重采样由系统完成，不影响电平表。 */
export class PcmTaps {
  private context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "playback" });
  private ready = this.context.audioWorklet.addModule(tapUrl);
  private nodes = new Map<Track, { source: MediaStreamAudioSourceNode; tap: AudioWorkletNode }>();

  async attach(track: Track, stream: MediaStream, onFrame: (frame: Float32Array) => void) {
    await this.ready;
    if (this.context.state === "closed") return;
    if (this.context.state === "suspended") await this.context.resume();
    this.detach(track);
    const source = this.context.createMediaStreamSource(stream);
    const tap = new AudioWorkletNode(this.context, "pcm-tap", { numberOfInputs: 1, numberOfOutputs: 0 });
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
    source.connect(tap);
    this.nodes.set(track, { source, tap });
  }

  detach(track: Track) {
    const node = this.nodes.get(track);
    if (!node) return;
    this.nodes.delete(track);
    node.tap.port.onmessage = null;
    node.source.disconnect();
    node.tap.disconnect();
  }

  async close() {
    for (const track of [...this.nodes.keys()]) this.detach(track);
    if (this.context.state !== "closed") await this.context.close().catch(() => {});
  }
}
