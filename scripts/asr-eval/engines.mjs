/**
 * 评测引擎适配：把命令行里的 --engine 规格变成「转写一个切块」的函数。
 * 直接调用应用内同一批 provider 函数与 sherpa 配置，只替换掉依赖 Electron 的进程外壳。
 *
 *   paraformer[=<模型目录>]   FunASR Paraformer（sherpa-onnx，本机 CPU）
 *   sense-voice[=<模型目录>]  SenseVoice（sherpa-onnx，本机 CPU）
 *   whisper=<ggml 模型文件>   应用内置的 whisper.cpp 运行时
 *   remote                     OpenAI 兼容 /audio/transcriptions，读取环境变量
 *                              MF_EVAL_STT_BASE_URL / MF_EVAL_STT_API_KEY / MF_EVAL_STT_MODEL
 */
import { createRequire } from "node:module";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAsrModelPaths, mapSenseVoiceLanguage } from "../../electron/services/asr-runtime.mjs";
import { buildSherpaRecognizerConfig } from "../../electron/services/sherpa-recognizer-config.mjs";
import { trimSherpaLeadingOverlap } from "../../electron/services/sherpa-overlap.mjs";
import { transcribeRemote, transcribeWithWhisperCpp } from "../../electron/services/providers.mjs";
import { ffmpegPath } from "./audio.mjs";

const require = createRequire(import.meta.url);

/** 模型下载脚本（fetch-model.mjs）的默认落盘目录。 */
export const DEFAULT_MODEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../eval/asr/.cache/models");

const DEFAULT_MODEL_IDS = {
  paraformer: "paraformer-zh-2023-09-14-int8",
  "sense-voice": "sense-voice-2024-07-17-int8"
};

function createSherpaEngine(engine, modelDirectory) {
  let recognizer;
  let sherpa;
  return {
    label: `${engine}:${path.basename(modelDirectory)}`,
    transport: engine,
    route: "sherpa",
    supportsPrompt: false,
    needsFile: true,
    async transcribe({ wavPath, language, leadingMs, previousText }) {
      if (!recognizer) {
        sherpa = require("sherpa-onnx-node");
        const paths = await resolveAsrModelPaths(engine, modelDirectory);
        const config = buildSherpaRecognizerConfig({
          engine,
          paths,
          language: engine === "sense-voice" ? mapSenseVoiceLanguage(language) : "",
          useItn: true,
          numThreads: 2
        });
        recognizer = typeof sherpa.OfflineRecognizer.createAsync === "function"
          ? await sherpa.OfflineRecognizer.createAsync(config)
          : new sherpa.OfflineRecognizer(config);
      }
      const stream = recognizer.createStream();
      stream.acceptWaveform(sherpa.readWave(wavPath, false));
      recognizer.decode(stream);
      const result = recognizer.getResult(stream) ?? {};
      // 与 import-queue 的 transcribeWithSherpaAsrFile 一致：按 token 时间剔除块首重叠区。
      return trimSherpaLeadingOverlap(result, leadingMs, { previousText });
    }
  };
}

function createWhisperEngine(modelPath) {
  const profile = {
    transport: "whisper-cpp",
    options: { modelPath, ffmpegPath: ffmpegPath() }
  };
  return {
    label: `whisper:${path.basename(modelPath)}`,
    transport: "whisper-cpp",
    route: "whisper",
    supportsPrompt: true,
    needsFile: false,
    transcribe: ({ audio, language, glossary, previousText }) =>
      transcribeWithWhisperCpp(profile, audio, "chunk.wav", language, glossary, undefined, previousText)
  };
}

function createRemoteEngine() {
  const baseUrl = process.env.MF_EVAL_STT_BASE_URL;
  const apiKey = process.env.MF_EVAL_STT_API_KEY ?? "";
  const model = process.env.MF_EVAL_STT_MODEL ?? "whisper-1";
  if (!baseUrl) throw new Error("remote 引擎需要设置 MF_EVAL_STT_BASE_URL（以及 MF_EVAL_STT_API_KEY、MF_EVAL_STT_MODEL）");
  const profile = { transport: "openai", baseUrl, model, options: {} };
  return {
    label: `remote:${model}`,
    transport: "openai",
    route: "remote",
    supportsPrompt: true,
    needsFile: false,
    transcribe: ({ audio, language, glossary, previousText }) =>
      transcribeRemote(profile, apiKey, audio, "chunk.wav", language, glossary, undefined, previousText)
  };
}

const exists = (filePath) => access(filePath).then(() => true, () => false);

/** 解析一条 --engine 规格。 */
export async function createEngine(spec) {
  const [name, rawTarget] = spec.split(/=(.*)/s, 2);
  if (name === "paraformer" || name === "sense-voice") {
    const target = rawTarget || path.join(DEFAULT_MODEL_ROOT, DEFAULT_MODEL_IDS[name]);
    if (!await exists(target)) {
      throw new Error(`找不到 ${name} 模型目录：${target}\n先运行 npm run eval:asr:model -- ${DEFAULT_MODEL_IDS[name]}，或用 --engine ${name}=<目录> 指定。`);
    }
    return createSherpaEngine(name, target);
  }
  if (name === "whisper") {
    if (!rawTarget || !await exists(rawTarget)) throw new Error("whisper 引擎需要 --engine whisper=<ggml 模型文件路径>");
    return createWhisperEngine(rawTarget);
  }
  if (name === "remote") return createRemoteEngine();
  throw new Error(`未知引擎：${name}（可选 paraformer、sense-voice、whisper、remote）`);
}
