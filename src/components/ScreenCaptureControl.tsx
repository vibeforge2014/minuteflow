/**
 * 录音条上的「收录画面」：默认关。点开选一个窗口才开始，只收这个窗口，不收整个屏幕。
 * 窗口列表在应用内展示，不调用系统的选择框；没有录屏权限时给出入口，不弹系统授权。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Camera, Monitor, Presentation, Stop, Swap } from "@phosphor-icons/react";
import type { CaptureSources, CaptureWindow } from "../types";
import type { ScreenCaptureState } from "../hooks/useScreenCapture";
import { api } from "../lib/api";

interface Props {
  capture: ScreenCaptureState;
  /** 已收录的页数。 */
  count: number;
  onOpenSettings(): void;
}

export const ScreenCaptureControl = forwardRef<HTMLButtonElement, Props>(function ScreenCaptureControl({ capture, count, onOpenSettings }, ref) {
  const [view, setView] = useState<"closed" | "menu" | "picker">("closed");
  const [sources, setSources] = useState<CaptureSources | null>(null);
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => buttonRef.current!, []);
  const close = useCallback(() => setView("closed"), []);

  useEffect(() => {
    if (view === "closed") return;
    const onPointerDown = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      buttonRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [close, view]);

  const openPicker = () => {
    setView("picker");
    setSources(null);
    setError("");
    api.pages.sources().then(setSources, (reason) => setError(reason instanceof Error ? reason.message : "读不到窗口列表。"));
  };
  const choose = (target: CaptureWindow, once: boolean) => {
    close();
    if (once) void capture.shot(target);
    else void capture.start(target);
  };
  const active = capture.window;

  return (
    <div className="stt-picker screen-capture" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`system-audio-toggle ${active ? "is-active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={view !== "closed"}
        aria-label={active ? `正在收录「${active.name}」的画面` : "收录画面"}
        title={active ? `正在收录「${active.name}」` : "收录投屏或共享窗口里的内容，图片只存在本机"}
        disabled={capture.busy}
        onClick={() => { if (view !== "closed") close(); else if (active) setView("menu"); else openPicker(); }}
      >
        <Presentation size={16} weight={active ? "fill" : "regular"} />
        <span>{count ? "画面" : "收录画面"}</span>
        {count > 0 && <b>{count}</b>}
      </button>

      {view === "menu" && active && (
        <div className="stt-picker__menu screen-capture__menu" role="menu" aria-label="收录画面">
          <small className="stt-picker__hint">{active.name}</small>
          <button role="menuitem" className="stt-picker__option" onClick={() => choose(active, true)}><Camera size={15} />截一张</button>
          <button role="menuitem" className="stt-picker__option" onClick={openPicker}><Swap size={15} />换一个窗口</button>
          <button role="menuitem" className="stt-picker__option" onClick={() => { close(); capture.stop(); }}><Stop size={15} weight="fill" />停止收录</button>
        </div>
      )}

      {view === "picker" && (
        <div className="stt-picker__menu screen-capture__picker" role="dialog" aria-label="选择要收录的窗口">
          <header>
            <strong>选择窗口</strong>
            <small>{sources?.status === "ready" && !sources.textRecognition ? "这台设备暂不支持自动分页，只能手动截图" : "只收录选中的窗口，图片只存在本机"}</small>
          </header>
          {error ? <p className="screen-capture__note" role="alert">{error}</p>
            : !sources ? <p className="screen-capture__note" role="status">正在读取窗口…</p>
            : sources.status === "denied" ? (
              <p className="screen-capture__note">
                需要先在系统设置里允许录屏。
                <button type="button" className="text-button" onClick={() => { close(); onOpenSettings(); }}>去授权</button>
              </p>
            )
            : sources.status === "unsupported" ? <p className="screen-capture__note">这个系统不支持收录窗口。</p>
            : sources.windows.length === 0 ? <p className="screen-capture__note">没有可以收录的窗口。</p>
            : (
              <ul>
                {sources.windows.map((item) => (
                  <li key={item.id}>
                    <button type="button" className="screen-capture__window" title={item.name} onClick={() => choose(item, !sources.textRecognition)}>
                      <img src={item.thumbnail} alt="" />
                      <span>{item.icon ? <img src={item.icon} alt="" /> : <Monitor size={14} aria-hidden="true" />}{item.name}</span>
                    </button>
                    {sources.textRecognition && (
                      <button type="button" className="screen-capture__once" aria-label={`只截一张「${item.name}」`} title="只截一张" onClick={() => choose(item, true)}>
                        <Camera size={15} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
        </div>
      )}
    </div>
  );
});
