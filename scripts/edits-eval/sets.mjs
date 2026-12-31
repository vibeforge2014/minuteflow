/** 读取改纪要的评测集：转写与画面取自已有的评测集。 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildPageLines } from "../../shared/meeting-pages.mjs";
import { toTranscript } from "../eval-shared.mjs";
import { loadScreensSet } from "../screens-eval/sets.mjs";

export async function loadEditsSet(root) {
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
  const [{ meetings }, screens] = await Promise.all([read("eval/edits/cases.json"), loadScreensSet(root)]);
  return Promise.all(meetings.map(async ({ id, transcript, summary, edits }) => ({
    id,
    summary,
    edits,
    transcript: toTranscript((await read(transcript)).cases.find((item) => item.id === id).lines),
    pages: buildPageLines(screens.find((item) => item.id === id)?.pages ?? [])
  })));
}
