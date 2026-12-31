/**
 * 收录画面的开关：默认关，每次由用户选一个窗口开始；录音结束、窗口关闭或会议切换录音时自动停。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CaptureWindow } from "../types";
import { api } from "../lib/api";
import { ScreenCapture } from "../services/screen-capture";
import { usePagesStore } from "../store/pagesStore";

export interface ScreenCaptureState {
  window: CaptureWindow | null;
  busy: boolean;
  start(target: CaptureWindow): Promise<void>;
  /** 只截一张；没在收录时截完就松开窗口。 */
  shot(target: CaptureWindow, from?: Element | null): Promise<void>;
  stop(): void;
}

export function useScreenCapture({ meetingId, recording, position, button, notify }: {
  /** 正在录音的会议；没有录音时为 null。 */
  meetingId: string | null;
  recording: boolean;
  position(): number;
  /** 录音条上的按钮：新的一页从这里飞进转写。 */
  button: React.RefObject<Element | null>;
  notify(message: string): void;
}): ScreenCaptureState {
  const [active, setActive] = useState<CaptureWindow | null>(null);
  const [busy, setBusy] = useState(false);
  const capture = useRef<ScreenCapture | null>(null);
  const live = useRef({ meetingId, recording, position, notify });
  live.current = { meetingId, recording, position, notify };

  const stop = useCallback(() => {
    if (!capture.current) return;
    capture.current.stop();
    capture.current = null;
    setActive(null);
    if (meetingId) void api.pages.capture(meetingId, false).catch(() => {});
  }, [meetingId]);

  useEffect(() => stop, [stop]);

  const fail = (error: unknown) => live.current.notify(error instanceof Error ? error.message : "画面收录失败。");

  const start = useCallback(async (target: CaptureWindow) => {
    if (!meetingId || busy) return;
    stop();
    setBusy(true);
    let failures = 0;
    const next = new ScreenCapture({
      position: () => (live.current.recording ? live.current.position() : null),
      async onFrame(takeFrame) {
        try {
          const { outcome } = await usePagesStore.getState().add({ meetingId, source: "screen", ...await takeFrame() }, button.current);
          failures = 0;
          if (outcome === "limit") {
            stop();
            live.current.notify("这场会议收录的画面已到 200 页，已停止收录。");
          }
        } catch (error) {
          // 偶尔一次失败不打扰，下一次停住或 10 秒后会再试；连续失败才停下来说明原因。
          failures += 1;
          if (failures < 3) return;
          stop();
          fail(error);
        }
      },
      onEnded() {
        stop();
        live.current.notify(`「${target.name}」已关闭，画面收录已停止。`);
      }
    });
    try {
      await api.pages.capture(meetingId, true);
      await next.start(target.id, true);
      // 取流期间录音可能已经结束。
      if (live.current.meetingId !== meetingId) {
        next.stop();
        void api.pages.capture(meetingId, false).catch(() => {});
        return;
      }
      capture.current = next;
      setActive(target);
    } catch (error) {
      next.stop();
      void api.pages.capture(meetingId, false).catch(() => {});
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [busy, button, meetingId, stop]);

  const shot = useCallback(async (target: CaptureWindow, from?: Element | null) => {
    if (!meetingId || busy) return;
    setBusy(true);
    const running = capture.current && active?.id === target.id ? capture.current : null;
    const camera = running ?? new ScreenCapture({ position: () => null, async onFrame() {}, onEnded() {} });
    try {
      if (!running) await camera.start(target.id, false);
      const at = live.current.position();
      const { outcome } = await usePagesStore.getState().add({ meetingId, source: "shot", image: await camera.snapshot(), startMs: at, seenMs: at }, from ?? button.current);
      if (outcome === "same" || outcome === "back") live.current.notify("这一页已经收录过。");
    } catch (error) {
      fail(error);
    } finally {
      if (!running) camera.stop();
      setBusy(false);
    }
  }, [active, busy, button, meetingId]);

  return { window: active, busy, start, shot, stop };
}
