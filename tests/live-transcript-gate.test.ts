/**
 * 双轨实时转写上屏闸门：两条音轨对齐后才上屏，放行顺序与时间顺序一致；
 * 单轨（线下）立即放行；外放串音的麦克风段被去掉；某条音轨卡住时最多压 10 秒。
 */
import { describe, expect, it } from "vitest";
import { GATE_MAX_HOLD_MS, LiveTranscriptGate, isSpeakerBleed } from "../src/lib/live-transcript-gate";
import type { TranscriptSegment } from "../src/types";

let nextId = 0;
const seg = (track: "microphone" | "system", startMs: number, endMs: number, text: string): TranscriptSegment => ({
  id: `s${nextId++}`,
  startMs,
  endMs,
  text,
  status: "final",
  track,
  speakerId: track === "microphone" ? "me" : "remote",
  speakerName: track === "microphone" ? "我" : "远端发言人"
});

describe("LiveTranscriptGate", () => {
  it("单轨（线下）：块一到就全部放行，并撤掉占位", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    const a = seg("microphone", 0, 4000, "第一句。");
    const b = seg("microphone", 4000, 8000, "第二句。");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "p0", segments: [a, b] }, 0);
    const out = gate.release(["microphone"], 0);
    expect(out.segments.map((item) => item.id)).toEqual([a.id, b.id]);
    expect(out.settledProvisionalIds).toEqual(["p0"]);
    expect(gate.pending).toBe(false);
  });

  it("双轨：先到的麦克风内容等系统轨对齐后再上屏，按时间顺序", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 600);
    const mine = seg("microphone", 2500, 3500, "对，没问题。");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [mine] }, 0);
    expect(gate.release(["microphone", "system"], 0).segments).toEqual([]);
    const r1 = seg("system", 600, 4600, "远端第一句话。");
    const r2 = seg("system", 4600, 8600, "远端第二句话。");
    gate.push({ track: "system", endMs: 8600, provisionalId: "ps", segments: [r1, r2] }, 100);
    const out = gate.release(["microphone", "system"], 100);
    expect(out.segments.map((item) => item.id)).toEqual([r1.id, mine.id, r2.id]);
    expect(out.settledProvisionalIds.sort()).toEqual(["pm", "ps"]);
  });

  it("没跟上的后半块先压住，等另一条音轨追上", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 600);
    const r1 = seg("system", 600, 4600, "远端第一句话。");
    const r2 = seg("system", 9000, 12000, "远端下一句话。");
    gate.push({ track: "system", endMs: 12600, provisionalId: "ps", segments: [r1, r2] }, 0);
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [] }, 0);
    const first = gate.release(["microphone", "system"], 0);
    expect(first.segments.map((item) => item.id)).toEqual([r1.id]);
    // 占位要等块里的字全部上屏才撤。
    expect(first.settledProvisionalIds).toEqual(["pm"]);
    gate.push({ track: "microphone", endMs: 16000, provisionalId: "pm2", segments: [] }, 10);
    const second = gate.release(["microphone", "system"], 10);
    expect(second.segments.map((item) => item.id)).toEqual([r2.id]);
    expect(second.settledProvisionalIds.sort()).toEqual(["pm2", "ps"]);
  });

  it("系统音频关闭后不再等它", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 0);
    const mine = seg("microphone", 1000, 3000, "我自己说的话。");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [mine] }, 0);
    expect(gate.release(["microphone", "system"], 0).segments).toEqual([]);
    expect(gate.release(["microphone"], 0).segments.map((item) => item.id)).toEqual([mine.id]);
  });

  it("重新开启系统音频时从当前时刻起算", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 0);
    gate.resumeTrack("system", 60_000);
    const mine = seg("microphone", 58_000, 60_000, "关闭期间我说的话。");
    gate.push({ track: "microphone", endMs: 60_000, provisionalId: "pm", segments: [mine] }, 0);
    expect(gate.release(["microphone", "system"], 0).segments.map((item) => item.id)).toEqual([mine.id]);
  });

  it("另一条音轨卡住时最多压 10 秒", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 0);
    const mine = seg("microphone", 1000, 3000, "我先说一句话。");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [mine] }, 1_000);
    expect(gate.release(["microphone", "system"], 1_000 + GATE_MAX_HOLD_MS - 1).segments).toEqual([]);
    expect(gate.oldestHeldAt()).toBe(1_000);
    expect(gate.release(["microphone", "system"], 1_000 + GATE_MAX_HOLD_MS).segments.map((item) => item.id)).toEqual([mine.id]);
  });

  it("停止录音时全部放行", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 0);
    const mine = seg("microphone", 1000, 3000, "最后一句话。");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [mine] }, 0);
    const out = gate.release(["microphone", "system"], 0, { flush: true });
    expect(out.segments.map((item) => item.id)).toEqual([mine.id]);
    expect(out.settledProvisionalIds).toEqual(["pm"]);
  });

  it("外放串音：同时段与远端几乎一样的麦克风段被去掉，但占位照常撤掉", () => {
    const gate = new LiveTranscriptGate();
    gate.startTrack("microphone", 0);
    gate.startTrack("system", 0);
    const remote = seg("system", 1000, 5000, "我们下周三之前把安卓版本发出去。");
    const echo = seg("microphone", 1200, 5200, "我们下周三之前把安卓版发出去");
    gate.push({ track: "microphone", endMs: 8000, provisionalId: "pm", segments: [echo] }, 0);
    gate.push({ track: "system", endMs: 8000, provisionalId: "ps", segments: [remote] }, 0);
    const out = gate.release(["microphone", "system"], 0);
    expect(out.segments.map((item) => item.id)).toEqual([remote.id]);
    expect(out.settledProvisionalIds.sort()).toEqual(["pm", "ps"]);
  });
});

describe("isSpeakerBleed", () => {
  const remote = [seg("system", 10_000, 14_000, "预算这块我们还要再和财务确认一下。")];

  it("短回应不判串音", () => {
    expect(isSpeakerBleed(seg("microphone", 10_000, 11_000, "对对"), remote)).toBe(false);
  });

  it("内容不同不判串音", () => {
    expect(isSpeakerBleed(seg("microphone", 10_000, 13_000, "我觉得这个方案可以先上线。"), remote)).toBe(false);
  });

  it("时间对不上不判串音", () => {
    expect(isSpeakerBleed(seg("microphone", 40_000, 44_000, "预算这块我们还要再和财务确认一下。"), remote)).toBe(false);
  });
});
