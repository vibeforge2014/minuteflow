#!/usr/bin/env node
/**
 * 转写准确度评测：用应用的导入转写流水线（静音吸附切块、重叠去重、音频增强、
 * 热词提示、上一块上下文）跑评测集，按引擎 × 阶段 × 声学条件给出指标。
 *
 * 阶段（--stages，默认全部）：
 *   base      原始音频，不给热词
 *   enhanced  加上音频增强（70 Hz 高通 + 响度归一）
 *   full      再加上用例术语表（= 用户配置好术语表后的实际效果）：Whisper 系进提示词，
 *             所有引擎在结果出口做热词归位（hotword-snap.mjs）
 *   screens   在 enhanced 上加会上画面里的专名（eval/screens，只用于结果归位，不进提示词），默认不跑
 *   corrected 在 full 的结果上跑 AI 校对（需 MF_EVAL_LLM_* 环境变量）
 *
 * 用法：
 *   npm run eval:asr -- --engine paraformer
 *   npm run eval:asr -- --engine paraformer --engine whisper=/path/ggml-large-v3-turbo.bin --variants clean,noisy
 *   npm run eval:asr -- --engine paraformer --baseline eval/asr/baseline.json --fail-on-regression 0.5
 *   npm run eval:asr -- --engine paraformer --save-baseline eval/asr/baseline.json
 *   npm run eval:asr -- --engine paraformer --overlap-ms 0        # 试验不同的切块重叠
 *   npm run eval:asr -- --engine paraformer --chunking live       # 模拟现场录音的 8 秒硬切
 *
 * 评测集：
 *   smoke    合成冒烟集（npm run eval:asr:smoke 生成音频）
 *   private  eval/asr/private/<id>/case.json，真实会议录音 + 人工核对稿，不入库
 */
import { mkdir, readdir, readFile, rm, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  aggregateScores,
  missedTerms,
  scoreTranscript,
  topConfusions
} from "../../electron/services/asr-eval.mjs";
import { setAudioQualityPreferences } from "../../electron/services/audio-quality.mjs";
import { transcribeWavFile } from "../../electron/services/file-transcription.mjs";
import { extractMeetingVocabulary } from "../../electron/services/hotwords.mjs";
import { screenTerms } from "../../shared/meeting-pages.mjs";
import { ffmpegPath, runFfmpeg, SAMPLE_RATE, toPcmWav } from "./audio.mjs";
import { chunkPlanDefaults } from "../../electron/services/import-profiles.mjs";
import { correctTranscriptWithLLM } from "../../electron/services/transcript-correction.mjs";
import { transcriptionLanguageForEngine } from "../../electron/services/transcription-prompt.mjs";
import { createEngine } from "./engines.mjs";
import { learnFromMeetings } from "./simulate-corrections.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ALL_STAGES = ["base", "enhanced", "full", "corrected"];
/**
 * 词汇记忆评测（--set followup）默认比这三档，三档都带会议标题里的词（与应用一致）：
 * plain 术语表是空的；learned 术语表是空的，但有词汇记忆从第一场会学到的词；full 用户手填了完整术语表。
 */
const FOLLOWUP_STAGES = ["plain", "learned", "full"];
const LIVE_CHUNK_MS = 8_000;

const { values: args } = parseArgs({
  options: {
    engine: { type: "string", multiple: true },
    stages: { type: "string" },
    set: { type: "string", default: "all" },
    variants: { type: "string" },
    cases: { type: "string" },
    report: { type: "string" },
    baseline: { type: "string" },
    "save-baseline": { type: "string" },
    "fail-on-regression": { type: "string" },
    "overlap-ms": { type: "string" },
    chunking: { type: "string", default: "import" },
    "chunk-ms": { type: "string" },
    quiet: { type: "boolean", default: false }
  }
});

const log = (line = "") => process.stdout.write(`${line}\n`);
const pct = (value) => (value === null || value === undefined ? "  —  " : `${(value * 100).toFixed(1).padStart(5)}%`);

/** 每个主题一页画面：本机认出的文字里取专名，与应用里收录画面后的做法相同。 */
async function loadScreenTerms() {
  const pages = JSON.parse(await readFile(path.join(root, "eval/screens/pages.json"), "utf8"));
  return (topic) => screenTerms([{ boxes: pages[`asr/${topic}`] ?? [] }]);
}

/** set 为 smoke 时读第一场会议，为 followup 时读同主题的第二场（词汇记忆评测用）。 */
async function loadSmokeCases(variantFilter, set = "smoke") {
  const corpus = JSON.parse(await readFile(path.join(root, "eval/asr/smoke/cases.json"), "utf8"));
  const variants = variantFilter ?? corpus.variants;
  const termsOnScreen = await loadScreenTerms();
  const cases = [];
  for (const variant of variants) {
    for (const testCase of set === "followup" ? corpus.followups ?? [] : corpus.cases) {
      cases.push({
        set,
        id: testCase.id,
        topic: testCase.topic,
        variant,
        title: testCase.title,
        terms: testCase.terms ?? [],
        screenTerms: termsOnScreen(testCase.topic ?? testCase.id),
        language: "zh",
        reference: testCase.lines.map(([, text]) => text).join(""),
        audioPath: path.join(root, "eval/asr/.cache/smoke", variant, `${testCase.id}.wav`)
      });
    }
  }
  return cases;
}

async function loadPrivateCases() {
  const base = path.join(root, "eval/asr/private");
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const cases = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const directory = path.join(base, entry.name);
    const manifest = JSON.parse(await readFile(path.join(directory, "case.json"), "utf8"));
    const reference = manifest.reference ?? await readFile(path.join(directory, manifest.referenceFile ?? "reference.txt"), "utf8");
    cases.push({
      set: "private",
      id: entry.name,
      variant: manifest.variant ?? "real",
      title: manifest.title ?? entry.name,
      terms: manifest.terms ?? [],
      language: manifest.language ?? "zh",
      reference,
      audioPath: path.join(directory, manifest.audio ?? "audio.wav")
    });
  }
  return cases;
}

/** 按会后精修 / 导入的同一条流水线转写一条用例（electron/services/file-transcription.mjs）。 */
async function transcribeCase(engine, testCase, stage, workDir, learnedGlossary = []) {
  const wavPath = path.join(workDir, `${testCase.set}-${testCase.variant}-${testCase.id}.wav`);
  await toPcmWav(testCase.audioPath, wavPath);
  const wav = await readFile(wavPath);
  const durationMs = Math.round(((wav.length - 44) / 2 / SAMPLE_RATE) * 1000);
  const defaults = chunkPlanDefaults(engine.transport);
  // --overlap-ms / --chunk-ms / --chunking 只用于试验切块参数；默认与应用内完全一致。
  let plan = args["overlap-ms"] === undefined ? defaults : { ...defaults, overlapMs: Number(args["overlap-ms"]) };
  let boundaries;
  if (args.chunking === "live") {
    // 模拟现场录音：每条音轨固定 8 秒硬切，没有重叠，也不吸附停顿（src/services/recording.ts）。
    plan = { ...plan, overlapMs: 0 };
    boundaries = Array.from({ length: Math.max(1, Math.ceil(durationMs / LIVE_CHUNK_MS)) }, (_, index) => index * LIVE_CHUNK_MS);
  } else if (args["chunk-ms"]) {
    // 试验用：--chunk-ms 目标,最短,最长（毫秒），吸附窗口取目标的四分之一。
    const [targetMs, minMs, maxMs] = args["chunk-ms"].split(",").map(Number);
    plan = { ...plan, planning: { targetMs, minMs, maxMs, windowMs: Math.round(targetMs / 4) } };
  }
  // full：用户手填了完整术语表；learned：术语表是空的，只有词汇记忆从上一场会学到的词。
  const { hotwords: glossary, aliases } = stage.glossary || stage.learned || stage.context
    ? extractMeetingVocabulary({
        title: testCase.title,
        globalGlossary: stage.glossary ? testCase.terms : [],
        learnedGlossary: stage.learned ? learnedGlossary : []
      })
    : { hotwords: [], aliases: [] };
  setAudioQualityPreferences({ audioEnhancement: stage.enhance, silenceSkip: true });
  const startedAt = performance.now();
  const run = await transcribeWavFile({
    wav,
    wavPath,
    transport: engine.transport,
    route: engine.route,
    language: transcriptionLanguageForEngine(testCase.language),
    glossary,
    aliases,
    snapTerms: stage.screens ? testCase.screenTerms : [],
    plan,
    boundaries,
    runFfmpeg,
    ffmpegPath: ffmpegPath(),
    transcribe: async (chunk) => {
      const chunkPath = path.join(workDir, `chunk-${chunk.index}.wav`);
      if (engine.needsFile) await writeFile(chunkPath, chunk.audio);
      return engine.transcribe({ ...chunk, wavPath: chunkPath });
    }
  });
  return { ...run, elapsedMs: performance.now() - startedAt };
}

/**
 * 词汇记忆评测的前半段：先用同一个引擎转写每个主题的第一场会议（不带任何术语），
 * 模拟用户把认错的术语改对，得到每个主题学到的词。
 */
async function learnFromFirstMeetings(engine, followups, workDir) {
  const topics = new Set(followups.map((testCase) => testCase.topic));
  const firstMeetings = (await loadSmokeCases(null)).filter((testCase) => topics.has(testCase.id));
  log(`▶ ${engine.label} · 先转写第一场会议并模拟修改（${firstMeetings.length} 条）`);
  const byTopic = new Map();
  for (const testCase of firstMeetings) {
    const run = await transcribeCase(engine, testCase, { name: "enhanced", enhance: true, glossary: false }, workDir);
    const meetings = byTopic.get(testCase.id) ?? [];
    meetings.push({ reference: testCase.reference, hypothesis: run.transcript.map((segment) => segment.text).join(""), terms: testCase.terms });
    byTopic.set(testCase.id, meetings);
  }
  const learned = new Map();
  for (const [topic, meetings] of byTopic) {
    const { glossary, corrections } = learnFromMeetings(meetings);
    learned.set(topic, glossary);
    log(`  ${topic.padEnd(22)} 改了 ${String(corrections).padStart(2)} 处，学到：${glossary.join("；") || "（无）"}`);
  }
  return learned;
}

function llmCorrectionConfig() {
  const baseUrl = process.env.MF_EVAL_LLM_BASE_URL;
  if (!baseUrl) return null;
  return {
    profile: {
      baseUrl,
      model: process.env.MF_EVAL_LLM_MODEL ?? "",
      options: process.env.MF_EVAL_LLM_FLAVOR ? { apiFlavor: process.env.MF_EVAL_LLM_FLAVOR } : {}
    },
    apiKey: process.env.MF_EVAL_LLM_API_KEY ?? ""
  };
}

function resolveStages(requested, llm) {
  const stages = [
    { name: "base", enhance: false, glossary: false },
    { name: "enhanced", enhance: true, glossary: false },
    { name: "full", enhance: true, glossary: true },
    { name: "screens", enhance: true, glossary: false, screens: true },
    { name: "plain", enhance: true, glossary: false, context: true },
    { name: "learned", enhance: true, glossary: false, learned: true },
    ...(llm ? [{ name: "corrected", enhance: true, glossary: true, correct: true }] : [])
  ];
  return stages.filter((stage) => requested.includes(stage.name));
}

function summarize(results) {
  const groups = new Map();
  for (const result of results) {
    for (const key of [`${result.engine}|${result.stage}|*`, `${result.engine}|${result.stage}|${result.variant}`]) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(result);
    }
  }
  return [...groups.entries()].map(([key, items]) => {
    const [engine, stage, variant] = key.split("|");
    const audioMs = items.reduce((total, item) => total + item.durationMs, 0);
    const elapsedMs = items.reduce((total, item) => total + item.elapsedMs, 0);
    return {
      engine,
      stage,
      variant,
      ...aggregateScores(items.map((item) => item.score)),
      rtf: audioMs ? elapsedMs / audioMs : null
    };
  });
}

function printSummary(summary) {
  const rows = summary.filter((row) => row.variant === "*");
  const variants = [...new Set(summary.map((row) => row.variant).filter((variant) => variant !== "*"))];
  log("");
  log(`${"引擎 / 阶段".padEnd(44)}  混合错误率  专名F1   数字召回   实时率   ${variants.map((variant) => variant.padStart(8)).join(" ")}`);
  for (const row of rows) {
    const perVariant = variants.map((variant) => {
      const cell = summary.find((item) => item.engine === row.engine && item.stage === row.stage && item.variant === variant);
      return pct(cell?.mer).padStart(8);
    });
    log(`${`${row.engine} · ${row.stage}`.padEnd(44)}  ${pct(row.mer).padStart(9)}  ${pct(row.termF1)}  ${pct(row.numberRecall).padStart(8)}  ${row.rtf === null ? "  —  " : `${row.rtf.toFixed(3)}x`.padStart(7)}   ${perVariant.join(" ")}`);
  }
  log("");
  log("混合错误率按中文字、英文词、数字计（越低越好）；各声学条件列为该条件下的混合错误率；实时率 = 处理耗时 / 音频时长。");
}

function compareWithBaseline(summary, baseline, threshold) {
  const regressions = [];
  log("");
  log("与基线对比（混合错误率，百分点；负数 = 变好）：");
  for (const row of summary.filter((item) => item.variant === "*")) {
    const before = baseline.summary.find((item) => item.engine === row.engine && item.stage === row.stage && item.variant === "*");
    if (!before || before.mer === null || row.mer === null) {
      log(`  ${row.engine} · ${row.stage}: 基线中没有对应项`);
      continue;
    }
    const delta = (row.mer - before.mer) * 100;
    const termDelta = row.termF1 !== null && before.termF1 !== null ? ` · 专名F1 ${((row.termF1 - before.termF1) * 100).toFixed(1)}` : "";
    log(`  ${row.engine} · ${row.stage}: ${delta >= 0 ? "+" : ""}${delta.toFixed(2)}${termDelta}`);
    if (threshold !== null && delta > threshold) regressions.push(`${row.engine} · ${row.stage} 混合错误率上升 ${delta.toFixed(2)} 个百分点`);
  }
  return regressions;
}

async function main() {
  if (!args.engine?.length) {
    log("请用 --engine 指定至少一个引擎，例如 --engine paraformer。完整用法见 scripts/asr-eval/run.mjs 文件头。");
    process.exitCode = 2;
    return;
  }
  const requestedStages = args.stages ? args.stages.split(",") : args.set === "followup" ? FOLLOWUP_STAGES : ALL_STAGES;
  const variantFilter = args.variants ? args.variants.split(",") : null;
  let cases = [
    ...(args.set === "all" || args.set === "smoke" ? await loadSmokeCases(variantFilter?.filter((variant) => variant !== "real")) : []),
    ...(args.set === "all" || args.set === "private" ? await loadPrivateCases() : []),
    ...(args.set === "followup" ? await loadSmokeCases(variantFilter, "followup") : [])
  ];
  if (variantFilter) cases = cases.filter((testCase) => variantFilter.includes(testCase.variant));
  if (args.cases) {
    const wanted = args.cases.split(",");
    cases = cases.filter((testCase) => wanted.some((id) => testCase.id.includes(id)));
  }
  if (!cases.length) throw new Error("没有可评测的用例。");
  const missingAudio = [];
  for (const testCase of cases) {
    await readFile(testCase.audioPath).catch(() => missingAudio.push(testCase.audioPath));
  }
  if (missingAudio.length) {
    throw new Error(`缺少 ${missingAudio.length} 个音频文件（如 ${path.relative(root, missingAudio[0])}）。冒烟集请先运行 npm run eval:asr:smoke。`);
  }

  const llm = llmCorrectionConfig();
  if (requestedStages.includes("corrected") && !llm && args.stages) {
    throw new Error("corrected 阶段需要 MF_EVAL_LLM_BASE_URL、MF_EVAL_LLM_API_KEY、MF_EVAL_LLM_MODEL。");
  }
  const engines = [];
  for (const spec of args.engine) engines.push(await createEngine(spec));

  const workDir = await mkdtemp(path.join(tmpdir(), "mf-asr-eval-"));
  const results = [];
  try {
    for (const engine of engines) {
      for (const stage of resolveStages(requestedStages, llm)) {
        if ((stage.learned || stage.context) && args.set !== "followup") continue;
        const learnedByTopic = stage.learned ? await learnFromFirstMeetings(engine, cases, workDir) : new Map();
        log(`▶ ${engine.label} · ${stage.name}（${cases.length} 条）`);
        for (const testCase of cases) {
          const run = await transcribeCase(engine, testCase, stage, workDir, learnedByTopic.get(testCase.topic) ?? []);
          let transcript = run.transcript;
          let elapsedMs = run.elapsedMs;
          if (stage.correct) {
            const correctionStart = performance.now();
            const corrected = await correctTranscriptWithLLM(llm.profile, llm.apiKey, {
              title: testCase.title,
              transcript
            }, { globalGlossary: testCase.terms });
            transcript = corrected.transcript;
            elapsedMs += performance.now() - correctionStart;
          }
          const hypothesis = transcript.map((segment) => segment.text).join("");
          const score = scoreTranscript(testCase.reference, hypothesis, { terms: testCase.terms });
          results.push({
            engine: engine.label,
            stage: stage.name,
            set: testCase.set,
            variant: testCase.variant,
            id: testCase.id,
            durationMs: run.durationMs,
            chunks: run.chunks,
            elapsedMs,
            hypothesis,
            score
          });
          if (!args.quiet) log(`  ${testCase.variant.padEnd(6)} ${testCase.id.padEnd(22)} ${pct(score.mer)}`);
        }
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const summary = summarize(results);
  printSummary(summary);

  for (const engine of engines) {
    const engineResults = results.filter((result) => result.engine === engine.label);
    const lastStage = engineResults.at(-1)?.stage;
    const scores = engineResults.filter((result) => result.stage === lastStage).map((result) => result.score);
    log("");
    log(`${engine.label} · ${lastStage} 最常见的误听（参考 → 识别）：`);
    for (const { pair, count } of topConfusions(scores, 12)) log(`  ${String(count).padStart(3)}  ${pair}`);
    const missed = missedTerms(scores, 10);
    if (missed.length) log(`漏认术语：${missed.map(({ term, count }) => `${term}×${count}`).join("、")}`);
  }

  const report = {
    createdAt: new Date().toISOString(),
    engines: engines.map((engine) => engine.label),
    summary,
    results: results.map(({ score, ...rest }) => ({ ...rest, score: { ...score, spans: undefined } }))
  };
  const reportPath = args.report ?? path.join(root, "eval/asr/reports", `${report.createdAt.replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  log("");
  log(`完整报告（含每条识别结果）：${path.relative(root, reportPath)}`);

  if (args["save-baseline"]) {
    const baselinePath = path.resolve(args["save-baseline"]);
    await writeFile(baselinePath, `${JSON.stringify({ createdAt: report.createdAt, engines: report.engines, summary }, null, 2)}\n`);
    log(`基线已保存：${path.relative(root, baselinePath)}`);
  }
  if (args.baseline) {
    const baseline = JSON.parse(await readFile(path.resolve(args.baseline), "utf8"));
    const threshold = args["fail-on-regression"] !== undefined ? Number(args["fail-on-regression"]) : null;
    const regressions = compareWithBaseline(summary, baseline, threshold);
    if (regressions.length) {
      log("");
      for (const line of regressions) log(`✗ ${line}`);
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${process.env.MF_EVAL_DEBUG ? error.stack : error.message}\n`);
  process.exitCode = 1;
});
