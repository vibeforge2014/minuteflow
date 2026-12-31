import { Children, isValidElement, type ReactNode } from "react";
import { orderedMinutes } from "../../shared/minutes-order.mjs";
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

/** 排列实际存在的 React 块，保持原始章节索引、编辑状态和键盘阅读顺序。 */
export function MinutesFlow({ summary, children }: { summary: Meeting["summary"]; children: ReactNode }) {
  if (!Array.isArray(summary.readingOrder)) return <>{children}</>;
  const blocks = new Map<string, ReactNode>();
  Children.forEach(children, (child) => {
    if (isValidElement(child)) blocks.set(String(child.key ?? blocks.size), child);
  });
  return <>{orderedMinutes(summary, blocks)}</>;
}

export function MinutesOverview({ text, edit, plain }: { text: string; edit?: SummaryEdit; plain?: boolean }) {
  return (
    <section className="minutes-overview" aria-label="会议概览">
      {!plain && <h3>会议概览</h3>}
      {edit ? <SummaryEditRow edit={edit} /> : <p>{text}</p>}
    </section>
  );
}

interface MinutesSectionProps {
  sections?: Meeting["summary"]["discussionSections"];
  startIndex?: number;
  onJump: MinutesSourceJump;
  onRegenerateSection?(index: number): void;
  regeneratingIndex?: number | null;
}

export function MinutesSections({ transcript, ...props }: MinutesSectionProps & { transcript: TranscriptSegment[] }) {
  const evidence = useEvidence(transcript);
  return <MinutesBody {...props} evidence={evidence} />;
}

export function MinutesBody({ sections, startIndex = 0, evidence, onJump, onRegenerateSection, regeneratingIndex = null }:
  MinutesSectionProps & { evidence: ReturnType<typeof useEvidence> }) {
  const { editFor, additions } = useEditSlots();
  if (!Array.isArray(sections) || !sections.length) return null;
  // 章节来自模型输出：坏条目（null、非字符串文字）只跳过那一条，不能让整页纪要崩掉。
  const plain = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
  const pointsOf = (section: NonNullable<typeof sections>[number]) => (Array.isArray(section?.points) ? section.points : [])
    .filter((point) => point && typeof point === "object" && (plain(point.text) || plain(point.heading)));
  return (
    <section className="minutes-discussion" aria-label="分议题纪要">
      {sections.map((section, offset) => {
        const index = startIndex + offset;
        if (!section || typeof section !== "object") return null;
        const titleEdit = editFor("sections", plain(section.title));
        const name = plain(section.title) || `第 ${index + 1} 段`;
        const Items = section.format === "prose" ? "div" : "ul";
        const Item = section.format === "prose" ? "div" : "li";
        return (
        <section className={plain(section.title) || titleEdit || !onRegenerateSection ? "minutes-chapter" : "minutes-chapter minutes-chapter--untitled"} data-minutes-chapter={index} key={`${index}:${section.title}`}>
          {(titleEdit || plain(section.title) || onRegenerateSection) && <div className="minutes-chapter__head">
            {titleEdit ? <SummaryEditRow edit={titleEdit} /> : plain(section.title) && <h3>{plain(section.title)}</h3>}
            {onRegenerateSection && (
              <button
                type="button"
                className={`icon-button minutes-chapter__regen ${regeneratingIndex === index ? "is-busy" : ""}`}
                aria-label={`重新生成「${name}」`}
                title="仅重新生成这一议题章节"
                disabled={regeneratingIndex !== null}
                onClick={() => onRegenerateSection(index)}
              >
                <ArrowClockwise size={13} />
              </button>
            )}
          </div>}
          <div className="minutes-chapter__body">
          {Array.isArray(section.table?.columns) && Array.isArray(section.table?.rows) && (
            <div className="minutes-chapter__table">
              <table aria-label={name}>
                <thead><tr>{section.table.columns.map((column, columnIndex) => <th scope="col" key={columnIndex}>{plain(column)}</th>)}</tr></thead>
                <tbody>{section.table.rows.filter(Array.isArray).map((row, rowIndex) => (
                  <tr key={rowIndex}>{row.map((cell, cellIndex) => cellIndex === 0
                    ? <th scope="row" key={cellIndex}>{plain(cell)}</th>
                    : <td key={cellIndex}>{plain(cell) || "—"}</td>)}</tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {(pointsOf(section).length > 0 || additions("points", plain(section.title)).length > 0) && <Items className={section.format === "prose" ? "minutes-prose" : undefined}>
            {pointsOf(section).map((point, pointIndex) => {
              const edit = editFor("points", plain(point.text), plain(section.title));
              if (edit) return edit.before[0].text === plain(point.text).trim() ? <Item key={pointIndex}><SummaryEditRow edit={edit} /></Item> : null;
              return (
                <Item key={pointIndex}>
                  {plain(point.heading) && <strong>{plain(point.heading)}</strong>}
                  <p>{plain(point.text)}</p>
                  <MinutesSource source={evidence(point.evidenceSegmentId)} statement={plain(point.text)} onJump={onJump} />
                </Item>
              );
            })}
            {additions("points", plain(section.title)).map((edit) => <Item key={edit.id}><SummaryEditRow edit={edit} /></Item>)}
          </Items>}
          </div>
        </section>
        );
      })}
    </section>
  );
}
