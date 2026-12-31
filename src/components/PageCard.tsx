/**
 * 转写里的一页画面：按出现的时刻夹在两段话之间。
 * 新的一页从录音条的按钮飞过来；同一页内容更新时在原处交叉淡化，不重新入场。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImageBroken } from "@phosphor-icons/react";
import type { MeetingPage } from "../types";
import { flyInto } from "../lib/motion";
import { usePagesStore } from "../store/pagesStore";
import { formatPageTime, pageTitle, suggestsImageReading } from "../../shared/meeting-pages.mjs";

/** 换图时旧图留到新图加载好，再淡出。 */
export function PageImage({ page, className = "" }: { page: MeetingPage; className?: string }) {
  const [shown, setShown] = useState(page.url);
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);
  const changing = shown !== page.url;
  useEffect(() => { setLoaded(false); setBroken(false); }, [page.url]);
  useEffect(() => {
    if (!loaded || !changing) return;
    const timer = window.setTimeout(() => setShown(page.url), 340);
    return () => window.clearTimeout(timer);
  }, [loaded, changing, page.url]);
  if (broken) return <span className={`page-image is-broken ${className}`}><ImageBroken size={22} aria-hidden="true" />图片已不在本机</span>;
  return (
    <span className={`page-image ${className}`} style={{ aspectRatio: `${page.width} / ${page.height}` }}>
      <img src={shown} alt={`${pageTitle(page)}（${formatPageTime(page.startMs)}）`} draggable={false} onError={() => { if (!changing) setBroken(true); }} />
      {changing && (
        <img
          className={`page-image__next ${loaded ? "is-loaded" : ""}`}
          src={page.url}
          alt=""
          draggable={false}
          onLoad={() => setLoaded(true)}
          onError={() => setBroken(true)}
        />
      )}
    </span>
  );
}

/** 回放时钉在转写上方的那一页：声音走到哪，页就翻到哪。 */
export function PlayingPage({ page, onOpen }: { page: MeetingPage; onOpen(page: MeetingPage, from: Element): void }) {
  const previous = useRef(page);
  const [turn, setTurn] = useState<"" | "forward" | "backward">("");
  if (previous.current.id !== page.id) {
    setTurn(page.startMs >= previous.current.startMs ? "forward" : "backward");
    previous.current = page;
  }
  return (
    <div className="playing-page">
      <button
        key={page.id}
        type="button"
        className={`playing-page__open ${turn ? `is-turning-${turn}` : ""}`}
        aria-label={`正在展示的画面：${pageTitle(page)}`}
        onClick={(event) => onOpen(page, event.currentTarget.querySelector(".page-image") ?? event.currentTarget)}
      >
        <PageImage page={page} />
        <strong>{pageTitle(page)}</strong>
      </button>
    </div>
  );
}

export function PageCard({ page, current, onOpen, onSeek }: {
  page: MeetingPage;
  /** 回放到这一页正在展示的时段。 */
  current?: boolean;
  onOpen(page: MeetingPage, from: Element): void;
  onSeek?(ms: number): void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const arrived = usePagesStore((state) => (state.arrived?.pageId === page.id ? state.arrived : null));
  const clearArrived = usePagesStore((state) => state.clearArrived);
  useLayoutEffect(() => {
    // 开发模式会把副作用跑两遍，以 store 里的当前值为准，只飞一次。
    if (!arrived || usePagesStore.getState().arrived !== arrived) return;
    clearArrived(page.id);
    const image = rootRef.current?.querySelector<HTMLElement>(".page-image");
    if (image && arrived.from) flyInto(image, arrived.from, page.url);
  }, [arrived, clearArrived, page.id, page.url]);

  return (
    <figure ref={rootRef} className={`page-card ${current ? "is-current" : ""}`} data-page-id={page.id}>
      <button type="button" className="page-card__open" aria-label={`查看画面：${pageTitle(page)}`} onClick={(event) => onOpen(page, event.currentTarget.querySelector(".page-image") ?? event.currentTarget)}>
        <PageImage page={page} />
      </button>
      <figcaption>
        <strong>{pageTitle(page)}</strong>
        {suggestsImageReading(page) && (
          <button type="button" className="text-button page-card__read" onClick={() => usePagesStore.getState().openReading(page.meetingId, [page.id])}>让模型看图</button>
        )}
        <button type="button" className="transcript-time" aria-label={`定位到 ${formatPageTime(page.startMs)}`} onClick={() => onSeek?.(page.startMs)}>{formatPageTime(page.startMs)}</button>
      </figcaption>
    </figure>
  );
}
