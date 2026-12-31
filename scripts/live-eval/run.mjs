#!/usr/bin/env node
/**
 * 会上评测：议程进展、「还差几项」和「刚才说到哪了」（说明见 eval/live/README.md）。
 *
 *   MF_EVAL_LLM_BASE_URL=... MF_EVAL_LLM_API_KEY=... MF_EVAL_LLM_MODEL=... npm run eval:live
 *   npm run eval:live -- --cases store-opening
 *   npm run eval:live -- --cache              # 播一小时的会，看重发的转写有多少命中缓存
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evalProfile, inParallel, log, percent } from "../eval-shared.mjs";
import { askRecent, measureCache, replayMeeting } from "./replay.mjs";
import { aggregateLive, lowestCacheShare, meetsTargets, scoreRecent, scoreSnapshot, TARGETS } from "./score.mjs";
import { CHECKPOINTS, hourTranscript, loadLiveSet } from "./sets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { values: args } = parseArgs({ options: {
  cases: { type: "string" }, concurrency: { type: "string", default: "4" }, "context-tokens": { type: "string" },
  cache: { type: "boolean", default: false }, "cache-every": { type: "string", default: "2" }
} });

async function save(name, report) {
  const createdAt = new Date().toISOString();
  const file = path.join(root, "eval/live/reports", `${name}-${createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ createdAt, ...report }, null, 2)}\n`);
  log(`\n报告：${path.relative(root, file)}`);
}

async function runCache(profile, apiKey, meetings) {
  const [{ title, participants, goals }] = meetings;
  const every = Math.max(1, Number(args["cache-every"]) || 2);
  log(`▶ ${profile.model} · 60 分钟，每 ${every} 分钟更新一次`);
  const updates = await measureCache(profile, apiKey, { title, participants, goals, transcript: hourTranscript(meetings) }, every, ({ minute, input, cached }) =>
    log(`  ${String(minute).padStart(2)} 分钟  ${input === undefined ? "服务端没有报告用量" : `输入 ${input}，命中 ${cached}（${percent(cached / input).trim()}）`}`));
  const lowest = lowestCacheShare(updates);
  const total = (key) => updates.reduce((sum, item) => sum + (item[key] ?? 0), 0);
  log(`\n第 20 分钟后最低命中  ${percent(lowest)}（目标 ≥ ${TARGETS.cached * 100}%）`);
  log(`一小时合计输入        ${total("input")}，其中命中缓存 ${total("cached")}`);
  await save("cache", { model: profile.model, every, lowest, updates });
  if (lowest === null || lowest < TARGETS.cached) process.exitCode = 1;
}

async function main() {
  const { profile, apiKey } = evalProfile("会上评测", args["context-tokens"]);
  const wanted = args.cases ? new Set(args.cases.split(",").map((item) => item.trim())) : null;
  const meetings = (await loadLiveSet(root)).filter((meeting) => !wanted || wanted.has(meeting.id));
  if (!meetings.length) throw new Error("没有可用的会议。");
  if (args.cache) return runCache(profile, apiKey, meetings);
  log(`▶ ${profile.model} · ${meetings.length} 场会，每场更新 ${CHECKPOINTS.length} 次`);

  const rows = [];
  const attempt = async (kind, meeting, work) => {
    try {
      rows.push(...await work());
    } catch (error) {
      rows.push({ kind, id: meeting.id, error: String(error?.message ?? error) });
      log(`  ${meeting.id} 失败：${error?.message ?? error}`);
    }
  };
  await inParallel(meetings.flatMap((meeting) => [{ meeting }, ...meeting.recent.map((question) => ({ meeting, question }))]), Number(args.concurrency) || 1, ({ meeting, question }) =>
    question
      ? attempt("recent", meeting, async () => {
          const answer = await askRecent(profile, apiKey, meeting, question);
          return [{ kind: "recent", id: meeting.id, after: question.after, score: scoreRecent(answer, question), answer: answer.content }];
        })
      : attempt("snapshot", meeting, async () => (await replayMeeting(profile, apiKey, meeting)).map((snapshot, index) =>
          ({ kind: "snapshot", id: meeting.id, after: snapshot.lines, score: scoreSnapshot(snapshot, meeting, index), agenda: snapshot.summary.agenda, items: snapshot.items }))));

  const scored = rows.filter((row) => row.score).sort((left, right) => left.id.localeCompare(right.id) || left.kind.localeCompare(right.kind) || left.after - right.after);
  for (const { kind, id, after, score } of scored) {
    const notes = kind === "recent"
      ? [["没说到", score.missed], ["把更早的说成刚才", score.outside], ["编造的数字", score.invented], ["引到范围外", score.outsideCitations ? [`${score.outsideCitations} 处`] : []]]
      : [["没谈到却标成谈过", score.falseDiscussed], ["谈了没认出来", score.missedTalk], ["没定却标成有结论", score.wrongSettled], ["漏掉", score.missedGaps], ["误报", score.falseAlarms], ["负责人写错", score.wrongOwners]];
    const problems = notes.filter(([, list]) => list.length).map(([label, list]) => `${label}：${list.join("；")}`);
    log(`  ${`${id} 第 ${after} 句`.padEnd(24)} ${kind === "recent" ? "刚才" : "更新"}  ${problems.length ? problems.join("\n      ") : "✓"}`);
  }
  const of = (kind) => scored.filter((row) => row.kind === kind).map((row) => row.score);
  if (!of("snapshot").length || !of("recent").length) throw new Error("请求失败太多，无法计分。");
  const total = aggregateLive(of("snapshot"), of("recent"));
  const failed = rows.length - scored.length;
  log(`\n没谈到却标成谈过      ${total.falseDiscussed} 条（目标 0）`);
  log(`负责人写错            ${total.wrongOwners} 条（目标 0）`);
  log(`议程进展正确          ${percent(total.agenda)}（没定却标成有结论 ${total.wrongSettled} 条）`);
  log(`没定的事找出来了      ${percent(total.gapRecall)}（目标 ≥ ${TARGETS.gapRecall * 100}%）`);
  log(`已说清的误报          ${percent(total.falseAlarm)}（目标 ≤ ${TARGETS.falseAlarm * 100}%）`);
  log(`刚才：该说的都说了    ${percent(total.recentCorrect)}`);
  log(`刚才：更早的当成刚才  ${total.outside} 处（目标 0）`);
  log(`刚才：编造的数字      ${total.invented} 个（目标 0）`);
  if (failed) log(`${failed} 组请求失败，未计分。`);
  await save("live", { model: profile.model, total, failed, rows });
  if (failed || !meetsTargets(total)) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
});
