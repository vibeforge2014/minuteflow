/**
 * 线上会议远端说话人区分：系统音频轨的分离结果只重贴远端段落，
 * 轮次按音轨接入偏移平移到会议时间轴，标签与本机「我」互不冲突。
 */
import { describe, expect, it } from "vitest";
import { applyTrackDiarization, labelTrackTurns } from "../electron/services/diarization.mjs";
import { toRemoteLiveLabel } from "../electron/services/live-diarization.mjs";

type Segment = { id: string; startMs: number; endMs: number; speakerId: string; speakerName: string; text: string; status: string; track: string };

const segment = (id: string, track: "microphone" | "system", startMs: number, endMs: number): Segment => ({
  id,
  startMs,
  endMs,
  speakerId: track === "microphone" ? "me" : "remote",
  speakerName: track === "microphone" ? "我" : "远端发言人",
  text: "测试一下这一段内容",
  status: "final",
  track
});

describe("labelTrackTurns", () => {
  it("系统轨多人：ID 加 remote- 前缀，名字为远端发言人N 或声纹姓名", () => {
    const labels = labelTrackTurns([
      { startMs: 0, endMs: 1000, speakerId: "speaker-1" },
      { startMs: 1000, endMs: 2000, speakerId: "speaker-2", speakerName: "王五" }
    ], "system");
    expect(labels.map((turn) => turn.speakerId)).toEqual(["remote-speaker-1", "remote-speaker-2"]);
    expect(labels.map((turn) => turn.speakerName)).toEqual(["远端发言人1", "王五"]);
  });

  it("系统轨只有一人且未匹配声纹：保留「远端发言人」", () => {
    const labels = labelTrackTurns([{ startMs: 0, endMs: 1000, speakerId: "speaker-1" }], "system");
    expect(labels[0]).toMatchObject({ speakerId: "remote", speakerName: "远端发言人" });
  });

  it("系统轨只有一人但匹配到声纹：用真实姓名", () => {
    const labels = labelTrackTurns([{ startMs: 0, endMs: 1000, speakerId: "speaker-1", speakerName: "李四" }], "system");
    expect(labels[0]).toMatchObject({ speakerId: "remote-speaker-1", speakerName: "李四" });
  });

  it("麦克风轨只有一人：沿用「我」", () => {
    const labels = labelTrackTurns([{ startMs: 0, endMs: 1000, speakerId: "speaker-1" }], "microphone");
    expect(labels[0]).toMatchObject({ speakerId: "me", speakerName: "我" });
  });
});

describe("applyTrackDiarization", () => {
  const transcript = [
    segment("mic-1", "microphone", 0, 4000),
    segment("sys-1", "system", 5000, 8000),
    segment("sys-2", "system", 10000, 13000)
  ];
  // 系统轨晚 5 秒接入：文件时间 0-3000 对应会议时间 5000-8000。
  const turns = [
    { startMs: 0, endMs: 3000, speakerId: "remote-speaker-1", speakerName: "远端发言人1" },
    { startMs: 5000, endMs: 8000, speakerId: "remote-speaker-2", speakerName: "远端发言人2" }
  ];

  it("只重贴系统轨段落，麦克风轨「我」原样保留", () => {
    const result = applyTrackDiarization(transcript, turns, { track: "system", offsetMs: 5000 });
    expect(result.find((item) => item.id === "mic-1")).toMatchObject({ speakerId: "me", speakerName: "我" });
    expect(result.find((item) => item.id === "sys-1")).toMatchObject({ speakerId: "remote-speaker-1" });
    expect(result.find((item) => item.id === "sys-2")).toMatchObject({ speakerId: "remote-speaker-2" });
  });

  it("不传 offset 时错位：证明平移确实生效", () => {
    const result = applyTrackDiarization(transcript, turns, { track: "system", offsetMs: 0 });
    expect(result.find((item) => item.id === "sys-1")?.speakerId).not.toBe("remote-speaker-1");
  });

  it("远端发言人N 视为占位名，会被重新分离覆盖", () => {
    const stale = transcript.map((item) => item.id === "sys-1" ? { ...item, speakerId: "remote-speaker-2", speakerName: "远端发言人2" } : item);
    const result = applyTrackDiarization(stale, turns, { track: "system", offsetMs: 5000, preserveManualLabels: true });
    expect(result.find((item) => item.id === "sys-1")).toMatchObject({ speakerId: "remote-speaker-1" });
  });

  it("保留用户手工改过的远端名字", () => {
    const renamed = transcript.map((item) => item.id === "sys-1" ? { ...item, speakerId: "remote-speaker-9", speakerName: "张三" } : item);
    const result = applyTrackDiarization(renamed, turns, { track: "system", offsetMs: 5000, preserveManualLabels: true });
    expect(result.find((item) => item.id === "sys-1")).toMatchObject({ speakerName: "张三" });
  });

  it("结果按时间排序", () => {
    const result = applyTrackDiarization(transcript, turns, { track: "system", offsetMs: 5000 });
    const starts = result.map((item) => item.startMs);
    expect(starts).toEqual([...starts].sort((left, right) => left - right));
  });
});

describe("toRemoteLiveLabel", () => {
  it("实时簇 1（me）与簇 N 映射为远端口径", () => {
    expect(toRemoteLiveLabel({ speakerId: "me", speakerName: "我" })).toEqual({ speakerId: "remote-speaker-1", speakerName: "远端发言人" });
    expect(toRemoteLiveLabel({ speakerId: "live-speaker-3", speakerName: "发言人3" })).toEqual({ speakerId: "remote-speaker-3", speakerName: "远端发言人3" });
  });
});
