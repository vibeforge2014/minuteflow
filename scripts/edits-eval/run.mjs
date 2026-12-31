#!/usr/bin/env node
/**
 * 改纪要评测：20 条真实说法的修改要求，看没点名的条目动没动、要求做到了没有（说明见 eval/edits/README.md）。
 *
 *   MF_EVAL_LLM_BASE_URL=... MF_EVAL_LLM_API_KEY=... MF_EVAL_LLM_MODEL=... npm run eval:edits
 *   npm run eval:edits -- --edits bl-owner,sw-number
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { editSummaryWithLLM } from "../../electron/services/summary-edit.mjs";
import { evalProfile, inParallel, log, percent } from "../eval-shared.mjs";
import { aggregateEdits, scoreEdit, TARGETS } from "./score.mjs";
import { loadEditsSet } from "./sets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { values: args } = parseArgs({ options: { edits: { type: "string" }, concurrency: { type: "string", default: "4" }, "context-tokens": { type: "string" } } });

async function main() {
  const { profile, apiKey } = evalProfile("改纪要评测", args["context-tokens"]);
  const wanted = args.edits ? new Set(args.edits.split(",").map((item) => item.trim())) : null;
  const tasks = (await loadEditsSet(root)).flatMap(({ edits, ...meeting }) => edits.map((edit) => ({ meeting, edit }))).filter(({ edit }) => !wanted || wanted.has(edit.id));
  if (!tasks.length) throw new Error("没有可用的修改要求。");
  log(`▶ ${profile.model} · ${tasks.length} 条要求`);

  const rows = [];
  await inParallel(tasks, Number(args.concurrency) || 1, async ({ meeting: { summary, transcript, pages }, edit }) => {
    try {
      const result = await editSummaryWithLLM(profile, apiKey, { summary, transcript, pages, instruction: edit.instruction });
      const score = scoreEdit(summary, result, edit);
      rows.push({ id: edit.id, instruction: edit.instruction, score, result });
      const notes = [...score.problems, ...score.changed.map((ref) => `动了 ${ref}`), ...score.extra, ...(score.unverified.length ? [`未核对：${score.unverified.join("、")}`] : [])];
      log(`  ${edit.id.padEnd(16)} ${score.completed ? "做到" : "没做到"}  ${edit.instruction}${notes.length ? `\n      ${notes.join("；")}` : ""}`);
    } catch (error) {
      rows.push({ id: edit.id, instruction: edit.instruction, error: String(error?.message ?? error) });
      log(`  ${edit.id.padEnd(16)} 失败：${error?.message ?? error}`);
    }
  });

  const scored = rows.filter((row) => row.score);
  if (!scored.length) throw new Error("所有请求都失败了。");
  const total = aggregateEdits(scored.map((row) => row.score));
  const failed = rows.length - scored.length;
  log(`\n没点名的条目一字不动  ${percent(total.untouched)}（目标 100%，动了 ${total.changed} 条，多加了 ${total.extra} 条）`);
  log(`要求做到了            ${percent(total.completed)}（目标 ≥ ${TARGETS.completed * 100}%）`);
  if (failed) log(`${failed} 条请求失败，未计分。`);

  const createdAt = new Date().toISOString();
  const reportPath = path.join(root, "eval/edits/reports", `${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify({ createdAt, model: profile.model, total, failed, rows }, null, 2)}\n`);
  log(`\n报告：${path.relative(root, reportPath)}`);
  if (failed || total.untouched < TARGETS.untouched || total.extra || total.completed < TARGETS.completed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
});
