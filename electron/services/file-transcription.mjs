/**
 * 整段音频文件 → 带时间轴的原子转写段落（无 Electron 依赖）。
 *
 * 会后精修与转写评测（scripts/asr-eval）共用这一份流水线：静音吸附切块、前置重叠、
 * 静音块跳过、音频增强、上一块文字作上下文、重叠去重。评测测到的数字就是精修的真实效果。
 * 导入队列有断点续跑与逐块落库的要求，仍走 import-queue.mjs 自己的循环，切块规则与此一致。
 */
import { isNonSpeechWav } from "./speech-activity.mjs";
import { parsePcmWav, isSilenceSkipEnabled } from "./audio-quality.mjs";
import { filterTranscriptionResult } from "./transcription-filter.mjs";
import { detectPauseMidpoints, parseSilenceMidpoints, planTranscriptionChunkBoundaries } from "./chunk-planning.mjs";
import { normalizeImportChunkSegments } from "./import-chunk-segments.mjs";
import { chunkPlanDefaults } from "./import-profiles.mjs";
import { planSherpaChunkStart } from "./sherpa-overlap.mjs";
import { withSegmentConfidence } from "./transcript-confidence.mjs";
import { enhanceTranscriptionAudio } from "./transcription-audio.mjs";
import { snapTranscriptionResult } from "./hotword-snap.mjs";

export const PCM_SAMPLE_RATE = 16_000;

/** 16-bit 单声道 PCM WAV → Int16Array；格式不符返回 null。 */
export function decodePcmWav(buffer) {
  const wav = parsePcmWav(buffer);
  if (!wav || wav.channels !== 1 || wav.sampleRate !== PCM_SAMPLE_RATE) return null;
  const samples = new Int16Array(Math.floor(wav.length / 2));
  for (let index = 0; index < samples.length; index += 1) samples[index] = buffer.readInt16LE(wav.start + index * 2);
  return samples;
}

/** Int16Array → 标准 44 字节头的 16 kHz 单声道 WAV。 */
export function encodePcmWav(samples) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples.length * 2, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(PCM_SAMPLE_RATE, 24);
  buffer.writeUInt32LE(PCM_SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index += 1) buffer.writeInt16LE(samples[index], 44 + index * 2);
  return buffer;
}

/** 与导入队列 detectSilenceMidpoints 同一组 silencedetect 参数（非 Whisper 引擎使用）。 */
export const SILENCE_DETECT_ARGS = (wavPath) => ["-i", wavPath, "-af", "silencedetect=noise=-35dB:d=0.3", "-vn", "-f", "null", "-"];

/**
 * 转写一个 16 kHz 单声道 WAV。
 * @param {object} options
 * @param {Buffer} options.wav 整段音频
 * @param {string} [options.wavPath] 同一音频在磁盘上的路径（非 Whisper 引擎的静音检测用）
 * @param {string} options.transport 引擎 transport（决定切块计划）
 * @param {"sherpa"|"whisper"|"remote"} options.route sherpa 路由按停顿决定是否保留重叠
 * @param {(chunk: {audio: Buffer, index: number, language: string, glossary: string[], previousText: string, leadingMs: number}) => Promise<object>} options.transcribe
 * @param {(args: string[]) => Promise<string>} [options.runFfmpeg] 运行 FFmpeg 并返回 stderr（非 Whisper 引擎的静音检测用）
 * @param {string} options.ffmpegPath 音频增强用的 FFmpeg
 * @param {string} [options.language]
 * @param {string[]} [options.glossary]
 * @param {Array<{from: string, to: string}>} [options.aliases] 确定的「误听 → 标准」替换（用户别名与词汇记忆）
 * @param {string[]} [options.snapTerms] 只用于结果归位、不进提示词的术语（画面上出现过的专名）
 * @param {number[]} [options.boundaries] 覆盖切块边界（评测试验用）
 * @param {object} [options.plan] 覆盖切块计划（评测试验用）
 * @param {(progress: {done: number, total: number}) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{transcript: object[], durationMs: number, chunks: number}>}
 */
export async function transcribeWavFile({
  wav,
  wavPath,
  transport,
  route,
  transcribe,
  runFfmpeg,
  ffmpegPath,
  language = "zh",
  glossary = [],
  aliases = [],
  snapTerms = [],
  boundaries: boundaryOverride,
  plan: planOverride,
  onProgress = () => {},
  signal
}) {
  const samples = decodePcmWav(wav);
  if (!samples) throw new Error("音频不是 16 kHz 单声道 16-bit WAV。");
  const durationMs = Math.round((samples.length / PCM_SAMPLE_RATE) * 1000);
  const plan = planOverride ?? chunkPlanDefaults(transport);
  // Whisper（会后精修用的引擎）：停顿在内存 PCM 上找，门限随这条录音的底噪与音量自适应。
  // 评测上带术语的精修错误率 9.6% → 8.6%，嘈杂录音 19.7% → 15.1%。
  // 其他引擎换成自适应门限后，Paraformer 在同一评测上错误率上升约 0.7 个百分点（原因未查明），
  // 所以仍用 silencedetect，与导入队列保持一致。
  const pauses = boundaryOverride ? []
    : route === "whisper"
      ? detectPauseMidpoints(samples, PCM_SAMPLE_RATE)
      : parseSilenceMidpoints(await runFfmpeg(SILENCE_DETECT_ARGS(wavPath)), durationMs);
  const boundaries = boundaryOverride ?? planTranscriptionChunkBoundaries(durationMs, pauses, plan.planning);
  const transcript = [];
  for (let index = 0; index < boundaries.length; index += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error("已取消。");
    onProgress({ done: index, total: boundaries.length });
    const nominalStartMs = boundaries[index];
    const chunkEndMs = boundaries[index + 1] ?? durationMs;
    const extractionStartMs = Math.max(0, nominalStartMs - (index ? plan.overlapMs : 0));
    const from = Math.round((extractionStartMs / 1000) * PCM_SAMPLE_RATE);
    const to = Math.round((chunkEndMs / 1000) * PCM_SAMPLE_RATE);
    let original = encodePcmWav(samples.subarray(from, to));
    let leadingMs = nominalStartMs - extractionStartMs;
    if (route === "sherpa") ({ audio: original, leadingMs } = planSherpaChunkStart(original, leadingMs));
    if (isSilenceSkipEnabled() && await isNonSpeechWav(original, { leadingMs })) continue;
    const audio = await enhanceTranscriptionAudio(original, ffmpegPath, signal);
    const previousText = transcript.filter((segment) => segment.endMs <= nominalStartMs)
      .slice(-3).map((segment) => segment.text).join("");
    const raw = await transcribe({ audio, index, language, glossary, previousText, leadingMs });
    const result = withSegmentConfidence(snapTranscriptionResult(filterTranscriptionResult(raw), [...glossary, ...snapTerms], aliases));
    transcript.push(...normalizeImportChunkSegments(result, nominalStartMs - leadingMs, nominalStartMs, chunkEndMs, `c${index}:`, transcript));
    transcript.sort((left, right) => left.startMs - right.startMs);
  }
  onProgress({ done: boundaries.length, total: boundaries.length });
  return { transcript, durationMs, chunks: boundaries.length };
}
