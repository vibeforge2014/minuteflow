import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  decisionEvidenceFor,
  deriveMetricViews,
  deriveMindMap,
  deriveSpeakerShare,
  deriveTopicTimeline,
  extractComparableNumbers,
  groundSummaryMetrics,
  groupActionsByOwner,
  mergeItemEvidence,
  normalizeDecisionEvidence,
  normalizeSummaryMetrics,
  parseMetricValue
} from "../shared/minutes-structure.mjs";
import { markdown, printDocumentHtml, structuredExport } from "../shared/export-formatters.mjs";
import { buildSummaryPrompt, validateOnlineSummary, validateSummary } from "../electron/services/providers.mjs";
import { applyVerificationPatch, mergeChapterMetrics, runSummaryPipeline } from "../electron/services/summary-pipeline.mjs";
import { mergeSummaryRevision } from "../src/lib/summary";
import { simplifySummary } from "../src/lib/chinese";
import { ActionBoard, MinutesMetrics, MinutesStructure } from "../src/components/MinutesStructure";
import type { ActionItem, MeetingSummary, TranscriptSegment } from "../src/types";

// MinutesSections 依赖的转写面板会在模块顶层读取 window（Electron 桥）；Node 环境下换成同形态的轻量实现。
vi.mock("../src/components/MinutesSections", () => ({
  MinutesSource: ({ source }: { source?: { ms: number } }) => source
    ? createElement("button", { className: "minutes-source" }, `${String(Math.floor(source.ms / 60_000)).padStart(2, "0")}:${String(Math.floor(source.ms / 1000) % 60).padStart(2, "0")}`)
    : null
}));

vi.mock("../src/lib/api", () => ({ api: {} }));

const transcript: TranscriptSegment[] = [
  { id: "seg-1", startMs: 0, endMs: 30_000, speakerName: "张伟", text: "华东区本季度完成 320 万元。", status: "final" },
  { id: "seg-2", startMs: 30_000, endMs: 60_000, speakerName: "李敏", text: "华东区目标 400 万元。", status: "final" },
  { id: "seg-3", startMs: 60_000, endMs: 150_000, speakerName: "张伟", text: "华南区完成 280 万元。", status: "final" },
  { id: "seg-4", startMs: 150_000, endMs: 200_000, speakerName: "王强", text: "接口延迟 180ms。", status: "final" },
  { id: "seg-5", startMs: 200_000, endMs: 240_000, speakerName: "李敏", text: "下周三前灰度。", status: "final" }
] as TranscriptSegment[];

const baseSummary: MeetingSummary = {
  overview: "季度经营复盘。",
  topics: ["区域业绩", "接口性能"],
  keyPoints: ["华东区缺口 80 万元。", "接口延迟需降到 90ms。"],
  keyPointTimes: [30_000, 150_000],
  keyPointHeadlines: ["华东缺口", "延迟优化"],
  discussionSections: [
    { title: "区域业绩", points: [
      { heading: "华东区", text: "完成 320 万元，目标 400 万元。", evidenceSegmentId: "seg-1" },
      { heading: "华南区", text: "完成 280 万元。", evidenceSegmentId: "seg-3" }
    ] },
    { title: "接口性能", points: [{ heading: "延迟", text: "当前 180ms。", evidenceSegmentId: "seg-4" }] }
  ],
  decisions: ["下周三前完成灰度发布"],
  decisionEvidence: [{ text: "下周三前完成灰度发布", segmentId: "seg-5" }],
  actionItems: [
    { id: "a1", title: "补齐白名单", owner: "张伟", dueDate: "周四", status: "todo", done: false, evidenceSegmentIds: ["seg-5"] },
    { id: "a2", title: "压测报告", owner: "待确认", dueDate: "待确认", status: "todo", done: false },
    { id: "a3", title: "回滚演练", owner: "张伟", dueDate: "下周三", status: "done", done: true }
  ],
  openQuestions: [],
  risks: ["白名单延迟会顺延发布"],
  nextSteps: [],
  metrics: normalizeSummaryMetrics([
    { entity: "华东区", metric: "营收", value: "320 万元", kind: "actual", evidenceSegmentId: "seg-1" },
    { entity: "华东区", metric: "营收", value: "400 万元", kind: "target", evidenceSegmentId: "seg-2" },
    { entity: "华南区", metric: "营收", value: "280 万元", kind: "actual", evidenceSegmentId: "seg-3" },
    { entity: "西南区", metric: "营收", value: "150 万元", kind: "actual" },
    { entity: "支付网关", metric: "接口延迟", value: "180ms", evidenceSegmentId: "seg-4" },
    { entity: "华北区", metric: "营收", value: "约 30-40 万元" }
  ])
};

describe("parseMetricValue", () => {
  it.each([
    ["1,200 万元", 1200, "万元"],
    ["87.5%（含税口径）", 87.5, "%"],
    ["2025年Q3 营收 1.2亿", 1.2, "亿"],
    ["12w", 12, "万"],
    ["180ms", 180, "ms"],
    ["-5%", -5, "%"],
    ["8 项", 8, "项"]
  ])("parses %s", (raw, value, unit) => {
    expect(parseMetricValue(raw)).toMatchObject({ value, unit });
  });

  it("marks approximate values", () => {
    expect(parseMetricValue("约 30%")).toEqual({ value: 30, unit: "%", approx: true });
  });

  it.each(["30-40%", "目标 100，实际 87", "三个", "", "待确认"])("refuses ambiguous text %s", (raw) => {
    expect(parseMetricValue(raw)).toEqual({});
  });

  it("ignores non-text input", () => {
    expect(parseMetricValue(null)).toEqual({});
    expect(parseMetricValue({ value: 1 })).toEqual({});
  });
});

describe("normalizeSummaryMetrics", () => {
  it("accepts field aliases, numeric values with separate units and infers kind", () => {
    const metrics = normalizeSummaryMetrics([
      { 对象: "华东区", 指标: "营收目标", 数值: "400 万元" },
      { object: "网关", indicator: "QPS", value: 2000, unit: "QPS" },
      { entity: "华南区", metric: "营收", value: "预计 300 万元", kind: "预测" }
    ]);
    expect(metrics).toEqual([
      { entity: "华东区", metric: "营收目标", raw: "400 万元", kind: "target", value: 400, unit: "万元" },
      { entity: "网关", metric: "QPS", raw: "2000QPS", kind: "actual", value: 2000, unit: "QPS" },
      { entity: "华南区", metric: "营收", raw: "预计 300 万元", kind: "forecast", value: 300, unit: "万元" }
    ]);
  });

  it("drops malformed entries and duplicates without throwing", () => {
    expect(normalizeSummaryMetrics("oops")).toEqual([]);
    expect(normalizeSummaryMetrics([null, 3, [], { metric: "营收" }, { value: "3 万" }])).toEqual([]);
    const twice = normalizeSummaryMetrics([{ metric: "营收", value: "3 万" }, { metric: "营收", value: "3 万" }]);
    expect(twice).toHaveLength(1);
  });

  it("is idempotent on already-normalized metrics (keeps the original unit text)", () => {
    expect(normalizeSummaryMetrics(baseSummary.metrics)).toEqual(baseSummary.metrics);
  });
});

describe("deriveMetricViews", () => {
  it("routes each metric into exactly one view", () => {
    const views = deriveMetricViews(baseSummary.metrics);
    expect(views.progress).toHaveLength(1);
    expect(views.progress[0].rows[0]).toMatchObject({ label: "华东区", ratio: 0.8 });
    expect(views.bars).toHaveLength(1);
    expect(views.bars[0].items.map((item) => item.entity)).toEqual(["华南区", "西南区"]);
    expect(views.bars[0].max).toBe(280);
    expect(views.stats.map((item) => item.metric)).toEqual(["接口延迟"]);
    expect(views.table.map((item) => item.entity)).toEqual(["华北区"]);
    expect(views.progress[0].rows.length * 2 + views.bars[0].items.length + views.stats.length + views.table.length).toBe(views.total);
  });

  it("refuses to chart conflicting values for the same entity or negative bars", () => {
    const conflicting = deriveMetricViews([
      { entity: "华东区", metric: "营收", value: "320 万" },
      { entity: "华东区", metric: "营收", value: "330 万" }
    ]);
    expect(conflicting.bars).toEqual([]);
    const negative = deriveMetricViews([
      { entity: "A", metric: "增速", value: "-5%" },
      { entity: "B", metric: "增速", value: "3%" }
    ]);
    expect(negative.bars).toEqual([]);
    expect(negative.stats).toHaveLength(2);
  });

  it("computes attainment as target ÷ actual for lower-is-better metrics", () => {
    const views = deriveMetricViews([
      { entity: "首屏", metric: "加载耗时", value: "1.8 秒", kind: "actual" },
      { entity: "首屏", metric: "加载耗时", value: "1.2 秒", kind: "target" }
    ]);
    expect(views.progress[0].rows[0]).toMatchObject({ lowerIsBetter: true });
    expect(views.progress[0].rows[0].ratio).toBeCloseTo(2 / 3);
    const text = markdown({ title: "t", scheduledAt: "", participants: [], durationSeconds: 0, transcript: [], summary: { metrics: views.progress[0].rows.flatMap((row) => [row.current, row.target]) } }, { scope: "summary" });
    expect(text).toContain("首屏 加载耗时达成度 67%（实际 1.8 秒，目标 ≤ 1.2 秒，越低越好）");
  });

  it("scales percentage bars to 100%", () => {
    const views = deriveMetricViews([
      { entity: "iOS", metric: "成功率", value: "92%" },
      { entity: "Web", metric: "成功率", value: "78%" }
    ]);
    expect(views.bars[0].max).toBe(100);
  });

  it("returns empty views for garbage input", () => {
    expect(deriveMetricViews(undefined)).toMatchObject({ total: 0, bars: [], progress: [], stats: [], table: [] });
  });
});

describe("rule-derived structure", () => {
  it("builds a mind map from discussion sections and count branches", () => {
    const map = deriveMindMap(baseSummary, "季度经营复盘");
    expect(map?.root).toBe("季度经营复盘");
    expect(map?.branches.map((branch) => branch.label)).toEqual(["区域业绩", "接口性能", "决策", "待办", "风险"]);
    expect(map?.branches[0].children).toEqual([
      { label: "华东区", evidenceSegmentId: "seg-1" },
      { label: "华南区", evidenceSegmentId: "seg-3" }
    ]);
    expect(map?.branches.find((branch) => branch.kind === "actions")?.count).toBe(3);
  });

  it("falls back to key point headlines, then topics, and gives up on a single bare topic", () => {
    const fallback = deriveMindMap({ ...baseSummary, discussionSections: [] }, "会");
    expect(fallback?.branches.slice(0, 2).map((branch) => branch.kind)).toEqual(["keyPoint", "keyPoint"]);
    const topics = deriveMindMap({ ...baseSummary, discussionSections: undefined, keyPointHeadlines: undefined }, "会");
    expect(topics?.branches.slice(0, 2).map((branch) => branch.label)).toEqual(["区域业绩", "接口性能"]);
    expect(deriveMindMap({ topics: ["只有一个"], keyPoints: [], decisions: ["x"] }, "会")).toBeNull();
    expect(deriveMindMap(null, "会")).toBeNull();
    expect(deriveMindMap({ discussionSections: "bad", topics: [1, null] }, "会")).toBeNull();
  });

  it("derives topic spans and key point markers from evidence", () => {
    const timeline = deriveTopicTimeline(baseSummary, transcript);
    expect(timeline?.durationMs).toBe(240_000);
    expect(timeline?.topics).toEqual([
      { label: "区域业绩", sectionIndex: 0, startMs: 0, endMs: 150_000 },
      { label: "接口性能", sectionIndex: 1, startMs: 150_000, endMs: 200_000 }
    ]);
    expect(timeline?.markers.map((marker) => marker.label)).toEqual(["华东缺口", "延迟优化"]);
    expect(deriveTopicTimeline({ keyPoints: [] }, transcript)).toBeNull();
    expect(deriveTopicTimeline(baseSummary, [])).toBeNull();
  });

  it("computes speaker share and groups actions by owner with pending last", () => {
    const share = deriveSpeakerShare(transcript);
    expect(share?.speakers.map((speaker) => [speaker.name, Math.round(speaker.share * 100)])).toEqual([
      ["张伟", 50], ["李敏", 29], ["王强", 21]
    ]);
    expect(deriveSpeakerShare([transcript[0]])).toBeNull();
    expect(groupActionsByOwner(baseSummary.actionItems).map((group) => [group.owner, group.items.length])).toEqual([
      ["张伟", 2], ["待确认", 1]
    ]);
  });
});

describe("decision evidence", () => {
  it("reads evidence from object-shaped decisions and survives edits by matching text", () => {
    expect(normalizeDecisionEvidence(["纯文本", { text: "拍板 A", evidenceSegmentId: "S3" }, { text: "无证据" }]))
      .toEqual([{ text: "拍板 A", segmentId: "S3" }]);
    expect(decisionEvidenceFor(baseSummary, " 下周三前完成灰度发布 ")).toBe("seg-5");
    expect(decisionEvidenceFor(baseSummary, "改写后的决策")).toBeUndefined();
  });

  it("keeps locked decisions' evidence when merging a new revision", () => {
    const current = { ...baseSummary, manualLocks: ["decisions:0"] };
    const incoming = { ...baseSummary, decisions: ["改为下周五灰度"], decisionEvidence: [{ text: "改为下周五灰度", segmentId: "seg-4" }] };
    const merged = mergeSummaryRevision(current, incoming);
    expect(merged.decisions).toEqual(["下周三前完成灰度发布"]);
    expect(merged.decisionEvidence).toEqual([{ text: "下周三前完成灰度发布", segmentId: "seg-5" }]);
    expect(mergeItemEvidence({}, {}, { decisions: ["x"], openQuestions: [] })).toEqual({});
  });

  it("drops evidence of decisions removed by fact verification", () => {
    const { summary } = applyVerificationPatch(
      { ...baseSummary, decisions: ["A", "B"], decisionEvidence: [{ text: "A", segmentId: "s1" }, { text: "B", segmentId: "s2" }] },
      { patch: { removeDecisionIndices: [1] } }
    );
    expect(summary.decisionEvidence).toEqual([{ text: "A", segmentId: "s1" }]);
  });
});

describe("model output validation", () => {
  const sources = transcript.map((segment, index) => ({ id: segment.id, label: `S${index + 1}`, time: "00:00", timeMs: segment.startMs }));

  it("maps S labels for metrics and decisions, keeps decisions as strings", () => {
    const summary = validateOnlineSummary({
      keyPoints: ["要点"],
      decisions: [{ text: "下周三灰度", evidenceSegmentId: "S5" }, "口头共识"],
      metrics: [
        { entity: "華東區", metric: "營收", value: "320 萬元", kind: "actual", evidenceSegmentId: "S1" },
        { entity: "华南区", metric: "营收", value: "280 万元", evidenceSegmentId: "S99" }
      ]
    }, sources);
    expect(summary.decisions).toEqual(["下周三灰度", "口头共识"]);
    expect(summary.decisionEvidence).toEqual([{ text: "下周三灰度", segmentId: "seg-5" }]);
    expect(summary.metrics?.[0]).toMatchObject({ entity: "华东区", metric: "营收", raw: "320 万元", evidenceSegmentId: "seg-1" });
    expect(summary.metrics?.[1].evidenceSegmentId).toBeUndefined();
  });

  it("never rejects a summary because of a malformed optional field", () => {
    const summary = validateSummary({ keyPoints: ["要点"], metrics: "not-an-array", decisions: [{ content: "A" }] });
    expect(summary.keyPoints).toEqual(["要点"]);
    expect(summary.decisions).toEqual(["A"]);
    expect(summary.metrics).toBeUndefined();
    expect(summary.decisionEvidence).toBeUndefined();
  });

  it("asks for metrics and decision evidence only in the post-meeting prompt", () => {
    const input = { title: "会", participants: [], goals: [], notes: [], transcript, previousSummary: {} as MeetingSummary };
    const final = buildSummaryPrompt(input, true);
    expect(final).toContain("metrics 数组");
    expect(final).toContain('"evidenceSegmentId":"S12"}，证据编号只从转录行复制');
    expect(buildSummaryPrompt(input, false)).not.toContain("metrics");
  });

  it("drops corrupt metrics and decision evidence on the read path instead of throwing", () => {
    const corrupt = { ...baseSummary, metrics: [null, 7, { entity: {}, metric: [], raw: 5 }, { metric: "营收", raw: "abc", kind: "actual" }], decisionEvidence: "broken" } as unknown as MeetingSummary;
    const simplified = simplifySummary(corrupt);
    expect(simplified.metrics).toEqual([{ entity: "", metric: "营收", raw: "abc", kind: "actual" }]);
    expect(simplified.decisionEvidence).toBeUndefined();
  });

  it("simplifies traditional Chinese in metrics and decision evidence on the read path", () => {
    const simplified = simplifySummary({ ...baseSummary, metrics: [{ entity: "華東區", metric: "營收", raw: "320 萬", kind: "actual" }], decisionEvidence: [{ text: "灰度發佈", segmentId: "x" }] });
    expect(simplified.metrics?.[0]).toMatchObject({ entity: "华东区", metric: "营收", raw: "320 万" });
    expect(simplified.decisionEvidence?.[0].text).toBe("灰度发布");
  });
});

describe("multi-stage pipeline metrics", () => {
  it("merges chapter metrics with later chapters winning", () => {
    expect(mergeChapterMetrics([
      { metrics: [{ entity: "华东区", metric: "营收", value: "300 万", kind: "actual" }] },
      { metrics: "bad" },
      { metrics: [{ entity: "华东区", metric: "营收", value: "320 万", kind: "actual" }, { entity: "华东区", metric: "营收", value: "400 万", kind: "target" }] }
    ]).map((metric) => metric.raw)).toEqual(["320 万", "400 万"]);
  });

  it("falls back to chapter metrics when synthesis omits them and resolves evidence ids", async () => {
    const longTranscript = Array.from({ length: 80 }, (_, i) => ({
      id: `seg-${i + 1}`,
      startMs: i * 15_000,
      endMs: i * 15_000 + 12_000,
      speakerId: `sp-${(i % 2) + 1}`,
      speakerName: i % 2 === 0 ? "张伟" : "李敏",
      status: "final",
      text: i === 1
        ? "华东区这个季度一共做了三百二十万元，和目标差距的详细讨论涉及多个业务口径、回款节奏、渠道费用与后续行动安排，需要逐项确认负责人和时间节点。"
        : `第 ${i + 1} 段：华东区营收完成情况与目标差距的详细讨论，涉及多个业务口径、回款节奏、渠道费用与后续行动安排，需要逐项确认负责人和时间节点。`
    }));
    const requestJson = vi.fn().mockImplementation(async (_profile, _key, opts) => {
      if (opts.label.includes("结构化提取")) {
        return { chapterTitle: "业绩", metrics: [
          { entity: "华东区", metric: "营收", value: "320 万元", kind: "actual", evidenceSegmentId: "S2" },
          // 原文里没有的数字（模型编造或听错）：保留在表格里但标待核实。
          { entity: "华东区", metric: "毛利率", value: "37.5%", kind: "actual", evidenceSegmentId: "S2" }
        ] };
      }
      return {
        overview: "业绩复盘。",
        keyPoints: ["华东区营收完成 320 万元。"],
        decisions: [{ text: "下月补齐缺口", evidenceSegmentId: "S3" }]
      };
    });
    const summary = await runSummaryPipeline({ model: "m", options: { contextTokens: 8_000 } }, "key", {
      title: "季度复盘", participants: [], goals: [], notes: [], transcript: longTranscript
    }, { final: true, qualityMode: "standard", requestJson });
    expect(summary.pipelineStats.stages).toContain("global_synthesis");
    expect(summary.metrics).toEqual([
      { entity: "华东区", metric: "营收", raw: "320 万元", kind: "actual", value: 320, unit: "万元", evidenceSegmentId: "seg-2" },
      { entity: "华东区", metric: "毛利率", raw: "37.5%", kind: "actual", value: 37.5, unit: "%", unverified: true }
    ]);
    expect(summary.decisionEvidence).toEqual([{ text: "下月补齐缺口", segmentId: "seg-3" }]);
  });
});

describe("number grounding", () => {
  it("reads Arabic and Chinese numerals with their 万/亿 magnitudes", () => {
    expect(extractComparableNumbers("完成 320 万元")).toEqual(expect.arrayContaining([320, 3_200_000]));
    expect(extractComparableNumbers("三百二十万")).toEqual(expect.arrayContaining([320, 3_200_000]));
    expect(extractComparableNumbers("一千二")).toContain(1200);
    expect(extractComparableNumbers("一千零五")).toContain(1005);
    expect(extractComparableNumbers("三万五")).toContain(35_000);
    expect(extractComparableNumbers("一点二亿")).toEqual(expect.arrayContaining([1.2, 120_000_000]));
    expect(extractComparableNumbers("百分之十二点五")).toContain(12.5);
    expect(extractComparableNumbers("1,200.5 次")).toContain(1200.5);
    // 「十分」「百分之」里的量级字单独出现不算数字。
    expect(extractComparableNumbers("十分重要")).toEqual([]);
  });

  const segments = [
    { id: "a", startMs: 0, endMs: 1, speakerName: "甲", text: "华东区完成了三百二十万元。", status: "final" },
    { id: "b", startMs: 1, endMs: 2, speakerName: "乙", text: "目标是四百万。", status: "final" },
    { id: "c", startMs: 2, endMs: 3, speakerName: "甲", text: "接口延迟一点八秒。", status: "final" },
    { id: "d", startMs: 3, endMs: 4, speakerName: "乙", text: "华南 280 万，华北也是 280 万。", status: "final" }
  ];

  it("keeps grounded evidence, re-points wrong evidence and flags invented numbers", () => {
    const grounded = groundSummaryMetrics([
      { entity: "华东区", metric: "营收", value: "320 万元", evidenceSegmentId: "a" },
      { entity: "华东区", metric: "营收", value: "400 万", kind: "target", evidenceSegmentId: "zzz" },
      { metric: "延迟", value: "1.8 秒", evidenceSegmentId: "a" },
      { entity: "华南", metric: "营收", value: "280 万", evidenceSegmentId: "nope" },
      { metric: "毛利率", value: "35%", evidenceSegmentId: "a" },
      { metric: "范围", value: "口径待确认" }
    ], segments);
    expect(grounded.map((metric) => [metric.raw, metric.evidenceSegmentId ?? null, metric.unverified ?? false])).toEqual([
      ["320 万元", "a", false],
      ["400 万", "b", false],
      // 证据处 ±3 段内能找到 1.8：保留原证据。
      ["1.8 秒", "a", false],
      // 原文只有一段提到 280，证据改指向它。
      ["280 万", "d", false],
      ["35%", null, true],
      ["口径待确认", null, false]
    ]);
    expect(groundSummaryMetrics([{ metric: "营收", value: "35%" }], [])).toEqual([{ entity: "", metric: "营收", raw: "35%", kind: "actual", value: 35, unit: "%" }]);
  });

  it("drops the link when the number appears in several unrelated places", () => {
    const far = [
      ...segments,
      ...Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, startMs: 10 + i, endMs: 11 + i, speakerName: "丙", text: "无关。", status: "final" })),
      { id: "z", startMs: 30, endMs: 31, speakerName: "丙", text: "去年也是 280 万。", status: "final" }
    ];
    const [metric] = groundSummaryMetrics([{ entity: "华南", metric: "营收", value: "280 万", evidenceSegmentId: "missing" }], far);
    expect(metric.evidenceSegmentId).toBeUndefined();
    expect(metric.unverified).toBeUndefined();
  });

  it("keeps unverified numbers out of every chart", () => {
    const views = deriveMetricViews([
      { entity: "华东区", metric: "营收", raw: "320 万", kind: "actual", value: 320, unit: "万" },
      { entity: "华东区", metric: "营收", raw: "400 万", kind: "target", value: 400, unit: "万", unverified: true },
      { entity: "华南区", metric: "营收", raw: "280 万", kind: "actual", value: 280, unit: "万", unverified: true }
    ]);
    expect(views.progress).toEqual([]);
    expect(views.bars).toEqual([]);
    expect(views.stats.map((metric) => metric.raw)).toEqual(["320 万"]);
    expect(views.table.map((metric) => metric.raw)).toEqual(["400 万", "280 万"]);
  });
});

describe("export fallbacks", () => {
  const meeting = {
    title: "季度经营复盘",
    scheduledAt: "2026-12-18 10:00",
    participants: ["张伟", "李敏"],
    durationSeconds: 240,
    goals: [],
    notes: [],
    summary: baseSummary,
    transcript
  };

  it("degrades mind map, timeline, charts and decision evidence to Markdown text", () => {
    const text = markdown(meeting, { scope: "summary" });
    expect(text).toContain("## 会议结构\n- 区域业绩\n  - 华东区\n  - 华南区\n- 接口性能\n  - 延迟\n- 决策（1）");
    expect(text).toContain("## 议题时间线\n\n| 时段 | 议题 |\n| --- | --- |\n| 00:00–02:30 | 区域业绩 |");
    expect(text).toContain("发言占比：张伟 50% · 李敏 29% · 王强 21%");
    expect(text).toContain("| 华东区 | 营收 | 320 万元 | 实际 | 00:00 |");
    expect(text).toContain("- 华东区 营收完成度 80%（320 万元 / 400 万元）");
    expect(text).toContain("- 下周三前完成灰度发布（03:20）");
    expect(text.indexOf("## 会议结构")).toBeLessThan(text.indexOf("## 关键要点"));
    expect(text.indexOf("## 关键要点")).toBeLessThan(text.indexOf("## 关键数据"));
  });

  it("omits structured blocks when there is nothing to show and never throws on bad data", () => {
    const plain = markdown({ ...meeting, transcript: [], summary: { topics: [], keyPoints: ["一条"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] } }, { scope: "summary" });
    expect(plain).not.toMatch(/## (会议结构|议题时间线|关键数据|发言占比)/);
    const broken = { ...meeting, summary: { ...baseSummary, metrics: "bad", discussionSections: [{ title: 3 }], decisionEvidence: "x" } };
    expect(() => markdown(broken as never)).not.toThrow();
    expect(structuredExport(broken).metricRows).toEqual([]);
    const nullPoints = { ...meeting, summary: { ...baseSummary, discussionSections: [null, { title: "仅表格", table: { columns: ["a", "b"], rows: [["1", "2"], null] } }, { title: "坏要点", points: [null, { heading: "保留", text: "这条" }] }] } };
    const text = markdown(nullPoints as never, { scope: "summary" });
    expect(text).toContain("## 仅表格\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    expect(text).toContain("## 坏要点\n\n- 保留：这条");
  });

  it("marks unverified numbers in the exported data table", () => {
    const flagged = { ...meeting, summary: { ...baseSummary, metrics: [{ entity: "华东区", metric: "毛利率", raw: "35%", kind: "actual", value: 35, unit: "%", unverified: true }] } };
    expect(markdown(flagged as never, { scope: "summary" })).toContain("| 华东区 | 毛利率 | 35%（待核实） | 实际 | — |");
  });
});

describe("PDF print page", () => {
  const meeting = {
    title: "季度<经营>复盘",
    scheduledAt: "2026-12-18 10:00",
    participants: ["张伟"],
    durationSeconds: 240,
    goals: [],
    notes: ["<script>alert(1)</script> **重点**"],
    summary: { ...baseSummary, discussionSections: [...baseSummary.discussionSections!, { title: "区域", table: { columns: ["区域", "备注"], rows: [["华东", "a | b"]] }, points: [] }] },
    transcript
  };

  it("lays out tables, nested outlines, task checkboxes and metric charts instead of raw Markdown", () => {
    const html = printDocumentHtml(meeting, { scope: "summary" });
    expect(html).not.toContain("| --- |");
    expect(html).toContain("<th>区域</th><th>备注</th>");
    expect(html).toContain("<td>a | b</td>");
    expect(html).toMatch(/<li>区域业绩<ul><li>华东区<\/li><li>华南区<\/li><\/ul><\/li>/);
    expect(html).toContain('<li class="task"><span class="check is-done" aria-hidden="true"></span>回滚演练');
    // 关键数据：标题后紧跟图表（完成度进度条 + 同指标条形图），之后才是数据表。
    const metricsAt = html.indexOf("<h2>关键数据</h2>");
    expect(html.indexOf('<figure class="chart">', metricsAt)).toBe(metricsAt + "<h2>关键数据</h2>".length);
    expect(html).toContain('<span class="bar-fill" style="width:80%"></span></span><span class="bar-value">80%</span><span class="bar-note">320 万元 / 400 万元</span>');
    expect(html).toContain('<figure class="share" aria-label="发言占比">');
    expect(html).not.toContain("发言占比：张伟");
  });

  it("escapes every piece of meeting text", () => {
    const html = printDocumentHtml(meeting, { scope: "summary" });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<title>季度&lt;经营&gt;复盘</title>");
    // 只有「**…**」变粗体，其余 Markdown 记号原样保留。
    expect(html).toContain("<strong>重点</strong>");
  });

  it("prints only the transcript when asked and survives broken summaries", () => {
    const transcriptOnly = printDocumentHtml(meeting, { scope: "transcript" });
    expect(transcriptOnly).not.toContain("关键数据");
    expect(transcriptOnly).toContain("<strong>张伟</strong>：华东区本季度完成 320 万元。");
    const broken = { ...meeting, summary: { ...baseSummary, metrics: "bad", discussionSections: [null] } };
    expect(() => printDocumentHtml(broken as never)).not.toThrow();
  });
});

describe("structure components", () => {
  const jump = () => undefined;

  it("render charts, map and board to markup", () => {
    const structure = renderToStaticMarkup(createElement(MinutesStructure, { title: "季度经营复盘", summary: baseSummary, transcript, onJump: jump, onReveal: jump }));
    expect(structure).toContain("议题脑图：季度经营复盘");
    expect(structure).toContain("查看「华东区」的转写原文 00:00");
    const metrics = renderToStaticMarkup(createElement(MinutesMetrics, { metrics: baseSummary.metrics, transcript, onJump: jump }));
    expect(metrics).toContain("华东区完成 80%");
    expect(metrics).toContain("约 30-40 万元");
    const board = renderToStaticMarkup(createElement(ActionBoard, { items: baseSummary.actionItems, transcript, onJump: jump, onToggleDone: jump }));
    expect(board.indexOf("张伟的行动项")).toBeLessThan(board.indexOf("待确认的行动项"));
  });

  it("render nothing instead of crashing on empty or malformed summaries", () => {
    const broken = { topics: "x", keyPoints: [], decisions: null, actionItems: [{}], discussionSections: [{ title: null }] } as unknown as MeetingSummary;
    expect(renderToStaticMarkup(createElement(MinutesStructure, { title: "", summary: broken, transcript: [], onJump: jump, onReveal: jump }))).toBe("");
    expect(renderToStaticMarkup(createElement(MinutesMetrics, { metrics: "bad" as never, transcript: [], onJump: jump }))).toBe("");
    const flagged = renderToStaticMarkup(createElement(MinutesMetrics, { metrics: [{ entity: "华东区", metric: "毛利率", raw: "35%", kind: "actual", value: 35, unit: "%", unverified: true }], transcript: [], onJump: jump }));
    expect(flagged).toContain("35%<span class=\"minutes-metrics__unverified\"");
    expect(() => renderToStaticMarkup(createElement(ActionBoard, { items: [{ id: "x" } as unknown as ActionItem], transcript: [], onJump: jump, onToggleDone: jump }))).not.toThrow();
  });
});
