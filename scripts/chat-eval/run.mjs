#!/usr/bin/env node
/**
 * 问答评测：用应用自己的问答请求跑一组带标准答案的提问（说明见 eval/chat/README.md）。
 *
 *   MF_EVAL_LLM_BASE_URL=... MF_EVAL_LLM_API_KEY=... MF_EVAL_LLM_MODEL=... npm run eval:chat
 *   npm run eval:chat -- --set library                 # 跨会议问答
 *   npm run eval:chat -- --context-tokens 8000         # 按小窗口选段，检验装不下整场时还答不答得对
 *   npm run eval:chat -- --save-baseline eval/chat/baseline.json
 *   npm run eval:chat -- --baseline eval/chat/baseline.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { aggregateAnswers, scoreAnswer } from "../../electron/services/chat-eval.mjs";
import { askLibrary, createMemoryLibrary } from "../../electron/services/library-chat.mjs";
import { chatWithMeetingContext } from "../../electron/services/providers.mjs";
import { evalProfile, log, percent } from "../eval-shared.mjs";
import { loadLibrarySet, loadSingleSet } from "./sets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { values: args } = parseArgs({
  options: {
    set: { type: "string", default: "all" },
    questions: { type: "string" },
    concurrency: { type: "string", default: "4" },
    "context-tokens": { type: "string" },
    baseline: { type: "string" },
    "save-baseline": { type: "string" }
  }
});

async function main() {
  const { profile, apiKey } = evalProfile("问答评测", args["context-tokens"]);
  const wanted = args.questions ? new Set(args.questions.split(",").map((item) => item.trim())) : null;
  const tasks = [];
  if (["single", "all"].includes(args.set)) {
    for (const { meeting, sources, questions } of await loadSingleSet(root)) {
      for (const question of questions) tasks.push({ set: "single", question, ask: async () => {
        const { content, reading } = await chatWithMeetingContext(profile, apiKey, { question: question.question, context: meeting });
        return { content, sources, note: reading.partial ? `读 ${reading.included}/${reading.total} 段` : "" };
      } });
    }
  }
  if (["library", "all"].includes(args.set)) {
    const { meetings, topics, questions } = await loadLibrarySet(root);
    const store = createMemoryLibrary(meetings, topics);
    for (const question of questions) tasks.push({ set: "library", question, ask: async () => {
      const scope = question.scope === "all" ? { kind: "all" } : { kind: "topic", topicId: question.scope };
      const answer = await askLibrary(profile, apiKey, { question: question.question, scope, store });
      return { ...answer, note: `${answer.mode === "tools" ? "工具" : "检索"} · 读 ${answer.meetings.length} 场` };
    } });
  }
  const queue = tasks.filter((task) => !wanted || wanted.has(task.question.id));
  if (!queue.length) throw new Error(`评测集 ${args.set} 里没有可用的提问。`);

  log(`▶ ${profile.model} · ${queue.length} 问`);
  const rows = [];
  const pending = [...queue];
  await Promise.all(Array.from({ length: Math.max(1, Number(args.concurrency) || 1) }, async () => {
    for (let task = pending.shift(); task; task = pending.shift()) {
      const { set, question, ask } = task;
      const startedAt = performance.now();
      try {
        const answer = await ask();
        const score = scoreAnswer(answer, question);
        const seconds = (performance.now() - startedAt) / 1000;
        rows.push({ set, id: question.id, type: question.type, score, seconds, answer: answer.content, note: answer.note });
        const mark = (value) => (value == null ? "—" : value ? "✓" : "✗");
        log(`  ${question.id.padEnd(16)} 答案 ${mark(score.correct)}  会议 ${mark(score.citedMeeting)}  段落 ${mark(score.citedSegment)}  ${seconds.toFixed(0)}s  ${answer.note}`);
      } catch (error) {
        rows.push({ set, id: question.id, type: question.type, error: String(error?.message ?? error) });
        log(`  ${question.id.padEnd(16)} 失败：${error?.message ?? error}`);
      }
    }
  }));

  const scored = rows.filter((row) => row.score);
  if (!scored.length) throw new Error("所有提问都失败了。");
  const total = {};
  for (const set of new Set(scored.map((row) => row.set))) {
    const result = total[set] = aggregateAnswers(scored.filter((row) => row.set === set).map((row) => row.score));
    log(`\n${set === "single" ? "单场问答" : "跨会议问答"}（${result.questions} 问）`);
    log(`  答案正确          ${percent(result.correct)}`);
    if (result.citedMeeting != null) log(`  引用到对的会议    ${percent(result.citedMeeting)}`);
    log(`  引用到对的段落    ${percent(result.citedSegment)}`);
    log(`  误报「没有提到」  ${result.falseNotFound}`);
    log(`  不存在的编号      ${result.invalidCitations}`);
  }
  const failed = rows.length - scored.length;
  if (failed) log(`\n${failed} 问请求失败，未计分。`);

  const createdAt = new Date().toISOString();
  const report = { createdAt, model: profile.model, contextTokens: profile.options.contextTokens ?? null, total, failed, rows };
  const reportPath = path.join(root, "eval/chat/reports", `${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  log(`\n报告：${path.relative(root, reportPath)}`);
  if (args["save-baseline"]) {
    await writeFile(path.resolve(args["save-baseline"]), `${JSON.stringify({ createdAt, model: profile.model, contextTokens: report.contextTokens, total }, null, 2)}\n`);
    log(`基线已保存：${args["save-baseline"]}`);
  }
  if (args.baseline) {
    const before = JSON.parse(await readFile(path.resolve(args.baseline), "utf8")).total;
    const worse = Object.entries(total).flatMap(([set, result]) => [
      ...["correct", "citedMeeting", "citedSegment"].filter((key) => before[set]?.[key] != null && result[key] < before[set][key] - 0.05)
        .map((key) => `${set}.${key} ${percent(before[set][key])} → ${percent(result[key])}`),
      ...["falseNotFound", "invalidCitations"].filter((key) => result[key] > (before[set]?.[key] ?? 0))
        .map((key) => `${set}.${key} ${before[set]?.[key] ?? 0} → ${result[key]}`)
    ]);
    log(worse.length ? `\n相比基线变差：\n  ${worse.join("\n  ")}` : "\n相比基线没有变差。");
    if (worse.length) process.exitCode = 1;
  }
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
});
