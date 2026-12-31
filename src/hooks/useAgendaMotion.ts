/**
 * 议程谈定时的动效：从那句原话拉一条线到这一条，线到了再打勾，看得出「凭哪句话算谈定」。
 * 原话不在视野里、手动勾选或减弱动态效果时不画线；首次显示时一律静止。
 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { AgendaEntry, AgendaStatus } from "../types";
import { traceTo } from "../lib/motion";

/** 一次更新里谈定了好几条时，线一条接一条地走。 */
const STAGGER_MS = 160;

/** 返回每条现在该显示的状态，以及要不要播放打勾。 */
export function useAgendaMotion(entries: AgendaEntry[], listRef: RefObject<HTMLElement | null>, active: boolean) {
  const previous = useRef<Map<string, AgendaStatus> | null>(null);
  const [tracing, setTracing] = useState<ReadonlyMap<string, AgendaStatus>>(new Map());
  const [landed, setLanded] = useState<ReadonlySet<string>>(new Set());

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = new Map(entries.map((entry) => [entry.text, entry.status]));
    if (!before || !active) return;
    const settled = entries.flatMap((entry, index) => {
      const was = before.get(entry.text);
      return entry.status === "settled" && was && was !== "settled" ? [{ entry, index, was }] : [];
    });
    if (!settled.length) return;
    setLanded((current) => new Set([...current, ...settled.map(({ entry }) => entry.text)]));
    settled.forEach(({ entry, index, was }, order) => {
      const mark = listRef.current?.children[index]?.querySelector(".agenda__mark");
      const source = entry.manual || !entry.evidenceSegmentId ? null
        : document.querySelector(`[data-segment-id="${CSS.escape(entry.evidenceSegmentId)}"] .transcript-bubble__content`);
      const line = mark && source ? traceTo(source, mark, order * STAGGER_MS) : null;
      if (!line) return;
      setTracing((current) => new Map(current).set(entry.text, was));
      void line.then(() => setTracing((current) => {
        const next = new Map(current);
        next.delete(entry.text);
        return next;
      }));
    });
  }, [active, entries, listRef]);

  return (entry: AgendaEntry) => ({
    status: tracing.get(entry.text) ?? entry.status,
    landed: entry.status === "settled" && landed.has(entry.text)
  });
}
