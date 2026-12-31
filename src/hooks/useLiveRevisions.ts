import { useMemo } from "react";
import type { Meeting } from "../types";
import { advanceLiveItems, syncLiveItems, type LiveItem, type LiveSource } from "../lib/live-revisions";
import { decisionEvidenceFor, questionEvidenceFor } from "../../shared/minutes-structure.mjs";

export type LiveListKey = "keyPoints" | "actionItems" | "decisions" | "openQuestions" | "risks" | "nextSteps";
type LiveLists = Record<LiveListKey, readonly LiveItem[]>;

/** 会议 → 最近一版条目。放在模块级：切换标签或会议再回来，「已更正」还在，动效也不重播。 */
const history = new Map<string, { updatedAt?: string; lists: LiveLists }>();
const KEYS: LiveListKey[] = ["keyPoints", "actionItems", "decisions", "openQuestions", "risks", "nextSteps"];
const PLACEHOLDER = /^(?:我|远端|待识别|待确认|发言人\s*\w*)$/;

/** 实时总结各节的条目，带上稳定身份和这次更新中的变化。 */
export function useLiveRevisions(meeting: Meeting): LiveLists {
  const { summary, transcript, participants } = meeting;
  return useMemo(() => {
    const startMs = new Map(transcript.map((segment) => [segment.id, segment.startMs]));
    const plain = (items: string[]): LiveSource[] => items.map((text) => ({ text }));
    const sources: Record<LiveListKey, LiveSource[]> = {
      keyPoints: summary.keyPoints.map((text, index) => ({ text, ms: summary.keyPointTimes?.[index] })),
      actionItems: summary.actionItems.map((item) => ({
        text: item.title,
        ms: startMs.get(item.evidenceSegmentIds?.[0] ?? ""),
        detail: [item.owner, item.dueDate].filter((value) => value && value !== "待确认").join(" · ") || undefined
      })),
      decisions: summary.decisions.map((text) => ({ text, ms: startMs.get(decisionEvidenceFor(summary, text) ?? "") })),
      openQuestions: summary.openQuestions.map((text) => ({ text, ms: startMs.get(questionEvidenceFor(summary, text) ?? "") })),
      risks: plain(summary.risks),
      nextSteps: plain(summary.nextSteps)
    };
    const names = [...new Set([
      ...participants, ...transcript.map((segment) => segment.speakerName), ...summary.actionItems.map((item) => item.owner)
    ])].filter((name) => name && !PLACEHOLDER.test(name));
    const previous = history.get(meeting.id);
    // 只有模型给出新一版（updatedAt 变化）才比较改口；手动编辑只跟上文字。
    const revised = previous?.updatedAt !== summary.updatedAt;
    const lists = Object.fromEntries(KEYS.map((key) => {
      const before = previous?.lists[key];
      return [key, before && !revised ? syncLiveItems(before, sources[key]) : advanceLiveItems(before ?? null, sources[key], { names })];
    })) as LiveLists;
    history.set(meeting.id, { updatedAt: summary.updatedAt, lists });
    return lists;
    // 转写持续追加时不必重算：条目只随纪要变化。
  }, [meeting.id, summary]); // eslint-disable-line react-hooks/exhaustive-deps
}
