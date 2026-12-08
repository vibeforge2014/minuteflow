import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { Meeting, TranscriptSegment } from "../types";
import {
  absorbTranscriptSegments,
  emptyRevealState,
  revealPending,
  revealTick,
  seedTranscriptReveal
} from "../lib/transcript-reveal";
import { TYPEWRITER_TICK_MS } from "../lib/typewriter";

function createTranscriptReveal(segments: TranscriptSegment[], enabled: boolean) {
  const state = seedTranscriptReveal(segments, emptyRevealState(), enabled);
  const listeners = new Map<string, () => void>();
  let wasEnabled = enabled;
  let timer: number | undefined;

  const tick = () => {
    timer = undefined;
    const update = revealTick(state);
    if (update) listeners.get(update.id)?.();
    if (revealPending(state)) timer = window.setTimeout(tick, TYPEWRITER_TICK_MS);
  };
  return {
    snapshot(id: string, text: string) {
      if (!wasEnabled) return null;
      const previous = state.textById.get(id) ?? "";
      const revealed = state.revealed.get(id);
      // 新 props 会先于父组件的 layout effect 到达，首帧也按当前源文本判断。
      if (text !== previous) return text.startsWith(previous) ? revealed ?? previous.length : null;
      return revealed ?? null;
    },
    subscribe(id: string, listener: () => void) {
      listeners.set(id, listener);
      return () => { listeners.delete(id); };
    },
    showFullText(id: string) {
      if (!state.revealed.delete(id)) return;
      state.queue = state.queue.filter((queuedId) => queuedId !== id);
      listeners.get(id)?.();
    },
    update(next: TranscriptSegment[], active: boolean) {
      const before = new Map(state.revealed);
      const wasIdle = !revealPending(state);
      if (active && !wasEnabled) seedTranscriptReveal(next, state, true);
      else absorbTranscriptSegments(next, state, active);
      wasEnabled = active;
      if (wasIdle && revealPending(state)) revealTick(state);
      if (timer === undefined && revealPending(state)) timer = window.setTimeout(tick, TYPEWRITER_TICK_MS);
      for (const [id, listener] of listeners) {
        if (before.get(id) !== state.revealed.get(id)) listener();
      }
    },
    stop() {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };
}

export type TranscriptReveal = ReturnType<typeof createTranscriptReveal>;

/** 只通知正在出字的行。搜索、筛选和历史列表仍从完整原文读取。 */
export function useStreamingTranscript(meeting: Meeting, active: boolean): TranscriptReveal {
  const reducedMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const enabled = active && !reducedMotion;
  const reveal = useMemo(() => createTranscriptReveal(meeting.transcript, enabled), [meeting.id]);
  useLayoutEffect(() => {
    reveal.update(meeting.transcript, enabled);
  }, [reveal, meeting.transcript, enabled]);
  useLayoutEffect(() => () => reveal.stop(), [reveal]);
  return reveal;
}

export function useTranscriptRevealLength(reveal: TranscriptReveal, { id, text, status }: TranscriptSegment) {
  const subscription = useMemo(() => ({
    subscribe: (listener: () => void) => reveal.subscribe(id, listener),
    snapshot: () => status === "final" ? reveal.snapshot(id, text) : null
  }), [reveal, id, text, status]);
  return useSyncExternalStore(subscription.subscribe, subscription.snapshot, subscription.snapshot);
}
