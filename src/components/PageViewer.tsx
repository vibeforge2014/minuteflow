/**
 * 放大查看一页画面。从纪要或回答里的引用打开时，圈出那句话对应的数字或文字；
 * 圈的位置来自本机认字时的文字框，不用模型给的坐标。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Eye, TextAlignLeft, Trash, X } from "@phosphor-icons/react";
import type { MeetingPage } from "../types";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import { morphFromOrigin, takeMorphOrigin } from "../lib/motion";
import { usePagesStore } from "../store/pagesStore";
import { ConfirmDialog, useConfirmDialog } from "./ConfirmDialog";
import { PageImage } from "./PageCard";
import { formatPageTime, locateOnPage, PAGE_KINDS, pageTitle } from "../../shared/meeting-pages.mjs";

const EMPTY: MeetingPage[] = [];

export function PageViewer({ onLocate, notify }: {
  /** 回到转写里这一页出现的位置；有录音时一并定位播放。 */
  onLocate(page: MeetingPage): void;
  notify(message: string): void;
}) {
  const viewer = usePagesStore((state) => state.viewer);
  const pages = usePagesStore((state) => (state.viewer ? state.byMeeting[state.viewer.meetingId] : undefined)) ?? EMPTY;
  const { closeViewer, showInViewer, openReading, remove } = usePagesStore.getState();
  const confirm = useConfirmDialog();
  const [showText, setShowText] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const index = pages.findIndex((page) => page.id === viewer?.pageId);
  const live = index >= 0 ? pages[index] : null;
  // 关闭动画期间 viewer 已经清空，画面要留到动画结束。
  const last = useRef<{ page: MeetingPage; statement?: string } | null>(null);
  if (live && viewer) last.current = { page: live, statement: viewer.statement };
  const open = Boolean(live);
  const { mounted, closing } = useExitPresence(open, 170);
  const dialogRef = useDialogFocus<HTMLElement>(open && !confirm.open, { onEscape: closeViewer });

  useLayoutEffect(() => {
    if (!open || !frameRef.current) return;
    const origin = takeMorphOrigin("page-viewer");
    if (origin) morphFromOrigin(frameRef.current, origin);
  }, [open]);
  useEffect(() => { if (!open) setShowText(false); }, [open]);

  const page = live ?? last.current?.page;
  const statement = live ? viewer?.statement : last.current?.statement;
  const rings = useMemo(() => (page && statement ? locateOnPage(page.boxes, statement) : []), [page, statement]);

  if (!mounted || !page) return null;
  const step = (offset: number) => {
    const next = pages[index + offset];
    if (next) showInViewer(next.id);
  };
  const askDelete = async () => {
    const yes = await confirm.confirm({
      title: "删除这一页画面？",
      body: "图片和识别出的文字会从这台设备删除，无法恢复。纪要里已经写下的内容不变。",
      confirmLabel: "删除",
      destructive: true
    });
    if (!yes) return;
    const neighbour = pages[index + 1] ?? pages[index - 1];
    try {
      await remove(page);
      if (neighbour) showInViewer(neighbour.id);
      else closeViewer();
    } catch (error) {
      notify(error instanceof Error ? error.message : "删除失败。");
    }
  };

  return createPortal(
    <>
      <div className={`modal-backdrop ${closing ? "is-closing" : ""}`} onMouseDown={(event) => event.target === event.currentTarget && closeViewer()}>
        <section
          ref={dialogRef}
          className="dialog page-viewer"
          role="dialog"
          aria-modal="true"
          aria-labelledby="page-viewer-title"
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") step(-1);
            else if (event.key === "ArrowRight") step(1);
          }}
        >
          <header className="export-dialog__header">
            <h2 id="page-viewer-title">{pageTitle(page)}</h2>
            <button type="button" className="transcript-time" aria-label={`定位到 ${formatPageTime(page.startMs)}`} onClick={() => { closeViewer(); onLocate(page); }}>{formatPageTime(page.startMs)}</button>
            {page.reading && <span className="page-viewer__kind">{PAGE_KINDS[page.reading.kind]}</span>}
            <span className="page-viewer__spacer" />
            {(page.text || page.reading) && (
              <button type="button" className={`icon-button ${showText ? "is-active" : ""}`} aria-pressed={showText} aria-label="显示文字" title="显示文字" onClick={() => setShowText((value) => !value)}><TextAlignLeft size={17} /></button>
            )}
            <button type="button" className="icon-button" aria-label="让模型看图" title={page.reading ? "让模型再看一次" : "让模型看图"} onClick={() => openReading(page.meetingId, [page.id])}><Eye size={17} /></button>
            <button type="button" className="icon-button" aria-label="删除这一页" title="删除这一页" onClick={() => void askDelete()}><Trash size={17} /></button>
            <button type="button" className="icon-button" aria-label="关闭" onClick={closeViewer}><X size={17} /></button>
          </header>
          <div className={`page-viewer__body ${showText ? "has-text" : ""}`}>
            <div className="page-viewer__stage">
              <div ref={frameRef} className="page-viewer__frame" key={page.id} style={{ aspectRatio: `${page.width} / ${page.height}`, "--page-ratio": page.width / page.height } as CSSProperties}>
                <PageImage page={page} />
                {rings.map((rect, order) => (
                  <i
                    key={`${rect.x}:${rect.y}`}
                    className="page-viewer__ring"
                    style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%`, animationDelay: `${260 + order * 90}ms` }}
                    aria-hidden="true"
                  />
                ))}
              </div>
            </div>
            {showText && (
              <aside className="page-viewer__text" aria-label="识别出的文字">
                {page.reading && (
                  <>
                    <h3>读图所得</h3>
                    <ul>{page.reading.facts.map((fact) => <li key={fact.text}>{fact.text}{fact.unverified && <em className="page-unverified">未核对</em>}</li>)}</ul>
                    {page.reading.table && (
                      <table>
                        <thead><tr>{page.reading.table.columns.map((cell, column) => <th key={column}>{cell}</th>)}</tr></thead>
                        <tbody>{page.reading.table.rows.map((row, line) => <tr key={line}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
                      </table>
                    )}
                    {page.reading.table?.unverified && <em className="page-unverified">表格未核对</em>}
                  </>
                )}
                {page.text && <><h3>本机识别</h3><pre>{page.text}</pre></>}
              </aside>
            )}
          </div>
          {pages.length > 1 && index >= 0 && (
            <footer className="page-viewer__nav">
              <button type="button" className="icon-button" aria-label="上一页" disabled={index === 0} onClick={() => step(-1)}><ArrowLeft size={17} /></button>
              <span>{index + 1} / {pages.length}</span>
              <button type="button" className="icon-button" aria-label="下一页" disabled={index === pages.length - 1} onClick={() => step(1)}><ArrowRight size={17} /></button>
            </footer>
          )}
        </section>
      </div>
      <ConfirmDialog open={confirm.open} request={confirm.request} onSettle={confirm.settle} />
    </>,
    document.body
  );
}
