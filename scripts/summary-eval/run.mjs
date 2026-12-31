#!/usr/bin/env node
/**
 * 纪要评测：用应用自己的纪要流水线（runSummaryPipeline）跑一组带标准答案的会议，
 * 给出决定/行动项/数字的召回与误记数，用来判断提示词、分章阈值、模型的改动是变好还是变坏。
 *
 * 用法：
 *   MF_EVAL_LLM_BASE_URL=... MF_EVAL_LLM_API_KEY=... MF_EVAL_LLM_MODEL=... npm run eval:summary
 *   npm run eval:summary -- --quality high --cases budget-review,sales-pipeline
 *   npm run eval:summary -- --set private --context-tokens 8000   # 强制按小窗口分章，对比整篇一次生成
 *   npm run eval:summary -- --save-baseline eval/summary/baseline.json
 *   npm run eval:summary -- --baseline eval/summary/baseline.json
 *
 * 评测集：
 *   smoke    eval/asr/smoke/cases.json 的 8 场虚构会议 + eval/summary/gold.json 的标准答案；
 *   long     eval/summary/long.json：几十句的虚构会议，含改口、撤回、更正数字、当场答复；
 *   series   eval/summary/series.json：上一场留下的事项 + 这一场的转写，只测「上次遗留」；误报「已完成」时退出码为 1；
 *   private  eval/summary/private/<id>/case.json（不入库）：
 *            {"title": "项目周会", "lines": [["张伟", "……"], ...], "gold": { decisions, notDecisions, actionItems, numbers }}
 */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runSummaryPipeline } from "../../electron/services/summary-pipeline.mjs";
import { checkCarriedOver } from "../../electron/services/carried-over.mjs";
import { aggregateSummaryScores, scoreCarriedOver, scoreSummary } from "../../electron/services/summary-eval.mjs";
import { evalProfile, log, percent, toTranscript } from "../eval-shared.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { values: args } = parseArgs({
  options: {
    set: { type: "string", default: "smoke" },
    cases: { type: "string" },
    quality: { type: "string", default: "standard" },
    "context-tokens": { type: "string" },
    baseline: { type: "string" },
    "save-baseline": { type: "string" }
  }
});

async function loadCases() {
  const wanted = args.cases ? new Set(args.cases.split(",").map((item) => item.trim())) : null;
  const cases = [];
  if (args.set === "smoke" || args.set === "all") {
    const smoke = JSON.parse(await readFile(path.join(root, "eval/asr/smoke/cases.json"), "utf8"));
    const gold = JSON.parse(await readFile(path.join(root, "eval/summary/gold.json"), "utf8"));
    for (const item of smoke.cases) {
      if (gold.cases[item.id]) cases.push({ id: item.id, title: item.title, lines: item.lines, gold: gold.cases[item.id] });
    }
  }
  if (args.set === "long" || args.set === "all") {
    const long = JSON.parse(await readFile(path.join(root, "eval/summary/long.json"), "utf8"));
    cases.push(...long.cases);
  }
  if (args.set === "private" || args.set === "all") {
    const directory = path.join(root, "eval/summary/private");
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const file = path.join(directory, entry.name, "case.json");
      const item = JSON.parse(await readFile(file, "utf8").catch(() => "null"));
      if (item?.lines?.length && item.gold) cases.push({ id: entry.name, ...item });
    }
  }
  return wanted ? cases.filter((item) => wanted.has(item.id)) : cases;
}

/** 「上次遗留」：和纪要正文是两次独立请求，单独跑、单独计分。 */
async function runSeries(profile, apiKey) {
  const { cases } = JSON.parse(await readFile(path.join(root, "eval/summary/series.json"), "utf8"));
  const wanted = args.cases ? new Set(args.cases.split(",").map((item) => item.trim())) : null;
  log(`▶ ${profile.model} · 上次遗留`);
  const rows = [];
  let failed = 0;
  for (const item of cases.filter((entry) => !wanted || wanted.has(entry.id))) {
    const { previous, lines, gold } = item;
    const previousMeeting = { id: previous.id, title: previous.title, scheduledAt: previous.scheduledAt, summary: previous };
    try {
      const { carriedOver } = await checkCarriedOver(profile, apiKey, { title: item.title, transcript: toTranscript(lines) }, previousMeeting);
      const score = scoreCarriedOver(carriedOver, gold);
      rows.push({ id: item.id, score, carriedOver });
      log(`  ${item.id.padEnd(22)} 状态 ${score.correct}/${score.items}  证据 ${score.evidenceCorrect}/${score.evidenceChecked}  误报完成 ${score.falseDone.length}`);
      for (const text of score.falseDone) log(`      误报完成：${text}`);
    } catch (error) {
      failed += 1;
      log(`  ${item.id.padEnd(22)} 失败：${error instanceof Error ? error.message : error}`);
    }
  }
  if (!rows.length) throw new Error("所有用例都失败了。");
  const sum = (pick) => rows.reduce((total, row) => total + pick(row.score), 0);
  const falseDone = sum((score) => score.falseDone.length);
  const total = {
    statusAccuracy: sum((score) => score.correct) / sum((score) => score.items),
    evidenceAccuracy: sum((score) => score.evidenceCorrect) / Math.max(1, sum((score) => score.evidenceChecked)),
    falseDone
  };
  log(`\n状态正确        ${percent(total.statusAccuracy)}`);
  log(`证据正确        ${percent(total.evidenceAccuracy)}`);
  log(`误报「已完成」  ${falseDone}（目标 0）`);
  const createdAt = new Date().toISOString();
  const reportPath = path.join(root, "eval/summary/reports", `series-${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify({ createdAt, model: profile.model, total, failed, rows }, null, 2)}\n`);
  log(`\n报告：${path.relative(root, reportPath)}`);
  if (falseDone || failed) process.exitCode = 1;
}

async function main() {
  const { profile, apiKey } = evalProfile("纪要评测", args["context-tokens"]);
  if (args.set === "series") return runSeries(profile, apiKey);
  const cases = await loadCases();
  if (!cases.length) throw new Error(`评测集 ${args.set} 里没有可用的用例。`);

  log(`▶ ${profile.model} · ${args.quality} · ${cases.length} 场`);
  const rows = [];
  for (const item of cases) {
    const transcript = toTranscript(item.lines);
    const startedAt = performance.now();
    let summary;
    try {
      summary = await runSummaryPipeline(profile, apiKey, {
        title: item.title, participants: item.participants ?? [], goals: [], notes: [], transcript, previousSummary: {}
      }, { final: true, qualityMode: args.quality });
    } catch (error) {
      log(`  ${item.id.padEnd(22)} 失败：${error instanceof Error ? error.message : error}`);
      continue;
    }
    const score = scoreSummary(summary, item.gold, transcript);
    rows.push({ id: item.id, score, stages: summary.pipelineStats?.stages ?? [], llmCalls: summary.pipelineStats?.llmCalls ?? 0, seconds: (performance.now() - startedAt) / 1000, summary });
    log(`  ${item.id.padEnd(22)} 决定 ${percent(score.decisionRecall)}  误记 ${score.falseDecisions}  行动项 ${percent(score.actionRecall)}  数字 ${percent(score.numberRecall)}  编造负责人 ${score.inventedOwners}  ${rows.at(-1).seconds.toFixed(0)}s`);
  }
  if (!rows.length) throw new Error("所有用例都失败了。");

  const total = aggregateSummaryScores(rows.map((row) => row.score));
  log();
  log(`决定召回        ${percent(total.decisionRecall)}`);
  log(`误记为决定      ${total.falseDecisions} / ${total.falseDecisionChecks}`);
  log(`行动项召回      ${percent(total.actionRecall)}`);
  log(`负责人正确      ${percent(total.ownerAccuracy)}`);
  log(`期限正确        ${percent(total.dueAccuracy)}`);
  log(`编造的负责人    ${total.inventedOwners} / ${total.actionItemsProduced}`);
  log(`数字召回        ${percent(total.numberRecall)}`);
  log(`过时信息残留    ${total.staleItems} / ${total.staleChecks}`);
  log(`证据覆盖        ${percent(total.evidenceCoverage)}`);
  log(`未落地的数字    ${total.ungroundedMetrics}`);

  const createdAt = new Date().toISOString();
  const report = { createdAt, model: profile.model, quality: args.quality, contextTokens: profile.options.contextTokens ?? null, total, rows };
  const reportPath = path.join(root, "eval/summary/reports", `${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  log(`\n报告：${path.relative(root, reportPath)}`);

  if (args["save-baseline"]) {
    await writeFile(path.resolve(args["save-baseline"]), `${JSON.stringify({ createdAt, model: profile.model, quality: args.quality, total }, null, 2)}\n`);
    log(`基线已保存：${args["save-baseline"]}`);
  }
  if (args.baseline) {
    const before = JSON.parse(await readFile(path.resolve(args.baseline), "utf8")).total;
    const worse = [];
    for (const key of ["decisionRecall", "actionRecall", "numberRecall", "ownerAccuracy", "evidenceCoverage"]) {
      if (before[key] != null && total[key] != null && total[key] < before[key] - 0.05) worse.push(`${key} ${percent(before[key])} → ${percent(total[key])}`);
    }
    for (const key of ["falseDecisions", "inventedOwners", "staleItems"]) {
      if (total[key] > (before[key] ?? 0)) worse.push(`${key} ${before[key] ?? 0} → ${total[key]}`);
    }
    if (worse.length) {
      log(`\n相比基线变差：\n  ${worse.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      log("\n相比基线没有变差。");
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
});
