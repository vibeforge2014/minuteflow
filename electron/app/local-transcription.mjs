/** 本地转写调度：whisper.cpp / sherpa-onnx 引擎选择、模型目录与本地配置解析。 */
import { app } from "electron";
import { unlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { listModelProfiles, saveModelProfile } from "../database.mjs";
import { assertSafeLocalExecutablePath } from "../services/model-profile-guard.mjs";
import {
  transcribeWithWhisperCpp,
  transcribeWithPythonWhisper,
  transcribeWithFasterWhisper,
  transcribeWithMlxWhisper,
  transcribeWithQwen3Asr
} from "../services/providers.mjs";
import { decodeWithSherpaAsr, mapSenseVoiceLanguage } from "../services/asr-runtime.mjs";
import { SHERPA_ASR_TRANSPORTS } from "../services/import-profiles.mjs";
import { resolveLocalModelProfile } from "../services/local-models.mjs";

export function modelPathIdentity(file) {
  try { return realpathSync(file); }
  catch { return path.resolve(file); }
}

export function profilesUsingModelFile(file, profiles) {
  const identity = modelPathIdentity(file);
  return profiles.filter((profile) => profile.options?.modelPath && modelPathIdentity(profile.options.modelPath) === identity);
}

/** 应用托管的本地 Whisper 模型目录（userData/models/whisper），下载的模型落在这里。 */
export function localModelDirectory() {
  return path.join(app.getPath("userData"), "models", "whisper");
}

/**
 * 根据 profile.transport 把本地转录分派到对应的运行时。
 * @param {object} profile 已通过就绪检查的本地模型档案
 * @param {Buffer} audio 待转写的音频数据
 * @returns {Promise<{text: string, segments: Array<{startMs,endMs,text}>, duration?: number}>}
 * 副作用：可能拉起子进程（whisper.cpp / python / sherpa worker）并写临时文件。
 */
export function transcribeLocally(profile, audio, fileName, language, glossary, previousText = "") {
  switch (profile.transport) {
    case "whisper-python":
      return transcribeWithPythonWhisper(profile, audio, fileName, language, glossary, undefined, previousText);
    case "faster-whisper":
      return transcribeWithFasterWhisper(profile, audio, fileName, language, glossary, undefined, previousText);
    case "mlx-whisper":
      return transcribeWithMlxWhisper(profile, audio, fileName, language, glossary, undefined, previousText);
    case "qwen3-asr":
      return transcribeWithQwen3Asr(profile, audio, fileName, language, glossary, undefined, previousText);
    case "sense-voice":
    case "paraformer":
    case "parakeet-tdt":
      // sherpa 系引擎没有 prompt 通道，前文上下文只能靠切块与语言参数间接维持。
      return transcribeWithSherpaAsr(profile, audio, language);
    default:
      return transcribeWithWhisperCpp(profile, audio, fileName, language, glossary, undefined, previousText);
  }
}

/**
 * sherpa ASR 的直播块解码：8 秒块已是 16k 单声道 WAV（录音器归一化），
 * 落临时文件后交给常驻 sherpa worker。文字按整块出段，逐字时间另外带回，切分说话人时用。
 */
export async function transcribeWithSherpaAsr(profile, audio, language) {
  const tempPath = path.join(tmpdir(), `${randomUUID()}-live-asr.wav`);
  await writeFile(tempPath, audio);
  try {
    const result = await decodeWithSherpaAsr(profile, tempPath, {
      language: profile.transport === "sense-voice" ? mapSenseVoiceLanguage(language) : "",
      numThreads: 2
    });
    return { text: String(result?.text ?? ""), segments: [], tokens: result?.tokens, timestamps: result?.timestamps };
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

/** 视为"在本机运行"的转录 transport 集合；命中时需先过 resolveLocalTranscriptionProfile 就绪检查。 */
export const LOCAL_TRANSCRIPTION_TRANSPORTS = [
  "whisper-cpp", "whisper-python", "faster-whisper", "mlx-whisper",
  ...SHERPA_ASR_TRANSPORTS, "qwen3-asr"
];

/**
 * 转录前解析并补全本地模型配置：自动发现缺失的模型文件 / 可执行文件 / FFmpeg 路径，
 * 未就绪则抛错引导用户去设置页下载模型；首次解析出的 modelPath 会回写进模型档案（写库副作用）。
 * 回写只改库里已存在的那条档案的 modelPath 字段，绝不把传入的 profile 整体落库：
 * 设置页「测试连接」传的是未保存的草稿，整体落库会凭空建出幽灵档案或覆盖未确认的修改。
 * @param {object} profile 模型档案（可能是设置页的未保存草稿）
 * @param {{persist?: boolean}} [options] persist=false 时只解析不写库（测试连接用）
 * @returns {Promise<object>} 补全后的可用 profile
 */
export async function resolveLocalTranscriptionProfile(profile, { persist = true } = {}) {
  if (!LOCAL_TRANSCRIPTION_TRANSPORTS.includes(profile.transport)) return profile;
  // 渲染层可写 executablePath / pythonExecutablePath，转写前统一过一次路径白名单，
  // 避免主进程被指向 shell / 脚本宿主。Python 解释器仍允许（多个本地引擎依赖它）。
  const executable = profile.options?.executablePath || profile.options?.pythonExecutablePath;
  if (executable) assertSafeLocalExecutablePath(executable);
  const resolution = await resolveLocalModelProfile(profile, {
    modelDirectory: localModelDirectory(),
    roots: [
      app.getPath("downloads"),
      path.join(homedir(), ".cache", "whisper"),
      path.join(homedir(), ".cache", "huggingface", "hub")
    ]
  });
  if (resolution.readiness.status !== "ready") {
    // [STT_NOT_READY] 标记让渲染层把这类失败挂起补转，而不是当作配置错误放弃该块。
    throw new Error(`[STT_NOT_READY] ${resolution.readiness.message}请在转录设置中下载模型后重试。`);
  }
  const discoveredPath = resolution.profile.options?.modelPath;
  if (persist && profile.id && !profile.options?.modelPath && discoveredPath) {
    const stored = listModelProfiles().find((item) => item.id === profile.id);
    if (stored && !stored.options?.modelPath) {
      saveModelProfile({ ...stored, options: { ...stored.options, modelPath: discoveredPath } });
    }
  }
  return resolution.profile;
}
