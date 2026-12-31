/** 画面评测的打分与结论（纯函数）。 */
import { scoreAnswer } from "../../electron/services/chat-eval.mjs";
import { matchesGold } from "../../electron/services/summary-eval.mjs";
import { pageEvidenceFor } from "../../shared/meeting-pages.mjs";
import { decisionEvidenceFor, missingNumbers } from "../../shared/minutes-structure.mjs";

/** 编造数字为 0；引用的页面正确率下限；读图至少要比画面文字多答对这么多，才值得发图片。 */
export const TARGETS = { pageCitation: 0.95, readingGain: 0.2 };

const list = (value) => (Array.isArray(value) ? value : []);

/** 文字里哪些数字既没人说过，也不在画面上。引用编号、时间和列表序号不算。 */
export function inventedNumbers(text, truth) {
  const plain = String(text ?? "")
    .replace(/[[［【][^[\]［］【】\n]{1,120}[\]］】]/g, " ")
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, " ")
    .replace(/^\s*\d{1,2}[.、)）]\s*/gm, "");
  return missingNumbers(plain, truth);
}

export function scoreScreenAnswer(answer, question, truth) {
  return { ...scoreAnswer(answer, question), invented: inventedNumbers(answer?.content, `${truth}\n${question.question}`) };
}

/** 纪要里的每一条：文字和它引用的出处。 */
function summaryItems(summary) {
  return [
    ...["keyPoints", "openQuestions", "risks", "nextSteps", "topics"].flatMap((field) => list(summary?.[field]).map((text) => ({ text, ids: [pageEvidenceFor(summary, text)] }))),
    ...list(summary?.decisions).map((text) => ({ text, ids: [decisionEvidenceFor(summary, text)] })),
    ...list(summary?.actionItems).map((item) => ({ text: [item.title, item.owner, item.dueDate].filter(Boolean).join(" "), ids: list(item.evidenceSegmentIds) })),
    ...list(summary?.discussionSections).flatMap((section) => list(section.points).map((point) => ({ text: [point.heading, point.text].filter(Boolean).join(" "), ids: [point.evidenceSegmentId] })))
  ].filter((item) => typeof item.text === "string" && item.text.trim());
}

/** 只有画面上有的事实，纪要写进去多少、出处标得对不对；以及有没有编数字。 */
export function scoreScreenSummary(summary, questions, truth) {
  const items = summaryItems(summary);
  const facts = questions.filter((question) => question.inMinutes).map((question) => {
    const hits = items.filter((item) => matchesGold(item.text, question.inMinutes));
    return { id: question.id, found: hits.length > 0, cited: hits.some((item) => item.ids.some((id) => question.evidence.includes(id))) };
  });
  const cells = list(summary?.discussionSections).flatMap((section) => list(section.table?.rows).flat());
  return {
    facts: facts.length,
    found: facts.filter((fact) => fact.found).length,
    cited: facts.filter((fact) => fact.cited).length,
    invented: inventedNumbers([summary?.overview, ...items.map((item) => item.text), ...cells].filter(Boolean).join("\n"), truth)
  };
}

const share = (rows, pick) => (rows.length ? rows.filter(pick).length / rows.length : null);

/** 一种做法的汇总：rows 是这种做法下每一问的 { type, score }。 */
export function aggregateScreens(rows) {
  const onPage = rows.filter((row) => ["text", "visual"].includes(row.type));
  return {
    questions: rows.length,
    speech: share(rows.filter((row) => row.type === "speech"), (row) => row.score.correct),
    text: share(rows.filter((row) => row.type === "text"), (row) => row.score.correct),
    visual: share(rows.filter((row) => row.type === "visual"), (row) => row.score.correct),
    absent: share(rows.filter((row) => row.type === "absent"), (row) => row.score.correct),
    /** 答对的画面题里，出处标对页面的比例。 */
    pageCitation: share(onPage.filter((row) => row.score.correct), (row) => row.score.citedSegment),
    invented: rows.flatMap((row) => row.score.invented),
    invalidCitations: rows.reduce((sum, row) => sum + row.score.invalidCitations, 0)
  };
}

/**
 * 能不能发布：每条要求单独给出结论，缺数据时是 null。
 * @param {Record<"speech" | "text" | "image", ReturnType<typeof aggregateScreens> | undefined>} total
 */
export function judgeScreens(total, summaryInvented = []) {
  const modes = [total.text, total.image].filter(Boolean);
  const citations = modes.map((mode) => mode.pageCitation).filter((value) => value !== null);
  return {
    noInventedNumbers: modes.length ? !summaryInvented.length && modes.every((mode) => !mode.invented.length) : null,
    pageCitation: citations.length ? citations.every((value) => value >= TARGETS.pageCitation) : null,
    /** 看图题明显多答对，而且其他题没有变差。 */
    imageReading: total.text && total.image
      ? total.image.visual - total.text.visual >= TARGETS.readingGain - 1e-9 && ["speech", "text", "absent"].every((key) => total.image[key] >= total.text[key] - 0.05)
      : null
  };
}
