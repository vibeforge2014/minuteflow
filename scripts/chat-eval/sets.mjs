/** 读取问答评测集，展开成应用里的会议对象；单元测试也用它检查标准答案有没有写错。 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildChatLines, buildChatSources } from "../../shared/meeting-chat.mjs";
import { toTranscript } from "../eval-shared.mjs";

const readJson = async (root, file) => JSON.parse(await readFile(path.join(root, file), "utf8"));

/** 单场问答：转写来自 eval/summary/long.json，join 多场时首尾相接成一场长会。 */
export async function loadSingleSet(root) {
  const { meetings } = await readJson(root, "eval/chat/single.json");
  const cases = new Map((await readJson(root, "eval/summary/long.json")).cases.map((item) => [item.id, item]));
  return meetings.map(({ id, title, join, questions }) => {
    const parts = join.map((part) => cases.get(part));
    const transcript = toTranscript(parts.flatMap((part) => part.lines));
    const offsets = new Map(join.map((part, index) => [part, parts.slice(0, index).reduce((sum, item) => sum + item.lines.length, 0)]));
    return {
      id,
      // 不给纪要：只考转写读得全不全、引用准不准。
      meeting: { title: title ?? parts[0].title, participants: [...new Set(parts.flatMap((part) => part.participants))], goals: [], notes: [], summary: {}, transcript },
      sources: buildChatSources(buildChatLines(transcript)),
      questions: questions.map((question) => ({
        ...question,
        evidence: question.evidence?.map(([part, line]) => transcript[offsets.get(part) + line - 1]?.id)
      }))
    };
  });
}

/** 跨会议问答：一个主题 5 场会，外加一场其他主题的会。 */
export async function loadLibrarySet(root) {
  const { meetings, topics, questions } = await readJson(root, "eval/chat/library.json");
  const expanded = meetings.map(({ lines, ...meeting }) => ({
    durationSeconds: 1800, goals: [], notes: [], notesMarkdown: "", tags: [], ...meeting, transcript: toTranscript(lines)
  }));
  const byId = new Map(expanded.map((meeting) => [meeting.id, meeting]));
  return {
    topics,
    meetings: expanded,
    questions: questions.map((question) => ({
      ...question,
      evidence: question.evidence?.map(([id, line]) => `${id}/${byId.get(id)?.transcript[line - 1]?.id}`)
    }))
  };
}
