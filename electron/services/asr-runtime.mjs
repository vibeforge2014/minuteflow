/**
 * 本机 sherpa ASR 的主进程门面：
 * - decodeWithSherpaAsr：把一个 16kHz 单声道 WAV 交给常驻 utilityProcess
 *   （asr-worker.mjs）解码，主进程事件循环不被同步原生推理阻塞；
 * - resolveAsrModelPaths：从 bundle 目录挑出引擎需要的具体文件（缺失给可读错误）；
 * - shutdownLocalAsr：应用退出前回收 worker。
 *
 * worker 意外退出时丢弃在途请求并拒绝（错误可读），下一次调用自动重新拉起；
 * 单次解码带 120 秒守护超时，防止单块异常把录音/导入管线永久挂死。
 */
import { createRequire } from "node:module";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHERPA_ASR_TRANSPORTS } from "./import-profiles.mjs";

const require = createRequire(import.meta.url);

const DECODE_TIMEOUT_MS = 120_000;

/**
 * SenseVoice 的语言参数映射：auto（空）→ 空串（引擎内自动检测），zh / en 直接传。
 * Parakeet 不分语言（模型自带语言集合），调用方传空即可。
 */
export function mapSenseVoiceLanguage(language) {
  return language === "zh" || language === "en" ? language : "";
}

/**
 * 一个常驻识别进程：按需拉起，崩溃或超时后丢弃在途请求，下一次调用重新拉起。
 * 定稿和录音预览各用一个，预览再慢也不会让定稿排队。
 * @param {{ serviceName: string, timeoutMs: number, onSpawn?: (pid: number) => void }} options
 */
export function createAsrWorkerHost({ serviceName, timeoutMs, onSpawn }) {
  let worker = null;
  const pending = new Map();

  const rejectPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const ensureWorker = () => {
    if (worker) return worker;
    const child = require("electron").utilityProcess.fork(
      fileURLToPath(new URL("./asr-worker.mjs", import.meta.url)),
      [],
      { serviceName, stdio: "ignore" }
    );
    worker = child;
    if (onSpawn) child.once("spawn", () => { if (child.pid) onSpawn(child.pid); });
    child.on("message", (message) => {
      if (worker !== child) return;
      const { id } = message ?? {};
      const entry = id ? pending.get(id) : null;
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message);
      else entry.reject(new Error(message.error || "本机识别失败。"));
    });
    child.on("exit", () => {
      // 崩溃/被杀：所有在途请求按失败落定；下一次调用重新 fork。
      if (worker !== child) return;
      worker = null;
      rejectPending(new Error("本机识别进程已退出，请重试。"));
    });
    return worker;
  };

  const stop = (error) => {
    const child = worker;
    worker = null;
    rejectPending(error);
    try {
      child?.kill();
    } catch {
      // 已退出的 worker 忽略。
    }
  };

  return {
    /** 给单个 decode 请求挂守护超时；超时杀掉 worker（可能在原生调用里卡死）。 */
    decode(payload) {
      return new Promise((resolve, reject) => {
        const running = ensureWorker();
        const id = `asr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const timer = setTimeout(() => stop(new Error("本机识别超时，请重试。")), timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          running.postMessage({ id, type: "decode", ...payload });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    stop
  };
}

const finalHost = createAsrWorkerHost({ serviceName: "minuteflow-asr", timeoutMs: DECODE_TIMEOUT_MS });

/** 本机 ASR bundle 目录 → 引擎需要的具体文件路径（缺失抛可读错误）。 */
export async function resolveAsrModelPaths(engine, modelDirectory) {
  if (!modelDirectory) throw new Error("尚未选择本地模型，请在转录设置中下载或选择模型。");
  let entries;
  try {
    entries = await readdir(modelDirectory, { withFileTypes: true });
  } catch {
    throw new Error("本地模型目录不可读，请在转录设置中重新选择模型。");
  }
  const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const tokens = names.find((name) => name === "tokens.txt");
  if (!tokens) throw new Error("本地模型目录缺少 tokens.txt，请重新下载模型。");
  const pick = (pattern) => names.filter((name) => pattern.test(name)).sort((left, right) => {
    // 命名一致时优先 fp32 全精度文件（parakeet bundle 目前只有 int8，规则保持通用）。
    const leftInt8 = /int8/i.test(left);
    const rightInt8 = /int8/i.test(right);
    if (leftInt8 !== rightInt8) return leftInt8 ? 1 : -1;
    return left.localeCompare(right);
  })[0];
  if (engine === "sense-voice" || engine === "paraformer") {
    const namedModel = engine === "paraformer" ? pick(/^paraformer(?:\.int8)?\.onnx$/i) : undefined;
    const model = namedModel ?? pick(/^model(?:\.int8)?\.onnx$/i);
    if (!model) throw new Error("本地模型目录缺少 ONNX 模型，请重新下载模型。");
    return { tokens: path.join(modelDirectory, tokens), model: path.join(modelDirectory, model) };
  }
  if (engine === "parakeet-tdt") {
    const encoder = pick(/^encoder.*\.onnx$/i);
    const decoder = pick(/^decoder.*\.onnx$/i);
    const joiner = pick(/^joiner.*\.onnx$/i);
    if (!encoder || !decoder || !joiner) {
      throw new Error("本地模型目录缺少 encoder/decoder/joiner 三件套，请重新下载模型。");
    }
    return {
      tokens: path.join(modelDirectory, tokens),
      encoder: path.join(modelDirectory, encoder),
      decoder: path.join(modelDirectory, decoder),
      joiner: path.join(modelDirectory, joiner)
    };
  }
  throw new Error(`引擎 ${engine} 不使用本机 sherpa 运行时。`);
}

/**
 * 解码一段 16kHz 单声道 WAV。profile 需已通过 resolveLocalModelProfile 就绪检查。
 * @returns {Promise<{text: string, timestamps: number[]|null, tokens: string[]|null}>}
 */
export async function decodeWithSherpaAsr(profile, wavPath, { language = "", useItn = true, numThreads = 2 } = {}) {
  const engine = profile?.transport;
  if (!SHERPA_ASR_TRANSPORTS.includes(engine)) {
    throw new Error(`引擎 ${engine} 不使用本机 sherpa 运行时。`);
  }
  const paths = await resolveAsrModelPaths(engine, profile?.options?.modelPath);
  return finalHost.decode({
    engine,
    paths,
    language,
    useItn,
    numThreads,
    wavPath
  });
}

/** 应用退出前回收 worker（before-quit 调用；在途请求按失败落定）。 */
export function shutdownLocalAsr() {
  finalHost.stop(new Error("应用正在退出，本机识别已取消。"));
}
