/** 读取会上评测集，展开成应用里的会议对象；单元测试也用它检查标准答案有没有写错。 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { toTranscript } from "../eval-shared.mjs";

const readJson = async (root, file) => JSON.parse(await readFile(path.join(root, file), "utf8"));

/** 台词比真实会议精炼，按三倍时长摊开，「最近 2 分钟」才只落在其中几句上。 */
const STRETCH = 3;
const stretched = (lines) => toTranscript(lines).map((segment) => ({ ...segment, startMs: segment.startMs * STRETCH, endMs: segment.endMs * STRETCH }));

export const CHECKPOINTS = [0.25, 0.5, 0.75, 1];

export async function loadLiveSet(root) {
  const { cases } = await readJson(root, "eval/live/cases.json");
  const long = new Map((await readJson(root, "eval/summary/long.json")).cases.map((item) => [item.id, item]));
  return cases.map(({ from, ...item }) => {
    const { title, participants, lines } = from === "long" ? long.get(item.id) : item;
    return {
      ...item,
      title,
      participants,
      goals: item.agenda.map((entry) => entry.text),
      transcript: stretched(lines),
      checkpoints: CHECKPOINTS.map((share) => Math.round(lines.length * share))
    };
  });
}

/** 一小时的会：几场首尾相接、循环到够长，按正常语速。只用来看每次更新重发了多少，不看内容。 */
export function hourTranscript(meetings, minutes = 60) {
  const lines = meetings.flatMap((meeting) => meeting.transcript.map((segment) => [segment.speakerId, segment.text]));
  const transcript = [];
  for (let round = 0; (transcript.at(-1)?.endMs ?? 0) < minutes * 60_000; round += 1) {
    const offset = transcript.at(-1)?.endMs ?? 0;
    transcript.push(...toTranscript(lines).map((segment) => ({
      ...segment, id: `r${round}-${segment.id}`, startMs: segment.startMs + offset, endMs: segment.endMs + offset
    })));
  }
  return transcript.filter((segment) => segment.endMs <= minutes * 60_000);
}
