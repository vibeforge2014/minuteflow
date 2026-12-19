/**
 * 纪要的结构化视图：议题脑图、议题时间线 + 发言占比、关键数据图表、待办看板。
 *
 * 数据全部来自 shared/minutes-structure.mjs 的纯函数推导；推不出来就不渲染。
 * 每块外面包一层 MinutesVisualBoundary：数据异常导致渲染抛错时只隐藏这一块，
 * 下方的文字纪要照常可读，不会白屏。图形一律原生 SVG / CSS 绘制，不引入图表依赖。
 */
import { Component, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check } from "@phosphor-icons/react";
import {
  METRIC_KIND_LABELS,
  deriveMetricViews,
  deriveMindMap,
  deriveSpeakerShare,
  deriveTopicTimeline,
  formatClock,
  formatMetricNumber,
  groupActionsByOwner,
  type MindMap,
  type MindMapBranch,
  type SummaryMetric
} from "../../shared/minutes-structure.mjs";
import type { ActionItem, MeetingSummary, TranscriptSegment } from "../types";
import { MinutesSource, type MinutesSourceJump } from "./MinutesSections";
import "./minutes-structure.css";

/** 结构视图里的跳转目标：交给文档区滚动到对应的文字纪要。 */
export type MinutesRevealTarget =
  | { kind: "section"; index: number }
  | { kind: "keyPoint"; index: number }
  | { kind: "actions" | "decisions" | "openQuestions" | "risks" };

export class MinutesVisualBoundary extends Component<{ label: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn(`[minutes] ${this.props.label}渲染失败，已退回文字纪要：`, error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** 段落 id → 原文时间，供图形元素回链转写。 */
function useSegmentLookup(transcript: TranscriptSegment[]) {
  return useMemo(() => {
    const byId = new Map(transcript.filter((segment) => segment.status === "final").map((segment) => [segment.id, segment]));
    return (segmentId?: string) => (segmentId ? byId.get(segmentId) : undefined);
  }, [transcript]);
}

function activateOnKey(event: KeyboardEvent, action: () => void) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

/* ---------------- 会议结构：脑图 / 时间线 ---------------- */

export function MinutesStructure({ title, summary, transcript, onJump, onReveal }: {
  title: string;
  summary: MeetingSummary;
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
  onReveal(target: MinutesRevealTarget): void;
}) {
  const map = useMemo(() => deriveMindMap(summary, title), [summary, title]);
  const timeline = useMemo(() => deriveTopicTimeline(summary, transcript), [summary, transcript]);
  const share = useMemo(() => deriveSpeakerShare(transcript), [transcript]);
  const views = [
    ...(map ? [{ id: "map", label: "脑图" } as const] : []),
    ...(timeline || share ? [{ id: "timeline", label: "时间线" } as const] : [])
  ];
  const [picked, setPicked] = useState<"map" | "timeline">("map");
  const tabsId = useId();
  if (!views.length) return null;
  const active = views.some((view) => view.id === picked) ? picked : views[0].id;

  return (
    <section className="minutes-structure" aria-label="会议结构">
      <header className="minutes-structure__head">
        <h3>会议结构</h3>
        {views.length > 1 && (
          <div className="minutes-segmented" role="tablist" aria-label="会议结构视图">
            {views.map((view) => (
              <button
                key={view.id}
                role="tab"
                id={`${tabsId}-${view.id}`}
                aria-selected={active === view.id}
                aria-controls={`${tabsId}-panel`}
                className={active === view.id ? "is-active" : ""}
                onClick={() => setPicked(view.id)}
              >
                {view.label}
              </button>
            ))}
          </div>
        )}
      </header>
      <div
        key={active}
        id={`${tabsId}-panel`}
        role={views.length > 1 ? "tabpanel" : undefined}
        aria-labelledby={views.length > 1 ? `${tabsId}-${active}` : undefined}
        className="minutes-structure__panel content-view-enter"
      >
        {active === "map" && map && <MindMapView map={map} transcript={transcript} onJump={onJump} onReveal={onReveal} />}
        {active === "timeline" && (
          <>
            {timeline && <TopicTimelineView timeline={timeline} onJump={onJump} onReveal={onReveal} />}
            {share && <SpeakerShareView share={share} />}
          </>
        )}
      </div>
    </section>
  );
}

const MAP_FONT = 13;
const MAP_ROOT_FONT = 14;
const MAP_ROW = 32;
const MAP_NODE_HEIGHT = 26;
const MAP_PAD_X = 11;
const MAP_COLUMN_GAP = 40;
const MAP_BRANCH_GAP = 10;
const SECTION_TONES = ["accent", "violet", "sky", "green", "amber"] as const;
const COUNT_TONES: Record<string, string> = { decisions: "green", actions: "accent", openQuestions: "amber", risks: "red" };

/** 文字宽度估算：CJK/全角按 1em，其余按 0.6em；SVG 里没有布局引擎，留足余量即可。 */
function measureLabel(label: string, fontSize: number) {
  let width = 0;
  for (const char of label) width += (char.codePointAt(0) ?? 0) > 0x2e80 ? fontSize : fontSize * 0.6;
  return Math.ceil(width + MAP_PAD_X * 2);
}

function branchLabel(branch: MindMapBranch) {
  return typeof branch.count === "number" ? `${branch.label} ${branch.count}` : branch.label;
}

function MindMapView({ map, transcript, onJump, onReveal }: {
  map: MindMap;
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
  onReveal(target: MinutesRevealTarget): void;
}) {
  const lookup = useSegmentLookup(transcript);
  const layout = useMemo(() => {
    const rootWidth = measureLabel(map.root, MAP_ROOT_FONT);
    const branchWidths = map.branches.map((branch) => measureLabel(branchLabel(branch), MAP_FONT));
    const branchColumn = Math.max(...branchWidths);
    const leafX = rootWidth + MAP_COLUMN_GAP * 2 + branchColumn;
    let cursor = MAP_NODE_HEIGHT / 2 + 4;
    let maxRight = rootWidth + MAP_COLUMN_GAP + branchColumn;
    const branches = map.branches.map((branch, index) => {
      const leaves = branch.children.map((leaf, leafIndex) => {
        const width = measureLabel(leaf.label, MAP_FONT - 1);
        maxRight = Math.max(maxRight, leafX + width);
        return { leaf, y: cursor + leafIndex * MAP_ROW, width };
      });
      const rows = Math.max(1, leaves.length);
      const y = leaves.length ? (leaves[0].y + leaves[leaves.length - 1].y) / 2 : cursor;
      cursor += rows * MAP_ROW + MAP_BRANCH_GAP;
      const tone = branch.kind === "section" || branch.kind === "keyPoint" || branch.kind === "topic"
        ? SECTION_TONES[index % SECTION_TONES.length]
        : COUNT_TONES[branch.kind] ?? "accent";
      return { branch, y, width: branchWidths[index], leaves, tone };
    });
    // cursor 已越过最后一行：回退到最后一行中心，再加半个节点高和下边距。
    const height = cursor - MAP_BRANCH_GAP - MAP_ROW + MAP_NODE_HEIGHT / 2 + 4;
    const rootY = branches.length ? (branches[0].y + branches[branches.length - 1].y) / 2 : height / 2;
    return { rootWidth, branchX: rootWidth + MAP_COLUMN_GAP, leafX, branches, rootY, width: maxRight + 4, height: Math.max(height, MAP_ROW) };
  }, [map]);

  const branchTarget = (branch: MindMapBranch): MinutesRevealTarget | null => {
    if (branch.kind === "section" && typeof branch.sectionIndex === "number") return { kind: "section", index: branch.sectionIndex };
    if (branch.kind === "keyPoint" && typeof branch.keyPointIndex === "number") return { kind: "keyPoint", index: branch.keyPointIndex };
    if (branch.kind === "actions" || branch.kind === "decisions" || branch.kind === "openQuestions" || branch.kind === "risks") return { kind: branch.kind };
    return null;
  };
  const curve = (x1: number, y1: number, x2: number, y2: number) => {
    const middle = (x1 + x2) / 2;
    return `M${x1},${y1} C${middle},${y1} ${middle},${y2} ${x2},${y2}`;
  };

  return (
    <div className="minutes-mindmap">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="group"
        aria-label={`议题脑图：${map.root}`}
      >
        {layout.branches.map(({ branch, y, leaves, width, tone }, index) => (
          <g key={`edges-${index}`} className={`mindmap-tone--${tone}`}>
            <path className="mindmap-edge" d={curve(layout.rootWidth, layout.rootY, layout.branchX, y)} />
            {leaves.map(({ y: leafY }, leafIndex) => (
              <path key={leafIndex} className="mindmap-edge mindmap-edge--leaf" d={curve(layout.branchX + width, y, layout.leafX, leafY)} />
            ))}
          </g>
        ))}
        <g className="mindmap-node mindmap-node--root" transform={`translate(0 ${layout.rootY - MAP_NODE_HEIGHT / 2})`}>
          <rect width={layout.rootWidth} height={MAP_NODE_HEIGHT} rx={MAP_NODE_HEIGHT / 2} />
          <text x={layout.rootWidth / 2} y={MAP_NODE_HEIGHT / 2}>{map.root}</text>
        </g>
        {layout.branches.map(({ branch, y, width, leaves, tone }, index) => {
          const target = branchTarget(branch);
          return (
            <g key={`nodes-${index}`} className={`mindmap-tone--${tone}`}>
              <g
                className={`mindmap-node mindmap-node--branch ${target ? "is-interactive" : ""}`}
                transform={`translate(${layout.branchX} ${y - MAP_NODE_HEIGHT / 2})`}
                role={target ? "button" : undefined}
                tabIndex={target ? 0 : undefined}
                aria-label={target ? `查看「${branchLabel(branch)}」` : undefined}
                onClick={target ? () => onReveal(target) : undefined}
                onKeyDown={target ? (event) => activateOnKey(event, () => onReveal(target)) : undefined}
              >
                <title>{branchLabel(branch)}</title>
                <rect width={width} height={MAP_NODE_HEIGHT} rx={8} />
                <text x={MAP_PAD_X} y={MAP_NODE_HEIGHT / 2}>
                  {branch.label}
                  {typeof branch.count === "number" && <tspan className="mindmap-count" dx={5}>{branch.count}</tspan>}
                </text>
              </g>
              {leaves.map(({ leaf, y: leafY, width: leafWidth }, leafIndex) => {
                const source = lookup(leaf.evidenceSegmentId);
                const action = source
                  ? () => onJump(source.startMs, source.id)
                  : leaf.more && target ? () => onReveal(target) : null;
                return (
                  <g
                    key={leafIndex}
                    className={`mindmap-node mindmap-node--leaf ${action ? "is-interactive" : ""} ${leaf.more ? "is-more" : ""}`}
                    transform={`translate(${layout.leafX} ${leafY - (MAP_NODE_HEIGHT - 4) / 2})`}
                    role={action ? "button" : undefined}
                    tabIndex={action ? 0 : undefined}
                    aria-label={action ? (source ? `查看「${leaf.label}」的转写原文 ${formatClock(source.startMs)}` : `查看「${branch.label}」全部小结`) : undefined}
                    onClick={action ?? undefined}
                    onKeyDown={action ? (event) => activateOnKey(event, action) : undefined}
                  >
                    <title>{source ? `${leaf.label} · ${formatClock(source.startMs)}` : leaf.label}</title>
                    <rect width={leafWidth} height={MAP_NODE_HEIGHT - 4} rx={(MAP_NODE_HEIGHT - 4) / 2} />
                    <text x={MAP_PAD_X} y={(MAP_NODE_HEIGHT - 4) / 2}>{leaf.label}</text>
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const percent = (value: number, total: number) => `${Math.max(0, Math.min(100, (value / total) * 100))}%`;

function TopicTimelineView({ timeline, onJump, onReveal }: {
  timeline: NonNullable<ReturnType<typeof deriveTopicTimeline>>;
  onJump: MinutesSourceJump;
  onReveal(target: MinutesRevealTarget): void;
}) {
  const { durationMs, topics, markers } = timeline;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => Math.round(durationMs * ratio));
  return (
    <div className="minutes-timeline" role="group" aria-label={`议题时间线，全长 ${formatClock(durationMs)}`}>
      {markers.length > 0 && (
        <div className="minutes-timeline__row">
          <span className="minutes-timeline__label">关键结论</span>
          <div className="minutes-timeline__track minutes-timeline__track--markers">
            {markers.map((marker) => (
              <button
                key={marker.index}
                className="minutes-timeline__marker"
                style={{ left: percent(marker.timeMs, durationMs) }}
                aria-label={`关键结论「${marker.label}」，${formatClock(marker.timeMs)}`}
                title={`${formatClock(marker.timeMs)} · ${marker.label}`}
                onClick={() => onJump(marker.timeMs)}
              />
            ))}
          </div>
        </div>
      )}
      {topics.map((topic, index) => (
        <div className="minutes-timeline__row" key={`${topic.sectionIndex}-${index}`}>
          <button
            className="minutes-timeline__label minutes-timeline__label--link"
            onClick={() => onReveal({ kind: "section", index: topic.sectionIndex })}
            title={topic.label}
          >
            {topic.label}
          </button>
          <div className="minutes-timeline__track">
            <button
              className={`minutes-timeline__span mindmap-tone--${SECTION_TONES[index % SECTION_TONES.length]}`}
              style={{
                left: percent(topic.startMs, durationMs),
                width: `max(6px, ${percent(topic.endMs - topic.startMs, durationMs)})`
              }}
              aria-label={`「${topic.label}」${formatClock(topic.startMs)} 至 ${formatClock(topic.endMs)}，查看转写原文`}
              title={`${formatClock(topic.startMs)}–${formatClock(topic.endMs)}`}
              onClick={() => onJump(topic.startMs)}
            />
          </div>
        </div>
      ))}
      <div className="minutes-timeline__row minutes-timeline__row--axis" aria-hidden="true">
        <span />
        <div className="minutes-timeline__axis">
          {ticks.map((tick, index) => (
            <span key={index} style={{ left: percent(tick, durationMs) }}>{formatClock(tick)}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

function SpeakerShareView({ share }: { share: NonNullable<ReturnType<typeof deriveSpeakerShare>> }) {
  return (
    <figure className="minutes-share">
      <figcaption>发言占比</figcaption>
      <div className="minutes-share__bar" aria-hidden="true">
        {share.speakers.map((speaker, index) => (
          <i key={speaker.name} className={`minutes-share__part minutes-share__part--${speaker.other ? "other" : index}`} style={{ flexGrow: speaker.share }} />
        ))}
      </div>
      <ul className="minutes-share__legend">
        {share.speakers.map((speaker, index) => (
          <li key={speaker.name}>
            <i className={`minutes-share__part minutes-share__part--${speaker.other ? "other" : index}`} aria-hidden="true" />
            <span>{speaker.name}</span>
            <strong>{Math.round(speaker.share * 100)}%</strong>
          </li>
        ))}
      </ul>
    </figure>
  );
}

/* ---------------- 关键数据 ---------------- */

const metricName = (metric: SummaryMetric) => [metric.entity, metric.metric].filter(Boolean).join(" · ");
// 百分号、千分号紧贴数字，其余单位前留空格（「92%」「1.8 秒」）。
const unitSuffix = (unit?: string) => !unit ? "" : unit === "%" || unit === "‰" ? unit : ` ${unit}`;
const metricValueText = (metric: SummaryMetric) => typeof metric.value === "number"
  ? `${metric.approx ? "约 " : ""}${formatMetricNumber(metric.value)}${unitSuffix(metric.unit)}`
  : metric.raw;

export function MinutesMetrics({ metrics, transcript, onJump }: {
  metrics?: SummaryMetric[];
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
}) {
  const views = useMemo(() => deriveMetricViews(metrics), [metrics]);
  const lookup = useSegmentLookup(transcript);
  if (!views.total) return null;
  const source = (metric: SummaryMetric) => {
    const segment = lookup(metric.evidenceSegmentId);
    return <MinutesSource ms={segment?.startMs} segmentId={segment?.id} onJump={onJump} />;
  };

  return (
    <section className="minutes-metrics" aria-label="关键数据">
      <h3>关键数据</h3>
      {views.stats.length > 0 && (
        <ul className="minutes-metrics__stats">
          {views.stats.map((metric, index) => (
            <li key={index} className={`minutes-stat minutes-stat--${metric.kind}`}>
              <span className="minutes-stat__label">{metricName(metric)}</span>
              <strong>
                {metric.approx && <small>约</small>}
                {formatMetricNumber(metric.value)}
                {metric.unit && <small>{metric.unit}</small>}
              </strong>
              <span className="minutes-stat__meta">
                {metric.kind !== "actual" && <em>{METRIC_KIND_LABELS[metric.kind]}</em>}
                {source(metric)}
              </span>
            </li>
          ))}
        </ul>
      )}

      {views.progress.map((group, groupIndex) => (
        <figure className="minutes-chart" key={`progress-${groupIndex}`}>
          <figcaption>{group.metric}<span>{group.rows.every((row) => row.lowerIsBetter) ? "达成度 · 越低越好" : "完成度"}</span></figcaption>
          <ul>
            {group.rows.map((row, rowIndex) => {
              const over = row.ratio > 1;
              return (
                <li key={rowIndex} className="minutes-chart__row">
                  <span className="minutes-chart__label" title={row.label}>{row.label}</span>
                  <span
                    className={`minutes-chart__track minutes-chart__track--progress ${over ? "is-over" : ""}`}
                    role="meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(row.ratio * 100)}
                    aria-label={`${row.label}${row.lowerIsBetter ? "达成" : "完成"} ${Math.round(row.ratio * 100)}%`}
                  >
                    <i style={{ width: percent(Math.min(row.ratio, 1), 1) }} />
                  </span>
                  <span className="minutes-chart__value">
                    {metricValueText(row.current)}<span> / 目标{row.lowerIsBetter ? " ≤ " : " "}{metricValueText(row.target)} · {Math.round(row.ratio * 100)}%</span>
                  </span>
                  {source(row.current)}
                </li>
              );
            })}
          </ul>
        </figure>
      ))}

      {views.bars.map((chart, chartIndex) => (
        <figure className="minutes-chart" key={`bars-${chartIndex}`}>
          <figcaption>
            {chart.metric}
            {(chart.kind !== "actual" || chart.unit) && (
              <span>{[chart.kind !== "actual" ? METRIC_KIND_LABELS[chart.kind] : "", chart.unit].filter(Boolean).join(" · ")}</span>
            )}
          </figcaption>
          <ul>
            {chart.items.map((metric, index) => (
              <li key={index} className="minutes-chart__row">
                <span className="minutes-chart__label" title={metric.entity || metric.metric}>{metric.entity || metric.metric}</span>
                <span className="minutes-chart__track" aria-hidden="true">
                  <i style={{ width: chart.max > 0 ? percent(metric.value ?? 0, chart.max) : "0%" }} />
                </span>
                <span className="minutes-chart__value">{metricValueText(metric)}</span>
                {source(metric)}
              </li>
            ))}
          </ul>
        </figure>
      ))}

      {views.table.length > 0 && (
        <div className="minutes-metrics__table">
          <table aria-label="其余数据">
            <thead><tr><th scope="col">对象</th><th scope="col">指标</th><th scope="col">数值</th><th scope="col">类型</th></tr></thead>
            <tbody>
              {views.table.map((metric, index) => (
                <tr key={index}>
                  <th scope="row">{metric.entity || "—"}</th>
                  <td>{metric.metric || "—"}</td>
                  <td>
                    {metric.raw}
                    {metric.unverified && (
                      <span className="minutes-metrics__unverified" title="转写原文中没有找到这个数字">待核实</span>
                    )}
                    {source(metric)}
                  </td>
                  <td>{METRIC_KIND_LABELS[metric.kind]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* ---------------- 待办看板 ---------------- */

/**
 * 列表 ⇄ 看板切换时，同一条行动项在两种布局里共用一个转场名：读作「这一行挪到了负责人那一栏」。
 * 名字只在 action-layout 转场期间生效（见 CSS），平时不影响其他视图切换。
 */
export function actionTransitionName(id: string) {
  return `action-${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

const STATUS_LABELS: Record<ActionItem["status"], string> = { todo: "未开始", in_progress: "进行中", done: "已完成" };

export function ActionBoard({ items, transcript, onJump, onToggleDone }: {
  items: ActionItem[];
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
  onToggleDone(item: ActionItem): void;
}) {
  const groups = useMemo(() => groupActionsByOwner(items), [items]);
  const lookup = useSegmentLookup(transcript);
  return (
    <div className="action-board">
      {groups.map((group) => (
        <section key={group.owner} className={`action-board__lane ${group.pending ? "is-pending" : ""}`} aria-label={`${group.owner}的行动项`}>
          <header><h3>{group.owner}</h3><span>{group.items.length}</span></header>
          <ul>
            {group.items.map((item) => {
              const segment = item.evidenceSegmentIds?.map((id) => lookup(id)).find(Boolean);
              return (
                <li
                  key={item.id}
                  data-action-vt
                  style={{ viewTransitionName: actionTransitionName(item.id) }}
                  className={`action-card ${item.done ? "is-done" : ""}`}
                >
                  <button
                    className="action-card__check"
                    role="checkbox"
                    aria-checked={item.done}
                    aria-label={`${item.done ? "标记为未完成" : "标记为已完成"}：${item.title}`}
                    onClick={() => onToggleDone(item)}
                  >
                    {item.done && <Check size={11} weight="bold" />}
                  </button>
                  <p>{item.title}</p>
                  <div className="action-card__meta">
                    <span className={`action-card__due ${!item.dueDate || item.dueDate === "待确认" ? "is-pending" : ""}`}>{item.dueDate || "待确认"}</span>
                    <span className={`status status--${item.status}`}>{STATUS_LABELS[item.status] ?? STATUS_LABELS.todo}</span>
                    <MinutesSource ms={segment?.startMs} segmentId={segment?.id} onJump={onJump} />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
