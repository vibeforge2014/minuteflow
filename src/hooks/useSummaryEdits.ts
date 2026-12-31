/**
 * 「改一下」的状态：发出要求、拿回逐条修改、一条条或一次全部接受。
 * 待接受的修改只在内存里；同一轮接受多少条都只留一个旧版本，撤销时整轮退回。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Meeting, MeetingSummary, SummaryEdit, SummaryEditField, SummaryEditResult } from "../types";
import { applySummaryEdits, isSafeEdit } from "../../shared/summary-edits.mjs";
import { api } from "../lib/api";
import { useMeetingStore } from "../store/meetingStore";

interface Options {
  meeting: Meeting;
  onPatch(id: string, updater: (current: Meeting) => Meeting): void;
  onNotify(message: string, action?: { label: string; run(): void }): void;
  onUndo(summary: MeetingSummary): void;
}

export interface SummaryEdits {
  busy: boolean;
  error: string;
  result: SummaryEditResult | null;
  /** 还没处理、并且条目仍然对得上的修改。 */
  pending: SummaryEdit[];
  request(instruction: string): Promise<boolean>;
  cancel(): void;
  accept(edits: SummaryEdit[]): void;
  dismiss(edits: SummaryEdit[]): void;
  /** 这一条正文上有没有待接受的修改。 */
  editFor(field: SummaryEditField, text: string | undefined, section?: string): SummaryEdit | undefined;
  additions(field: SummaryEditField, section?: string): SummaryEdit[];
}

export function useSummaryEdits({ meeting, onPatch, onNotify, onUndo }: Options): SummaryEdits {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SummaryEditResult | null>(null);
  const requestRef = useRef(0);
  /** 本轮第一次接受之前的纪要，和已经接受的条数。 */
  const roundRef = useRef<{ before: MeetingSummary; count: number } | null>(null);
  const latest = useRef(meeting);
  latest.current = meeting;

  useEffect(() => () => {
    // 换会议时丢掉这一轮，还在路上的结果回来也不再使用。
    requestRef.current += 1;
    setBusy(false);
    setError("");
    setResult(null);
    roundRef.current = null;
  }, [meeting.id]);

  const pending = useMemo(
    () => (result?.edits ?? []).filter((edit) => !applySummaryEdits(meeting.summary, [edit]).missed.length),
    [result, meeting.summary]
  );

  const request = async (instruction: string) => {
    const ticket = ++requestRef.current;
    setBusy(true);
    setError("");
    setResult(null);
    roundRef.current = null;
    try {
      const next = await api.summary.edit({ meetingId: meeting.id, instruction, summary: latest.current.summary });
      if (ticket !== requestRef.current) return false;
      setResult(next);
      return true;
    } catch (reason) {
      if (ticket === requestRef.current && !(reason instanceof Error && /abort/i.test(`${reason.name} ${reason.message}`))) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
      return false;
    } finally {
      if (ticket === requestRef.current) setBusy(false);
    }
  };

  const cancel = () => {
    requestRef.current += 1;
    setBusy(false);
    void api.summary.cancel(meeting.id);
  };

  const finish = (left: SummaryEdit[]) => {
    const round = roundRef.current;
    if (left.length) return;
    setResult(null);
    roundRef.current = null;
    if (round?.count) onNotify(`已修改 ${round.count} 处。`, { label: "撤销", run: () => onUndo(round.before) });
  };

  const remove = (edits: SummaryEdit[]) => {
    const ids = new Set(edits.map((edit) => edit.id));
    setResult((current) => current && { ...current, edits: current.edits.filter((edit) => !ids.has(edit.id)) });
    finish(pending.filter((edit) => !ids.has(edit.id)));
  };

  const accept = (edits: SummaryEdit[]) => {
    const id = meeting.id;
    const first = !roundRef.current;
    const round = roundRef.current ??= { before: latest.current.summary, count: 0 };
    // 先落盘手头的编辑，被换下来的这份才会完整地留成一个版本。
    if (first) void useMeetingStore.getState().flushMeeting(id);
    onPatch(id, (current) => {
      const { summary, applied } = applySummaryEdits(current.summary, edits);
      round.count += applied.length;
      return {
        ...current,
        summary: {
          ...summary,
          ...(summary.visualSummary ? { visualSummary: { ...summary.visualSummary, stale: true } } : {}),
          ...(first ? { changedBy: "edit" as const, updatedAt: new Date().toISOString() } : {})
        }
      };
    });
    remove(edits);
  };

  const editFor = useCallback((field: SummaryEditField, text: string | undefined, section?: string) => {
    const value = text?.trim();
    return value ? pending.find((edit) => edit.field === field && (section === undefined || edit.section === section.trim())
      && edit.before.some((item) => item.text === value)) : undefined;
  }, [pending]);
  const additions = useCallback((field: SummaryEditField, section?: string) => pending.filter((edit) =>
    edit.action === "add" && edit.field === field && (section === undefined || edit.section === section.trim())), [pending]);

  return { busy, error, result, pending, request, cancel, accept, dismiss: remove, editFor, additions };
}

export { isSafeEdit };
