#!/usr/bin/env node
/**
 * 画面评测：同一个模型比三种做法——只有转写、加画面文字、再加读图（说明见 eval/screens/README.md）。
 *
 *   MF_EVAL_LLM_BASE_URL=... MF_EVAL_LLM_API_KEY=... MF_EVAL_LLM_MODEL=... npm run eval:screens
 *   npm run eval:screens -- --modes speech,text        # 模型不能看图时
 *   npm run eval:screens -- --suggested-only           # 只读应用默认勾选的页
 *   npm run eval:screens -- --no-summary               # 只跑问答
 *   npm run eval:screens -- --save-baseline eval/screens/baseline.json
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readPageImage } from "../../electron/services/page-reading.mjs";
import { chatWithMeetingContext } from "../../electron/services/providers.mjs";
import { runSummaryPipeline } from "../../electron/services/summary-pipeline.mjs";
import { buildChatLines, buildChatSources } from "../../shared/meeting-chat.mjs";
import { buildPageLines, mergeEvidenceLines, suggestsImageReading } from "../../shared/meeting-pages.mjs";
import { evalProfile, inParallel, log, percent } from "../eval-shared.mjs";
import { aggregateScreens, judgeScreens, scoreScreenAnswer, scoreScreenSummary, TARGETS } from "./score.mjs";
import { loadScreensSet } from "./sets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODES = { speech: "只有转写", text: "加画面文字", image: "再加读图" };
const { values: args } = parseArgs({
  options: {
    modes: { type: "string", default: "speech,text,image" },
    cases: { type: "string" },
    concurrency: { type: "string", default: "4" },
    "suggested-only": { type: "boolean", default: false },
    "no-summary": { type: "boolean", default: false },
    "context-tokens": { type: "string" },
    "save-baseline": { type: "string" }
  }
});

/** 读图一场会只做一次，问答和纪要共用，与应用里相同。 */
async function readPages(profile, apiKey, { meeting, pages }) {
  const chosen = args["suggested-only"] ? pages.filter(suggestsImageReading) : pages;
  const missing = chosen.find((page) => !existsSync(page.image));
  if (missing) throw new Error("还没有生成评测图片，先运行 npm run eval:screens:make（仅 macOS）。");
  const readings = new Map();
  await inParallel(chosen, 3, async (page) => {
    readings.set(page.id, await readPageImage(profile, apiKey, { title: meeting.title, page, transcript: meeting.transcript, image: await readFile(page.image) }));
  });
  return pages.map((page) => (readings.has(page.id) ? { ...page, reading: readings.get(page.id) } : page));
}

async function main() {
  const { profile, apiKey } = evalProfile("画面评测", args["context-tokens"]);
  const modes = args.modes.split(",").map((mode) => mode.trim()).filter((mode) => Object.hasOwn(MODES, mode));
  const wanted = args.cases ? new Set(args.cases.split(",").map((item) => item.trim())) : null;
  const cases = (await loadScreensSet(root)).filter((item) => !wanted || wanted.has(item.id));
  if (!modes.length || !cases.length) throw new Error("没有可用的做法或会议。");
  log(`▶ ${profile.model} · ${cases.length} 场 · ${modes.map((mode) => MODES[mode]).join(" / ")}`);

  const tasks = [];
  const readings = {};
  for (const item of cases) {
    for (const mode of modes) {
      const pages = mode === "speech" ? [] : mode === "text" ? item.pages : await readPages(profile, apiKey, item);
      if (mode === "image") readings[item.id] = pages.map(({ id, reading }) => ({ id, reading }));
      const sources = buildChatSources(mergeEvidenceLines(buildChatLines(item.meeting.transcript), buildPageLines(pages)));
      for (const question of item.questions) tasks.push({ mode, id: question.id, type: question.type, run: async () => {
        const { content } = await chatWithMeetingContext(profile, apiKey, { question: question.question, context: { ...item.meeting, pages } });
        return { answer: content, score: scoreScreenAnswer({ content, sources }, question, item.truth) };
      } });
      if (!args["no-summary"]) tasks.push({ mode, id: item.id, type: "summary", run: async () => {
        const summary = await runSummaryPipeline(profile, apiKey, { ...item.meeting, pages, previousSummary: {} }, { final: true, qualityMode: "standard" });
        return { summary, score: scoreScreenSummary(summary, item.questions, item.truth) };
      } });
    }
  }

  const rows = [];
  await inParallel(tasks, Number(args.concurrency) || 1, async ({ run, ...task }) => {
    try {
      const result = await run();
      rows.push({ ...task, ...result });
      const { score } = result;
      const invented = score.invented.length ? `  编造 ${score.invented.join("、")}` : "";
      log(`  ${MODES[task.mode].padEnd(6)} ${task.id.padEnd(16)} ${task.type === "summary"
        ? `纪要写进 ${score.found}/${score.facts}，出处对 ${score.cited}`
        : `答案 ${score.correct ? "✓" : "✗"}  出处 ${score.citedSegment == null ? "—" : score.citedSegment ? "✓" : "✗"}`}${invented}`);
    } catch (error) {
      rows.push({ ...task, error: String(error?.message ?? error) });
      log(`  ${MODES[task.mode].padEnd(6)} ${task.id.padEnd(16)} 失败：${error?.message ?? error}`);
    }
  });

  const scored = rows.filter((row) => row.score);
  if (!scored.length) throw new Error("所有请求都失败了。");
  const total = Object.fromEntries(modes.map((mode) => [mode, aggregateScreens(scored.filter((row) => row.mode === mode && row.type !== "summary"))]));
  const summaries = Object.fromEntries(modes.map((mode) => {
    const group = scored.filter((row) => row.mode === mode && row.type === "summary").map((row) => row.score);
    const sum = (key) => group.reduce((value, score) => value + score[key], 0);
    return [mode, { facts: sum("facts"), found: sum("found"), cited: sum("cited"), invented: group.flatMap((score) => score.invented) }];
  }));

  log(`\n${"".padEnd(12)}${"说过的".padStart(8)}${"画面文字".padStart(7)}${"只能看图".padStart(7)}${"没提到".padStart(8)}${"页面引用".padStart(7)}   编造的数字`);
  for (const mode of modes) {
    const row = total[mode];
    log(`${MODES[mode].padEnd(10)}${["speech", "text", "visual", "absent", "pageCitation"].map((key) => percent(row[key]).padStart(10)).join("")}   ${row.invented.length}`);
  }
  if (!args["no-summary"]) for (const mode of modes) log(`纪要 · ${MODES[mode]}：画面上的事实写进 ${summaries[mode].found}/${summaries[mode].facts}，出处标对 ${summaries[mode].cited}，编造的数字 ${summaries[mode].invented.length}`);

  const failed = rows.length - scored.length;
  const verdict = judgeScreens(total, ["text", "image"].flatMap((mode) => summaries[mode]?.invented ?? []));
  const say = (value, yes, no) => (value === null ? "没有数据" : value ? yes : no);
  log(`\n编造的数字为 0            ${say(verdict.noInventedNumbers, "达到", "没有达到")}`);
  log(`页面引用 ≥ ${TARGETS.pageCitation * 100}%            ${say(verdict.pageCitation, "达到", "没有达到")}`);
  log(`读图明显好于画面文字      ${say(verdict.imageReading, "是，值得发图片", `否（看图题要多答对 ${TARGETS.readingGain * 100} 个百分点，其他题不变差），应只发文字`)}`);
  if (failed) log(`${failed} 个请求失败，未计分。`);

  const createdAt = new Date().toISOString();
  const report = { createdAt, model: profile.model, total, summaries, verdict, failed };
  const reportPath = path.join(root, "eval/screens/reports", `${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify({ ...report, readings, rows }, null, 2)}\n`);
  log(`\n报告：${path.relative(root, reportPath)}`);
  if (args["save-baseline"]) {
    await writeFile(path.resolve(args["save-baseline"]), `${JSON.stringify(report, null, 2)}\n`);
    log(`基线已保存：${args["save-baseline"]}`);
  }
  if (failed || verdict.noInventedNumbers === false || verdict.pageCitation === false) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
});
