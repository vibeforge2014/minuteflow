/**
 * 纪要版本：左边是留下的版本，右边是那一版的内容，现在没有的句子标出来。
 * 恢复前当前这份会自动留成新版本，所以恢复也能撤销。
 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ClockCounterClockwise, X } from "@phosphor-icons/react";
import type { Meeting, SummaryRevision } from "../types";
import { api } from "../lib/api";
import { markdownToHtml } from "../lib/markdown";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import { markdown } from "../../shared/export-formatters.mjs";
import { SUMMARY_CHANGE_LABELS, describeRevision } from "../../shared/summary-revisions.mjs";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

const minutesHtml = (meeting: Meeting) => markdownToHtml(markdown(meeting, { scope: "summary" }));

/** 逐块比较文字：现在这份里没有的句子加标记，扫一眼就知道恢复会带回什么。 */
export function markMissingBlocks(html: string, currentHtml: string) {
  const parse = (value: string) => new DOMParser().parseFromString(value, "text/html");
  const blocks = "li, p, td, h3";
  const plain = (element: Element) => (element.textContent ?? "").replace(/\s+/g, " ").trim();
  const existing = new Set([...parse(currentHtml).querySelectorAll(blocks)].map(plain));
  const document = parse(html);
  for (const element of document.querySelectorAll(blocks)) {
    if (element.querySelector(blocks)) continue;
    const text = plain(element);
    if (text && !existing.has(text)) element.classList.add("is-missing");
  }
  return document.body.innerHTML;
}

export function SummaryRevisionsDialog({ open, meeting, onClose, onRestore }: {
  open: boolean;
  meeting: Meeting;
  onClose(): void;
  onRestore(revision: SummaryRevision): void;
}) {
  const { mounted, closing } = useExitPresence(open, 170);
  const dialogRef = useDialogFocus<HTMLElement>(open, { onEscape: onClose });
  const [revisions, setRevisions] = useState<SummaryRevision[] | null>(null);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState("");

  useEffect(() => {
    if (!open) return;
    let active = true;
    setRevisions(null);
    setError("");
    api.summary.revisions(meeting.id)
      .then((items) => {
        if (!active) return;
        setRevisions(items);
        setSelectedId(items[0]?.id ?? "");
      })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : "读不到纪要版本。"); });
    return () => { active = false; };
  }, [open, meeting.id]);

  const selected = revisions?.find((item) => item.id === selectedId);
  const preview = useMemo(
    () => (open && selected ? markMissingBlocks(minutesHtml({ ...meeting, summary: selected.summary }), minutesHtml(meeting)) : ""),
    [open, meeting, selected]
  );

  if (!mounted) return null;
  return createPortal(
    <div className={`modal-backdrop ${closing ? "is-closing" : ""}`} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section ref={dialogRef} className="dialog export-dialog revisions-dialog" role="dialog" aria-modal="true" aria-labelledby="revisions-dialog-title">
        <header className="export-dialog__header">
          <h2 id="revisions-dialog-title"><ClockCounterClockwise size={18} weight="duotone" />纪要版本</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose}><X size={17} /></button>
        </header>
        {revisions?.length ? (
          <div className="export-dialog__body">
            <nav className="export-dialog__groups" aria-label="选择版本">
              {revisions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`export-dialog__item ${item.id === selectedId ? "is-active" : ""}`}
                  aria-pressed={item.id === selectedId}
                  onClick={() => setSelectedId(item.id)}
                >
                  <span>
                    <strong>{timeFormat.format(new Date(item.createdAt))} {SUMMARY_CHANGE_LABELS[item.reason] ?? SUMMARY_CHANGE_LABELS.generate}</strong>
                    <small>{describeRevision(item.summary)}</small>
                  </span>
                </button>
              ))}
            </nav>
            <div className="revisions-dialog__preview markdown-body" dangerouslySetInnerHTML={{ __html: preview }} />
          </div>
        ) : (
          <p className="revisions-dialog__empty">{error || (revisions ? "还没有旧版本。" : "正在读取…")}</p>
        )}
        <footer className="export-dialog__actions">
          <span className="export-dialog__note">{selected ? "标出的句子现在的纪要里没有。" : ""}</span>
          <button className="button" onClick={onClose}>关闭</button>
          {selected && <button className="button button--primary" onClick={() => onRestore(selected)}>恢复这一版</button>}
        </footer>
      </section>
    </div>,
    document.body
  );
}
