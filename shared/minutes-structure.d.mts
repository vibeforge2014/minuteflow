export type SummaryMetricKind = 'actual' | 'target' | 'forecast' | 'baseline';

export interface SummaryMetric {
  /** 对象（单位、业务线、模块）；可为空串。 */
  entity: string;
  /** 指标名；可为空串（entity 与 metric 至少一个非空）。 */
  metric: string;
  /** 原文中的数值与口径，展示和导出都以它为准。 */
  raw: string;
  kind: SummaryMetricKind;
  /** 规则从 raw 解析出的唯一数值；解析不出时缺省，只进表格。 */
  value?: number;
  unit?: string;
  approx?: boolean;
  evidenceSegmentId?: string;
  /** 数字在转写原文里找不到：只进表格并提示待核实，不画图。 */
  unverified?: boolean;
}

export interface DecisionEvidence {
  text: string;
  segmentId: string;
}

export interface MetricProgressRow {
  label: string;
  current: SummaryMetric;
  target: SummaryMetric;
  /** 越低越好的指标（耗时、成本、失败率…）：ratio = 目标 ÷ 实际。 */
  lowerIsBetter: boolean;
  ratio: number;
}

export interface MetricViews {
  progress: { metric: string; unit: string; rows: MetricProgressRow[] }[];
  bars: { metric: string; unit: string; kind: SummaryMetricKind; items: SummaryMetric[]; max: number }[];
  stats: SummaryMetric[];
  table: SummaryMetric[];
  total: number;
}

export interface MindMapLeaf {
  label: string;
  evidenceSegmentId?: string;
  more?: boolean;
}

export interface MindMapBranch {
  kind: 'section' | 'keyPoint' | 'topic' | 'decisions' | 'actions' | 'openQuestions' | 'risks';
  label: string;
  sectionIndex?: number;
  keyPointIndex?: number;
  count?: number;
  children: MindMapLeaf[];
}

export interface MindMap {
  root: string;
  branches: MindMapBranch[];
}

export interface TopicTimeline {
  durationMs: number;
  topics: { label: string; sectionIndex: number; startMs: number; endMs: number }[];
  markers: { index: number; timeMs: number; label: string }[];
}

export interface SpeakerShare {
  totalMs: number;
  speakers: { name: string; ms: number; share: number; other?: boolean }[];
}

export const METRIC_KINDS: SummaryMetricKind[];
export const METRIC_KIND_LABELS: Record<SummaryMetricKind, string>;
export function parseMetricValue(raw: unknown): { value?: number; unit?: string; approx?: boolean };
export function isLowerBetterMetric(metric: Partial<SummaryMetric> | undefined): boolean;
export function inferMetricKind(context: unknown): SummaryMetricKind;
export function normalizeSummaryMetrics(value: unknown): SummaryMetric[];
export function extractComparableNumbers(text: unknown): number[];
export function groundSummaryMetrics(metrics: unknown, transcript: unknown): SummaryMetric[];
export function normalizeDecisionEvidence(decisions: unknown): DecisionEvidence[];
export function mergeDecisionEvidence(current: { decisionEvidence?: DecisionEvidence[] } | undefined, incoming: { decisionEvidence?: DecisionEvidence[] } | undefined, decisions: string[]): DecisionEvidence[] | undefined;
export function decisionEvidenceFor(summary: { decisionEvidence?: DecisionEvidence[] } | undefined, decision: string): string | undefined;
export function deriveMetricViews(metrics: unknown): MetricViews;
export function deriveMindMap(summary: unknown, title?: string): MindMap | null;
export function deriveTopicTimeline(summary: unknown, transcript: unknown): TopicTimeline | null;
export function deriveSpeakerShare(transcript: unknown): SpeakerShare | null;
export function groupActionsByOwner<T extends { title: string; owner?: string }>(actionItems: T[] | undefined): { owner: string; pending: boolean; items: T[] }[];
export function formatClock(ms: number): string;
export function formatMetricNumber(value: number | undefined): string;

export function questionEvidenceFor(summary: { questionEvidence?: DecisionEvidence[] } | undefined, question: string): string | undefined;
export function mergeItemEvidence(current: object, incoming: object, merged: object): {decisionEvidence?: DecisionEvidence[];questionEvidence?: DecisionEvidence[]};
