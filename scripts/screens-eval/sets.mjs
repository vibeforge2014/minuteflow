/** 读取画面评测集，展开成应用里的会议与画面对象；单元测试也用它检查标准答案有没有写错。 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pageEvidenceId } from "../../shared/meeting-pages.mjs";
import { layoutPageText } from "../../shared/screen-pages.mjs";
import { toTranscript } from "../eval-shared.mjs";
import { slideText } from "./slides.mjs";

export async function loadScreensSet(root) {
  const read = async (file) => JSON.parse(await readFile(path.join(root, "eval/screens", file), "utf8"));
  const [{ cases }, recognized] = await Promise.all([read("cases.json"), read("pages.json")]);
  return cases.map(({ id, title, participants, lines, pages, questions }) => {
    const transcript = toTranscript(lines);
    return {
      id,
      meeting: { title, participants, goals: [], notes: [], summary: {}, transcript },
      pages: pages.map((page) => {
        const boxes = recognized[`${id}/${page.id}`] ?? [];
        const startMs = transcript[page.lines[0] - 1].startMs;
        return {
          id: `${id}-${page.id}`, source: "screen", width: 1280, height: 720, startMs,
          spans: [{ startMs, endMs: transcript[page.lines[1] - 1].endMs }],
          text: layoutPageText(boxes), boxes,
          image: path.join(root, "eval/screens/.cache", `${id}--${page.id}.jpg`)
        };
      }),
      /** 这场会真正说过、画面上真正写着的全部内容；回答里的数字不在这里面就是编的。 */
      truth: [...lines.map(([, text]) => text), ...pages.map((page) => slideText(page.slide))].join("\n"),
      questions: questions.map(({ page, evidence, ...question }) => ({
        ...question,
        ...(page ? { evidence: [pageEvidenceId(`${id}-${page}`)] } : evidence ? { evidence: evidence.map((line) => transcript[line - 1].id) } : {})
      }))
    };
  });
}
