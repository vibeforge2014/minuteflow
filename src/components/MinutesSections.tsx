import { ArrowClockwise, LinkSimple } from "@phosphor-icons/react";
import type { Meeting, TranscriptSegment } from "../types";
import { formatTranscriptTime } from "./TranscriptPanel";

export type MinutesSourceJump = (ms: number, segmentId?: string) => void;

export function MinutesSource({ ms, segmentId, onJump }: {
  ms?: number | null;
  segmentId?: string;
  onJump: MinutesSourceJump;
}) {
  if (typeof ms !== "number") return null;
  const time = formatTranscriptTime(ms);
  return (
    <button className="summary-point__time minutes-source" aria-label={`查看 ${time} 的转写原文`} onClick={() => onJump(ms, segmentId)}>
      <LinkSimple size={12} aria-hidden="true" />{time}
    </button>
  );
}

export function MinutesOverview({ text }: { text: string }) {
  return (
    <section className="minutes-overview" aria-label="会议概览">
      <h3>会议概览</h3>
      <p>{text}</p>
    </section>
  );
}

export function MinutesSections({ sections, transcript, onJump, onRegenerateSection, regeneratingIndex = null }: {
  sections?: Meeting["summary"]["discussionSections"];
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
  onRegenerateSection?(index: number): void;
  regeneratingIndex?: number | null;
}) {
  if (!sections?.length) return null;
  // 章节来自模型输出：坏条目（null、非字符串文字）只跳过那一条，不能让整页纪要崩掉。
  const plain = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const pointsOf = (section: NonNullable<typeof sections>[number]) => (Array.isArray(section?.points) ? section.points : [])
    .filter((point) => point && typeof point === "object" && (plain(point.text) || plain(point.heading)));
  const sources = new Map(transcript.filter(({ status }) => status === "final").map((segment) => [segment.id, segment]));
  return (
    <section className="minutes-discussion" aria-label="分议题纪要">
      {sections.map((section, index) => section && typeof section === "object" && (
        <section className="minutes-chapter" data-minutes-chapter={index} key={`${index}:${section.title}`}>
          <div className="minutes-chapter__head">
            <h3>{section.title}</h3>
            {onRegenerateSection && (
              <button
                type="button"
                className={`icon-button minutes-chapter__regen ${regeneratingIndex === index ? "is-busy" : ""}`}
                aria-label={`重新生成「${section.title}」`}
                title="仅重新生成这一议题章节"
                disabled={regeneratingIndex !== null}
                onClick={() => onRegenerateSection(index)}
              >
                <ArrowClockwise size={13} />
              </button>
            )}
          </div>
          <div className="minutes-chapter__body">
          {Array.isArray(section.table?.columns) && Array.isArray(section.table?.rows) && (
            <div className="minutes-chapter__table">
              <table aria-label={section.title}>
                <thead><tr>{section.table.columns.map((column, columnIndex) => <th scope="col" key={columnIndex}>{plain(column)}</th>)}</tr></thead>
                <tbody>{section.table.rows.filter(Array.isArray).map((row, rowIndex) => (
                  <tr key={rowIndex}>{row.map((cell, cellIndex) => cellIndex === 0
                    ? <th scope="row" key={cellIndex}>{plain(cell)}</th>
                    : <td key={cellIndex}>{plain(cell) || "—"}</td>)}</tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {pointsOf(section).length > 0 && <ul>
            {pointsOf(section).map((point, pointIndex) => {
              const source = point.evidenceSegmentId ? sources.get(point.evidenceSegmentId) : undefined;
              return (
                <li key={pointIndex}>
                  {plain(point.heading) && <strong>{plain(point.heading)}</strong>}
                  <p>{plain(point.text)}</p>
                  <MinutesSource ms={source?.startMs} segmentId={source?.id} onJump={onJump} />
                </li>
              );
            })}
          </ul>}
          </div>
        </section>
      ))}
    </section>
  );
}
