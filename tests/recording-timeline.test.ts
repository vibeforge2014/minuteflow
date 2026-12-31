import { describe, expect, it } from "vitest";
import {
  hasSpeechBeforeAudio,
  assetWindow,
  locateSegmentAudio,
  meetingTimelineEndMs,
  planRefineJobs,
  planRetranscribeSource,
  planTimelineMix,
  planTrackDiarization
} from "../electron/services/recording-timeline.mjs";
import { buildTimelineMixArgs } from "../electron/services/recording-mixdown.mjs";
import { mergeRefinedTranscript } from "../shared/transcript-refine.mjs";

const recording = (session: string, track: string, timelineOffsetMs: number | undefined, durationMs: number, createdAt: string) => ({
  id: `${session}:${track}`,
  track,
  sourceType: "recording",
  path: `/audio/${session}-${track}.webm`,
  durationMs,
  timelineOffsetMs,
  createdAt
});

const segment = (id: string, track: string, startMs: number, endMs: number, extra: Record<string, unknown> = {}) => ({
  id, track, startMs, endMs, text: id, status: "final", speakerId: "me", speakerName: "我", ...extra
});

describe("会议时间轴", () => {
  it("新一次录音从已有内容的末尾开始，取时长、转写、音频三者最大值并进位到秒", () => {
    expect(meetingTimelineEndMs({ durationSeconds: 0, transcript: [] }, [])).toBe(0);
    expect(meetingTimelineEndMs({ durationSeconds: 598, transcript: [segment("a", "microphone", 590_000, 599_200)] }, [
      recording("s1", "microphone", 0, 600_400, "1")
    ])).toBe(601_000);
    // 旧录音没有起点：按 0 起算它的时长。
    expect(meetingTimelineEndMs({ durationSeconds: 10, transcript: [] }, [
      recording("s1", "microphone", undefined, 42_000, "1")
    ])).toBe(42_000);
  });

  it("起点或时长未知的录音没有时间区间", () => {
    expect(assetWindow(recording("s1", "microphone", undefined, 1000, "1"))).toBeNull();
    expect(assetWindow(recording("s1", "microphone", 5000, 1000, "1"))).toEqual({ startMs: 5000, endMs: 6000 });
  });
});

describe("续录会议的精修规划", () => {
  const assets = [
    recording("s1", "microphone", 0, 60_000, "1"),
    recording("s2", "microphone", 60_000, 30_000, "2")
  ];

  it("只精修还有实时转写的那一次录音", () => {
    const transcript = [
      segment("m:refine:microphone:x", "microphone", 1000, 5000),
      segment("m:live:microphone:61000:0", "microphone", 61_000, 66_000)
    ];
    const jobs = planRefineJobs(assets, transcript);
    expect(jobs.map((job) => job.asset.id)).toEqual(["s2:microphone"]);
    expect(jobs[0]).toMatchObject({ offsetMs: 60_000, window: { startMs: 60_000, endMs: 90_000 } });
  });

  it("上一段的精修被继续录音打断时，下次一并补上", () => {
    const transcript = [
      segment("m:live:microphone:1000:0", "microphone", 1000, 5000),
      segment("m:live:microphone:61000:0", "microphone", 61_000, 66_000)
    ];
    expect(planRefineJobs(assets, transcript).map((job) => job.asset.id)).toEqual(["s1:microphone", "s2:microphone"]);
  });

  it("用户改过的段落不触发重跑；旧版本续录的会议（起点未知或互相重叠）不精修", () => {
    expect(planRefineJobs(assets, [segment("m:live:microphone:1000:0", "microphone", 1000, 5000, { edited: true })])).toEqual([]);
    const legacy = [recording("s1", "microphone", undefined, 60_000, "1"), recording("s2", "microphone", undefined, 30_000, "2")];
    expect(planRefineJobs(legacy, [segment("m:live:microphone:1000:0", "microphone", 1000, 5000)])).toEqual([]);
    const overlapping = [recording("s1", "microphone", 0, 60_000, "1"), recording("s2", "microphone", 20_000, 30_000, "2")];
    expect(planRefineJobs(overlapping, [segment("m:live:microphone:1000:0", "microphone", 1000, 5000)])).toEqual([]);
  });

  it("合并时只替换被重转的区间，其余录音的段落原样保留", () => {
    const first = segment("m:refine:microphone:old", "microphone", 1000, 5000);
    const live = segment("m:live:microphone:61000:0", "microphone", 61_000, 66_000);
    const remote = segment("m:live:system:62000:0", "system", 62_000, 64_000);
    const refined = segment("m:refine:microphone:new", "microphone", 61_200, 65_800);
    const merged = mergeRefinedTranscript(
      [first, live, remote],
      [first, live, remote],
      { microphone: [refined] },
      { microphone: [{ startMs: 60_000, endMs: 90_000 }] }
    );
    expect(merged.map((item) => item.id)).toEqual([first.id, refined.id, remote.id]);
    // 不给区间时仍是整条音轨替换（只录过一次的会议）。
    expect(mergeRefinedTranscript([first, live], [first, live], { microphone: [refined] }).map((item) => item.id))
      .toEqual([refined.id]);
  });
});

describe("整场回放", () => {
  it("只录过一次的会议不需要整场回放", () => {
    expect(planTimelineMix([recording("s1", "microphone", 0, 60_000, "1"), recording("s1", "system", 2000, 58_000, "1")], 60_000)).toBeNull();
  });

  it("每份录音按自己的时间轴起点排好", () => {
    const plan = planTimelineMix([
      recording("s1", "microphone", 0, 60_000, "1"),
      recording("s2", "microphone", 60_000, 30_000, "2"),
      recording("s2", "system", 61_500, 28_500, "2")
    ], 90_000);
    expect(plan).toEqual({
      durationMs: 90_000,
      inputs: [
        { path: "/audio/s1-microphone.webm", offsetMs: 0 },
        { path: "/audio/s2-microphone.webm", offsetMs: 60_000 },
        { path: "/audio/s2-system.webm", offsetMs: 61_500 }
      ]
    });
  });

  it("旧版本录的第一段按 0 秒对齐，有当时的双轨混音就用混音", () => {
    const legacy = [
      recording("s1", "microphone", undefined, 60_000, "1"),
      recording("s1", "system", undefined, 60_000, "1"),
      { id: "s1:mixed", track: "mixed", sourceType: "mixdown", path: "/audio/s1-mixed.m4a", durationMs: 60_000, createdAt: "1b" },
      recording("s2", "microphone", 60_000, 30_000, "2")
    ];
    expect(planTimelineMix(legacy, 90_000)?.inputs).toEqual([
      { path: "/audio/s1-mixed.m4a", offsetMs: 0 },
      { path: "/audio/s2-microphone.webm", offsetMs: 60_000 }
    ]);
  });

  it("旧版本已经续录过的会议无法还原时间轴，不生成", () => {
    expect(planTimelineMix([
      recording("s1", "microphone", undefined, 60_000, "1"),
      recording("s2", "microphone", undefined, 30_000, "2"),
      recording("s3", "microphone", 60_000, 30_000, "3")
    ], 90_000)).toBeNull();
  });

  it("混音命令：每路按起点延迟，N 路相加后还原音量", () => {
    const args = buildTimelineMixArgs({
      inputs: [{ path: "a.webm", offsetMs: 0 }, { path: "b.webm", offsetMs: 60_000 }, { path: "c.webm", offsetMs: 61_500 }],
      durationMs: 90_000,
      outputPath: "out.m4a"
    });
    expect(args.filter((value) => value === "-i")).toHaveLength(3);
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toBe([
      "[0:a]aformat=channel_layouts=mono,apad[t0]",
      "[1:a]aformat=channel_layouts=mono,adelay=60000,apad[t1]",
      "[2:a]aformat=channel_layouts=mono,adelay=61500,apad[t2]",
      "[t0][t1][t2]amix=inputs=3:duration=shortest,volume=3,alimiter=limit=0.95[mix]"
    ].join(";"));
    expect(args[args.indexOf("-t") + 1]).toBe("90.000");
  });
});

describe("续录会议的会后说话人分离", () => {
  it("同一音轨的几份录音按时间轴拼成一条，别的音轨不掺进来", () => {
    expect(planTrackDiarization([
      recording("s2", "microphone", 60_000, 30_000, "2"),
      recording("s1", "microphone", 0, 60_000, "1"),
      recording("s2", "system", 61_500, 28_500, "2")
    ], "microphone")).toEqual({
      durationMs: 90_000,
      inputs: [
        { path: "/audio/s1-microphone.webm", offsetMs: 0 },
        { path: "/audio/s2-microphone.webm", offsetMs: 60_000 }
      ]
    });
  });

  it("只有一份录音时直接用它；起点未知时用调用方给的起点，没给就不分离", () => {
    expect(planTrackDiarization([recording("s2", "system", 61_500, 28_500, "2")], "system")?.inputs)
      .toEqual([{ path: "/audio/s2-system.webm", offsetMs: 61_500 }]);
    const legacy = [recording("s1", "microphone", undefined, 60_000, "1")];
    expect(planTrackDiarization(legacy, "microphone", 0)?.inputs).toEqual([{ path: "/audio/s1-microphone.webm", offsetMs: 0 }]);
    expect(planTrackDiarization(legacy, "microphone")).toBeNull();
  });

  it("多份录音里有一份起点未知就无法拼接", () => {
    expect(planTrackDiarization([
      recording("s1", "microphone", undefined, 60_000, "1"),
      recording("s2", "microphone", 60_000, 30_000, "2")
    ], "microphone", 0)).toBeNull();
    expect(planTrackDiarization([], "microphone")).toBeNull();
  });

  it("前面那次的录音已经不在了，能认出那段话没有录音可对", () => {
    const plan = planTrackDiarization([recording("s2", "microphone", 60_000, 30_000, "2")], "microphone")!;
    expect(hasSpeechBeforeAudio(plan, [{ endMs: 58_000 }, { endMs: 70_000 }])).toBe(true);
    expect(hasSpeechBeforeAudio(plan, [{ endMs: 62_000 }, { endMs: 70_000 }])).toBe(false);
  });
});

describe("重新转录的音频来源", () => {
  it("只录过一次：直接用那份录音，麦克风优先于系统音频", () => {
    const plan = planRetranscribeSource([
      recording("s1", "system", 1_500, 58_500, "1"),
      recording("s1", "microphone", 0, 60_000, "1")
    ]);
    expect(plan).toMatchObject({ asset: { id: "s1:microphone" } });
    expect(planRetranscribeSource([])).toBeNull();
  });

  it("分多次录：每次各取一份，按时间轴起点排好，时长覆盖整场", () => {
    const plan = planRetranscribeSource([
      recording("s2", "microphone", 60_000, 30_000, "2"),
      recording("s2", "system", 61_500, 28_500, "2"),
      recording("s1", "microphone", 0, 58_000, "1"),
      { id: "s2:timeline", track: "mixed", sourceType: "mixdown", path: "/audio/mix.m4a", durationMs: 90_000, createdAt: "3" }
    ], 95_000);
    expect(plan).toEqual({
      inputs: [
        { path: "/audio/s1-microphone.webm", offsetMs: 0 },
        { path: "/audio/s2-microphone.webm", offsetMs: 60_000 }
      ],
      durationMs: 95_000
    });
  });

  it("重转过的第一段（已改标 mixed）或导入的原始音频起点未知时，作为最早一份按 0 秒对齐", () => {
    const plan = planRetranscribeSource([
      { ...recording("s1", "microphone", undefined, 60_000, "1"), track: "mixed" },
      recording("s2", "microphone", 60_000, 30_000, "2")
    ]);
    expect(plan).toMatchObject({ inputs: [{ offsetMs: 0 }, { offsetMs: 60_000 }], durationMs: 90_000 });
  });

  it("旧版本续录的会议（多份起点未知，或时间重叠）不拼接", () => {
    expect(planRetranscribeSource([
      recording("s1", "microphone", undefined, 60_000, "1"),
      recording("s2", "microphone", undefined, 30_000, "2")
    ])).toEqual({ unplannable: true });
    expect(planRetranscribeSource([
      recording("s1", "microphone", 0, 60_000, "1"),
      recording("s2", "microphone", 20_000, 30_000, "2")
    ])).toEqual({ unplannable: true });
    expect(planRetranscribeSource([
      recording("s1", "microphone", 0, 60_000, "1"),
      recording("s2", "microphone", undefined, 30_000, "2")
    ])).toEqual({ unplannable: true });
  });
});

describe("单段重识别的音频定位", () => {
  const assets = [
    recording("s1", "microphone", 0, 60_000, "1"),
    recording("s2", "microphone", 60_000, 30_000, "2"),
    recording("s2", "system", 61_500, 28_500, "2")
  ];

  it("找到包含该段落的那份同音轨录音，并给出文件起点", () => {
    expect(locateSegmentAudio(assets, segment("x", "system", 70_000, 72_000))).toMatchObject({
      asset: { id: "s2:system" }, offsetMs: 61_500
    });
    expect(locateSegmentAudio(assets, segment("x", "microphone", 10_000, 12_000))).toMatchObject({
      asset: { id: "s1:microphone" }, offsetMs: 0
    });
  });

  it("起点未知的旧录音不定位，交回按音轨选择", () => {
    expect(locateSegmentAudio([recording("s1", "microphone", undefined, 60_000, "1")], segment("x", "microphone", 1000, 2000))).toBeNull();
  });
});
