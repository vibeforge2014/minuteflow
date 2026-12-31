/**
 * 「还差几项」：散会前还没落定的事（纯函数，界面与评测共用）。
 *
 * 四类：没谈到的议程、没人认领或没有期限的行动项、没回答的问题。全部从现有纪要推出，不另问模型。
 */
import { agendaProgress } from "./agenda.mjs";
import { isHandled } from "./locked-items.mjs";
import { questionEvidenceFor } from "./minutes-structure.mjs";

const UNKNOWN = /^(?:(?:待|未|需要?)(?:确认|定|指定|明确|分配|补充)|未知|无|暂无|TBD|N\/?A|[-—?？])$/i;

/** 「待确认」「未指定」这类填充不算写清楚了。 */
export const isUnspecified = (value) => !value?.trim() || UNKNOWN.test(value.trim());

const missingFields = (item) => ["owner", "dueDate"].filter((field) => isUnspecified(item[field]));

/** 第一次滚动纪要到达之前无从判断，返回空。 */
export function openItems({ goals, summary }) {
  if (summary.generationMode !== "online" || !summary.sourceThroughMs) return [];
  return [
    ...agendaProgress(goals, summary.agenda).flatMap(({ text, status }, index) =>
      (status === "pending" && text.trim() ? [{ kind: "agenda", text, index, missing: [] }] : [])),
    ...summary.actionItems.flatMap((item, index) => {
      const missing = item.done || item.status === "done" ? [] : missingFields(item);
      return missing.length ? [{
        kind: "action", text: item.title, index, missing, evidence: item.evidenceSegmentIds,
        ...(missing.includes("owner") && item.ownerSpeakerId ? { claimedBy: item.ownerSpeakerId } : {})
      }] : [];
    }),
    ...summary.openQuestions.map((text, index) => ({ kind: "question", text, index, missing: [], evidence: questionEvidenceFor(summary, text) }))
  ].filter((item) => !isHandled(summary.dismissed, item.kind, item.text));
}
