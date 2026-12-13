/**
 * 长耗时 AI 请求（整场校对、单段重识别、单章节重生成）的结果合并。
 *
 * 请求要跑几十秒，期间用户可能继续改笔记、纪要或其它段落。主进程返回的是请求结束时的
 * 整份会议快照，直接整体替换会把这段时间的编辑覆盖掉。这里只把「请求真正改动的部分」
 * 合并进当前最新的会议，其余字段保持当前值：
 *
 * - 段落：只接受请求期间用户没有改过的段落（以发起时的快照为准）；用户改过的保留用户版本。
 * - 章节：只替换目标下标的议题章节。
 */
import type { Meeting } from "../types";

/** 合并转写类结果：before 是发起请求时的会议快照，result 是主进程返回的会议。 */
export function mergeTranscriptResult(current: Meeting, before: Meeting, result: Meeting): Meeting {
  const beforeById = new Map(before.transcript.map((segment) => [segment.id, segment]));
  const resultById = new Map(result.transcript.map((segment) => [segment.id, segment]));
  let changed = false;
  const transcript = current.transcript.map((segment) => {
    const next = resultById.get(segment.id);
    const original = beforeById.get(segment.id);
    if (!next || next === segment) return segment;
    // 请求期间用户改过这段：保留用户版本，不让 AI 结果盖掉。
    if (original && original.text !== segment.text) return segment;
    if (next.text === segment.text && next.rawText === segment.rawText && next.corrected === segment.corrected) return segment;
    changed = true;
    return next;
  });
  if (!changed) return current;
  return { ...current, transcript, summary: { ...current.summary, stale: true } };
}

/** 合并单个议题章节的重生成结果，其它章节与纪要字段保持当前值。 */
export function mergeSectionResult(current: Meeting, result: Meeting, sectionIndex: number): Meeting {
  const nextSection = result.summary.discussionSections?.[sectionIndex];
  const sections = current.summary.discussionSections;
  if (!nextSection || !Array.isArray(sections) || sectionIndex < 0 || sectionIndex >= sections.length) return current;
  const discussionSections = sections.map((section, index) => index === sectionIndex ? nextSection : section);
  return {
    ...current,
    summary: { ...current.summary, discussionSections, updatedAt: result.summary.updatedAt ?? current.summary.updatedAt }
  };
}
