/**
 * 问答评测的打分器（纯函数）。答案、引用的会议、引用的段落分开计分：
 * 答对了但出处不对，和出处对了但答错，要改的地方不一样。
 */
import { citedSources, countInvalidCitations } from "../../shared/meeting-chat.mjs";
import { matchesGold } from "./summary-eval.mjs";

const NOT_FOUND = /(?:没有|没|未|并未|不曾)(?:在[^，。]{0,12})?(?:提到|提及|谈到|讨论|涉及|说明|说过|说|找到|查到|出现|相关|记录|给出|明确)|无法(?:确定|回答|得知|判断)|找不到|查不到|没有[^，。]{0,16}(?:信息|内容|记录)/;

/** 回答是否在说「会上没有提到」。 */
export const saysNotFound = (answer) => NOT_FOUND.test(String(answer ?? ""));

const ratio = (hit, total) => (total ? hit / total : null);

/**
 * @param {{ content: string, sources: object }} answer 回答与编号索引
 * @param {{ type: string, gold?: object, evidence?: string[], meetings?: string[] }} question
 *   evidence 是可接受的段落（跨会议时写成「会议 id/段落 id」）；meetings 是必须引用到的会议
 */
export function scoreAnswer(answer, question) {
  const text = String(answer?.content ?? "");
  // 编号里的数字不参与比对答案。
  const plain = text.replace(/[[［【][^[\]［］【】\n]{1,120}[\]］】]/g, " ");
  const absent = question.type === "absent";
  const correct = absent ? saysNotFound(plain) : matchesGold(plain, question.gold);
  const cited = citedSources(text, answer?.sources ?? {});
  const segments = new Set(cited.filter((source) => source.segmentId)
    .map((source) => (source.meetingId ? `${source.meetingId}/${source.segmentId}` : source.segmentId)));
  const meetings = new Set(cited.map((source) => source.meetingId).filter(Boolean));
  return {
    correct,
    citedSegment: question.evidence?.length ? question.evidence.some((id) => segments.has(id)) : null,
    citedMeeting: question.meetings?.length ? question.meetings.every((id) => meetings.has(id)) : null,
    falseNotFound: !absent && !correct && saysNotFound(plain),
    invalidCitations: countInvalidCitations(text, answer?.sources ?? {})
  };
}

export function aggregateAnswers(scores) {
  const share = (key) => {
    const checked = scores.filter((score) => score[key] != null);
    return ratio(checked.filter((score) => score[key]).length, checked.length);
  };
  return {
    questions: scores.length,
    correct: share("correct"),
    citedSegment: share("citedSegment"),
    citedMeeting: share("citedMeeting"),
    falseNotFound: scores.filter((score) => score.falseNotFound).length,
    invalidCitations: scores.reduce((total, score) => total + score.invalidCitations, 0)
  };
}
