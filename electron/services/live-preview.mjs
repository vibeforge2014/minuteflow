/**
 * 录音时的本机预览：把正在说的这一块每秒重新识别一遍，让字跟着人声出来。
 *
 * 不管定稿用哪个引擎，预览都用本机的 Paraformer，音频不离开这台设备。
 * 识别跑在单独的低优先级进程里：预览再慢，也不会让定稿排队；录音结束就关掉，释放模型占用的内存。
 * 预览只负责「先看到」，准确度由定稿负责，所以这里不做热词归位，也不写会议。
 */
import { constants, setPriority } from "node:os";
import { createAsrWorkerHost, resolveAsrModelPaths } from "./asr-runtime.mjs";
import { filterTranscriptionResult } from "./transcription-filter.mjs";
import { isNonSpeech } from "./speech-activity.mjs";
import { listDownloadableModels } from "./local-models.mjs";

export const PREVIEW_MODEL_ID = "paraformer-zh-2023-09-14-int8";
const PREVIEW_ENGINE = "paraformer";
const SAMPLE_RATE = 16_000;
/** 一块最长 12 秒，留一点余量；更长的输入说明调用方出错了。 */
const MAX_PREVIEW_SECONDS = 20;
const PREVIEW_TIMEOUT_MS = 15_000;

let host = null;
let paths = null;

/** 本机可用于预览的 Paraformer 目录：应用下载的优先，其次是用户自己选的。 */
async function findPreviewModel(modelDirectory, profiles) {
  const catalog = await listDownloadableModels(modelDirectory);
  const downloaded = catalog.find((model) => model.id === PREVIEW_MODEL_ID && model.installed)?.localPath;
  const selected = profiles
    .filter((profile) => profile.kind === "stt" && profile.transport === PREVIEW_ENGINE)
    .map((profile) => profile.options?.modelPath);
  for (const directory of [downloaded, ...selected].filter(Boolean)) {
    const resolved = await resolveAsrModelPaths(PREVIEW_ENGINE, directory).catch(() => null);
    if (resolved) return resolved;
  }
  return null;
}

function toSamples(data) {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  if (!bytes.byteLength || bytes.byteLength % 4 !== 0) throw new Error("预览音频格式不正确。");
  if (bytes.byteLength > MAX_PREVIEW_SECONDS * SAMPLE_RATE * 4) throw new Error("预览音频过长。");
  // 复制一份：IPC 传来的 Buffer 不保证按 4 字节对齐。
  return new Float32Array(bytes.slice().buffer);
}

function decode(samples) {
  return host.decode({ engine: PREVIEW_ENGINE, paths, language: "", useItn: true, numThreads: 1, samples });
}

/** 开始预览：没装模型时返回不可用；装了就拉起识别进程并先载入模型。 */
export async function startLivePreview({ modelDirectory, profiles }) {
  const found = await findPreviewModel(modelDirectory, profiles);
  if (!found) return { available: false };
  paths = found;
  host ??= createAsrWorkerHost({
    serviceName: "minuteflow-live-preview",
    timeoutMs: PREVIEW_TIMEOUT_MS,
    onSpawn: (pid) => {
      try {
        setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // 调不了优先级不影响识别。
      }
    }
  });
  // 先用一小段静音把模型载入内存，第一句话不用等。
  void decode(new Float32Array(SAMPLE_RATE / 4)).catch(() => {});
  return { available: true };
}

/** 识别当前这一块已经录到的全部音频。 */
export async function decodeLivePreview(data) {
  if (!host || !paths) throw new Error("预览尚未开始。");
  const samples = toSamples(data);
  if (await isNonSpeech(samples)) return { text: "" };
  const result = await decode(samples);
  return { text: filterTranscriptionResult({ text: String(result.text ?? ""), segments: [] }).text.trim() };
}

/** 录音结束、放弃录音或退出应用时调用。 */
export function stopLivePreview() {
  host?.stop(new Error("预览已结束。"));
  host = null;
  paths = null;
}
