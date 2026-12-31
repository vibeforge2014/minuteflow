/**
 * 来源预览：悬停或聚焦任意引用标签时，先显示是谁、说了什么，再决定要不要跳过去。
 *
 * 全应用只挂一层，用事件委托识别带 data-preview-* 的标签：
 *   data-preview-text / -who   问答引用，内容随标签带着（可能来自另一场会议）；
 *   data-preview-ms / -segment 纪要证据，按段落 id 或时间从当前会议的转写里查；
 *   data-preview-page          依据是一页画面，直接给缩略图。
 */
import { useEffect, useRef, useState } from "react";
import { findPlayingSegment } from "../lib/workspace";
import { useMeetingStore } from "../store/meetingStore";
import { usePagesStore } from "../store/pagesStore";
import { pageTitle } from "../../shared/meeting-pages.mjs";

const SELECTOR = "[data-preview-text], [data-preview-ms]";
const OPEN_DELAY_MS = 220;
const WIDTH = 300;

interface PreviewContent {
  who: string;
  text: string;
  image?: string;
}

interface Preview extends PreviewContent {
  left: number;
  top: number;
  above: boolean;
}

function describe(element: HTMLElement): PreviewContent | null {
  const { previewText, previewWho, previewMs, previewSegment, previewPage } = element.dataset;
  // 别场会议的画面可能还没载入，那时退回标签自带的文字。
  const page = previewPage && Object.values(usePagesStore.getState().byMeeting).flat().find((item) => item.id === previewPage);
  if (page) return { who: "", text: pageTitle(page), image: page.url };
  if (previewPage && previewText === undefined) return null;
  if (previewText !== undefined) return previewText ? { who: previewWho ?? "", text: previewText } : null;
  const { meetings, selectedId } = useMeetingStore.getState();
  const transcript = meetings.find((meeting) => meeting.id === selectedId)?.transcript ?? [];
  const segment = previewSegment
    ? transcript.find((item) => item.id === previewSegment)
    : findPlayingSegment(transcript, Number(previewMs));
  return segment?.text ? { who: segment.speakerName, text: segment.text } : null;
}

export function SourcePreview() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const timer = useRef(0);
  const target = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const hide = () => {
      window.clearTimeout(timer.current);
      target.current = null;
      setPreview(null);
    };
    const show = (event: Event) => {
      const element = event.target instanceof Element ? event.target.closest<HTMLElement>(SELECTOR) : null;
      if (element === target.current) return;
      hide();
      if (!element) return;
      target.current = element;
      timer.current = window.setTimeout(() => {
        const content = element.isConnected ? describe(element) : null;
        if (!content) return;
        const rect = element.getBoundingClientRect();
        const above = rect.top > 160;
        setPreview({
          ...content,
          above,
          left: Math.max(12, Math.min(window.innerWidth - WIDTH - 12, rect.left + rect.width / 2 - WIDTH / 2)),
          top: above ? rect.top - 8 : rect.bottom + 8
        });
      }, OPEN_DELAY_MS);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    document.addEventListener("pointerover", show);
    document.addEventListener("focusin", show);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("scroll", hide, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer.current);
      document.removeEventListener("pointerover", show);
      document.removeEventListener("focusin", show);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  if (!preview) return null;
  return (
    <div className={`source-preview ${preview.above ? "is-above" : ""}`} role="tooltip" style={{ left: preview.left, top: preview.top, width: WIDTH }}>
      {preview.image && <img src={preview.image} alt="" />}
      {preview.who && <strong>{preview.who}</strong>}
      <p>{preview.text}</p>
    </div>
  );
}
