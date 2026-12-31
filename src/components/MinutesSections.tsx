import { ArrowClockwise, Image as ImageIcon, LinkSimple } from "@phosphor-icons/react";
import type { Meeting, SummaryEdit, TranscriptSegment } from "../types";
import { useEvidence, type EvidenceSource } from "../hooks/useEvidence";
import { pageIdFromEvidence } from "../../shared/meeting-pages.mjs";
import { SummaryEditRow, useEditSlots } from "./SummaryEdits";
import { formatTranscriptTime } from "../lib/format";

/** from 是被点的来源标签：定位时由它移动到原文段落，交代「这句话出自这里」。 */
export type MinutesSourceJump = (ms: number, segmentId?: string, from?: Element) => void;

export function MinutesSource({ source, statement, onJump }: {
  source: EvidenceSource | undefined;
  /** 这处出处支持的那句话：出处是画面时，用它圈出对应的数字或文字。 */
  statement?: string;
  onJump: MinutesSourceJump;
}) {
  if (!source) return null;
  const time = formatTranscriptTime(source.ms);
  const pageId = pageIdFromEvidence(source.id);
  return (
    <button
      type="button"
      className="summary-point__time minutes-source"
      data-preview-ms={source.ms}
      data-preview-segment={pageId ? undefined : source.id}
      data-preview-page={pageId}
      data-preview-statement={statement}
      aria-label={`查看 ${time} 的${pageId ? "画面" : "转写原文"}`}
      onClick={(event) => onJump(source.ms, source.id, event.currentTarget)}
    >
      {pageId ? <ImageIcon size={12} aria-hidden="true" /> : <LinkSimple size={12} aria-hidden="true" />}{time}
    </button>
  );
}

export function MinutesOverview({ text, edit }: { text: string; edit?: SummaryEdit }) {
  return (
    <section className="minutes-overview" aria-label="会议概览">
      <h3>会议概览</h3>
      {edit ? <SummaryEditRow edit={edit} /> : <p>{text}</p>}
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
  const { editFor, additions } = useEditSlots();
  const evidence = useEvidence(transcript);
  if (!sections?.length) return null;
  // 章节来自模型输出：坏条目（null、非字符串文字）只跳过那一条，不能让整页纪要崩掉。
  const plain = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const pointsOf = (section: NonNullable<typeof sections>[number]) => (Array.isArray(section?.points) ? section.points : [])
    .filter((point) => point && typeof point === "object" && (plain(point.text) || plain(point.heading)));
  return (
    <section className="minutes-discussion" aria-label="分议题纪要">
      {sections.map((section, index) => {
        if (!section || typeof section !== "object") return null;
        const titleEdit = editFor("sections", plain(section.title));
        return (
        <section className="minutes-chapter" data-minutes-chapter={index} key={`${index}:${section.title}`}>
          <div className="minutes-chapter__head">
            {titleEdit ? <SummaryEditRow edit={titleEdit} /> : <h3>{section.title}</h3>}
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
          {(pointsOf(section).length > 0 || additions("points", plain(section.title)).length > 0) && <ul>
            {pointsOf(section).map((point, pointIndex) => {
              const edit = editFor("points", plain(point.text), plain(section.title));
              if (edit) return edit.before[0].text === plain(point.text).trim() ? <li key={pointIndex}><SummaryEditRow edit={edit} /></li> : null;
              return (
                <li key={pointIndex}>
                  {plain(point.heading) && <strong>{plain(point.heading)}</strong>}
                  <p>{plain(point.text)}</p>
                  <MinutesSource source={evidence(point.evidenceSegmentId)} statement={plain(point.text)} onJump={onJump} />
                </li>
              );
            })}
            {additions("points", plain(section.title)).map((edit) => <li key={edit.id}><SummaryEditRow edit={edit} /></li>)}
          </ul>}
          </div>
        </section>
        );
      })}
    </section>
  );
}
