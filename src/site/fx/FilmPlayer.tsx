/**
 * 宣传片：Hero 里的「观看宣传片」按钮，点开后播放器从按钮的位置展开到屏幕中央，关闭时缩回按钮。
 *
 * 视频只在打开时才加载（约 17 MB）。展开与收回用同一组弹簧曲线，减弱动态效果时只做淡入淡出。
 * 现用影片「声音成文」的源码在 promo/voice/（node promo/voice/render.mjs 导出），这里放的是压到网页用的版本；封面取影片第一帧，开播时无缝接上。
 * promo/index.html 是上一版影片，留作参考。
 */
import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { Play, X } from "@phosphor-icons/react";
import filmSrc from "../../assets/film/minuteflow-film.mp4";
import filmPoster from "../../assets/film/minuteflow-film-poster.webp";
import { prefersReducedMotion } from "../fx";

const FALLBACK_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";

function springEasing() {
  const value = getComputedStyle(document.documentElement).getPropertyValue("--spring-smooth").trim();
  return value && CSS.supports("transition-timing-function", value) ? value : FALLBACK_EASING;
}

/** 让 frame 看起来正好叠在 origin 上的 transform（FLIP 的起点 / 收回的终点）。 */
function transformToOrigin(frame: HTMLElement, origin: HTMLElement | null) {
  const from = origin?.getBoundingClientRect();
  const to = frame.getBoundingClientRect();
  if (!from || from.width === 0 || to.width === 0) return "translate(0, 24px) scale(0.92)";
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  return `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`;
}

export function FilmTrigger() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="film-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span className="film-trigger__icon" aria-hidden="true"><Play size={11} weight="fill" /></span>
        观看宣传片
      </button>
      {open && createPortal(
        <FilmDialog origin={triggerRef} onClosed={() => setOpen(false)} />,
        document.body
      )}
    </>
  );
}

function FilmDialog({ origin, onClosed }: { origin: RefObject<HTMLButtonElement | null>; onClosed: () => void }) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const closingRef = useRef(false);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const previousOverflow = root.style.overflow;
    root.style.overflow = "hidden";

    const frame = frameRef.current!;
    // 开发模式下效果会跑两遍：先撤掉上一遍的动画，否则这一遍量到的是已经缩在按钮上的位置。
    for (const element of [frame, backdropRef.current, videoRef.current]) {
      element?.getAnimations().forEach((animation) => animation.cancel());
    }
    const reduced = prefersReducedMotion();
    const easing = springEasing();
    backdropRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
    if (reduced) {
      frame.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    } else {
      frame.animate(
        [{ transform: transformToOrigin(frame, origin.current), borderRadius: "999px" }, { transform: "none", borderRadius: "18px" }],
        { duration: 620, easing }
      );
      videoRef.current?.animate([{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1 }], { duration: 620, easing: "ease-out" });
    }

    closeRef.current?.focus({ preventScroll: true });
    videoRef.current?.play().catch(() => {
      // 浏览器拦了有声自动播放时，停在封面，由用户点播放。
    });

    return () => {
      root.style.overflow = previousOverflow;
    };
  }, [origin]);

  const close = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const frame = frameRef.current!;
    videoRef.current?.pause();
    const reduced = prefersReducedMotion();
    backdropRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: reduced ? 160 : 320, easing: "ease-in", fill: "forwards" });
    const animation = reduced
      ? frame.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease-in", fill: "forwards" })
      : frame.animate(
          [{ transform: "none", borderRadius: "18px" }, { transform: transformToOrigin(frame, origin.current), borderRadius: "999px", opacity: 0.6 }],
          { duration: 460, easing: springEasing(), fill: "forwards" }
        );
    if (!reduced) videoRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "ease-in", fill: "forwards" });
    animation.onfinish = () => {
      onClosed();
      origin.current?.focus({ preventScroll: true });
    };
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    // 焦点只在关闭按钮与播放器之间循环。
    const focusables = [closeRef.current, videoRef.current].filter(Boolean) as HTMLElement[];
    const index = focusables.indexOf(document.activeElement as HTMLElement);
    event.preventDefault();
    const next = (index + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
    focusables[next].focus();
  };

  return (
    <div className="film-dialog" role="dialog" aria-modal="true" aria-label="MinuteFlow 宣传片" onKeyDown={handleKeyDown}>
      <div ref={backdropRef} className="film-dialog__backdrop" onClick={close} />
      <div ref={frameRef} className="film-dialog__frame">
        <video
          ref={videoRef}
          src={filmSrc}
          poster={filmPoster}
          controls
          playsInline
          preload="auto"
          tabIndex={0}
        />
      </div>
      <button ref={closeRef} type="button" className="film-dialog__close" aria-label="关闭" onClick={close}>
        <X size={18} weight="bold" />
      </button>
    </div>
  );
}
