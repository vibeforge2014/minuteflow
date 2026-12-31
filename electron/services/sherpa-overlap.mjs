/**
 * 本机 sherpa 识别结果的切块重叠处理（纯函数）。
 *
 * 导入切块会把上一块末尾约 2 秒一起送进模型（前置重叠），让块首的字有完整的声学上下文。
 * Whisper 类引擎返回带时间的分段，normalizeImportChunkSegments 能按时间丢掉重叠区；
 * sherpa 系引擎（Paraformer / SenseVoice）只返回整块文字，重叠区那 2 秒会被写进两次。
 * 这里用模型给出的逐 token 起始时间，把起点落在重叠区内的文字剔掉，只保留本块新内容。
 * token 与文字对不上（例如模型不提供时间戳）时原样返回，不猜测。
 */

import { parsePcmWav } from "./audio-quality.mjs";

/** 与导入切块的 silencedetect（-35 dB）同一门限：低于它视为停顿。 */
export const BOUNDARY_SILENCE_DBFS = -35;
/** 判定切点是否落在停顿里时，看切点前后各 150 毫秒。 */
export const BOUNDARY_WINDOW_MS = 300;

/** 16-bit 单声道 WAV 在 atMs 附近的电平是否低于停顿门限。 */
export function isQuietAt(buffer, atMs, { windowMs = BOUNDARY_WINDOW_MS, thresholdDbfs = BOUNDARY_SILENCE_DBFS } = {}) {
  const wav = parsePcmWav(buffer);
  if (!wav || wav.channels !== 1) return false;
  const total = Math.floor(wav.length / 2);
  const from = Math.max(0, Math.round(((atMs - windowMs / 2) * wav.sampleRate) / 1000));
  const to = Math.min(total, Math.round(((atMs + windowMs / 2) * wav.sampleRate) / 1000));
  if (to - from < wav.sampleRate * 0.05) return false;
  let energy = 0;
  for (let index = from; index < to; index += 1) {
    const value = buffer.readInt16LE(wav.start + index * 2) / 32768;
    energy += value * value;
  }
  const rms = Math.sqrt(energy / (to - from));
  return 20 * Math.log10(rms || 1e-9) < thresholdDbfs;
}

/** 去掉 WAV 开头 ms 毫秒，返回新的标准 44 字节头 WAV。 */
export function dropLeadingAudio(buffer, ms) {
  const wav = parsePcmWav(buffer);
  if (!wav) return buffer;
  const blockAlign = wav.channels * 2;
  const skip = Math.min(wav.length, Math.round((ms * wav.sampleRate) / 1000) * blockAlign);
  const data = buffer.subarray(wav.start + skip, wav.start + wav.length);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(wav.channels, 22);
  header.writeUInt32LE(wav.sampleRate, 24);
  header.writeUInt32LE(wav.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * 决定 sherpa 切块是否保留前置重叠。
 *
 * 重叠只在切点硬切进语音（附近没找到停顿）时有用：让被切开的字在本块里完整出现，
 * 再由 trimSherpaLeadingOverlap 按时间剔掉重复部分。切点本来就落在停顿里时，
 * 重叠反而让本块从半句话开始，Paraformer 在低音量音频上可能整块识别失败（评测里
 * 一个 12 秒块只剩「嗯」），所以直接从切点开始。
 * @returns {{audio: Buffer, leadingMs: number}}
 */
export function planSherpaChunkStart(buffer, leadingMs) {
  if (!(leadingMs > 0) || !isQuietAt(buffer, leadingMs)) return { audio: buffer, leadingMs: leadingMs > 0 ? leadingMs : 0 };
  return { audio: dropLeadingAudio(buffer, leadingMs), leadingMs: 0 };
}

/** token 去掉 BPE 续接标记与词首标记后的可见文字。 */
function visiblePiece(token) {
  return String(token ?? "").replace(/@@$/, "").replace(/^▁/, "").trim();
}

/**
 * 把每个 token 定位到 text 中的起始下标；任一 token 找不到（或跳得太远）返回 null。
 * @returns {number[]|null}
 */
export function locateTokens(text, tokens) {
  const haystack = String(text ?? "").toLowerCase();
  const offsets = [];
  let cursor = 0;
  for (const token of tokens) {
    const piece = visiblePiece(token).toLowerCase();
    if (!piece) {
      offsets.push(cursor);
      continue;
    }
    const index = haystack.indexOf(piece, cursor);
    // 中间只允许跳过空格等少量分隔字符；跳得更远说明 token 与文字不是同一份结果。
    if (index < 0 || index - cursor > 3) return null;
    offsets.push(index);
    cursor = index + piece.length;
  }
  return offsets;
}

const comparable = (value) => String(value ?? "").toLowerCase().replace(/[\s，。！？、,.!?;；:：'"“”‘’]/g, "");

/**
 * 剔除起点早于 leadingMs 的文字（这部分属于上一块，已经转写过）。
 *
 * 模型给停顿前最后一个字的时间戳常会晚一两百毫秒、落进静音里，单看时间会留下一个
 * 重复字（「经常排队」+「队昨天」）。所以切点之后 toleranceMs 内的 token，只要恰好
 * 接上上一块文字的结尾，也一并剔除。
 * @param {{text?: string, tokens?: string[]|null, timestamps?: number[]|null}} result sherpa 解码结果，时间单位为秒
 * @param {number} leadingMs 本块开头的重叠时长（毫秒）
 * @param {{previousText?: string, toleranceMs?: number}} [options]
 * @returns {{text: string, segments: Array<{startMs: number, text: string}>}}
 */
export function trimSherpaLeadingOverlap(result, leadingMs, { previousText = "", toleranceMs = 400 } = {}) {
  const text = String(result?.text ?? "").trim();
  const unchanged = { text, segments: [] };
  if (!text) return unchanged;
  const { tokens, timestamps } = result ?? {};
  if (!(leadingMs > 0)) return { ...unchanged, ...(tokens && timestamps ? { tokens, timestamps } : {}) };
  if (!Array.isArray(tokens) || !Array.isArray(timestamps) || !tokens.length || tokens.length !== timestamps.length) {
    return unchanged;
  }
  const offsets = locateTokens(text, tokens);
  if (!offsets) return unchanged;
  const startsAt = (index) => Number(timestamps[index]) * 1000;
  let firstKept = timestamps.findIndex((_, index) => startsAt(index) >= leadingMs);
  if (firstKept < 0) firstKept = tokens.length;
  const previous = comparable(previousText);
  if (previous) {
    // 从容差窗口内最长的候选开始试：剔到 cut 为止的文字必须整段接上上一块的结尾。
    let windowEnd = firstKept;
    while (windowEnd < tokens.length && startsAt(windowEnd) < leadingMs + toleranceMs) windowEnd += 1;
    for (let cut = windowEnd; cut > firstKept; cut -= 1) {
      const repeated = comparable(text.slice(offsets[firstKept], offsets[cut] ?? text.length));
      if (repeated && previous.endsWith(repeated)) {
        firstKept = cut;
        break;
      }
    }
  }
  // 逐字时间跟着文字一起截，留给按说话人切段用。
  const timing = { tokens: tokens.slice(firstKept), timestamps: timestamps.slice(firstKept) };
  if (firstKept === 0) return { ...unchanged, ...timing };
  if (firstKept >= tokens.length) return { text: "", segments: [] };
  const kept = text.slice(offsets[firstKept]).trim();
  if (!kept) return { text: "", segments: [] };
  return {
    text: kept,
    ...timing,
    segments: [{ startMs: Math.round(startsAt(firstKept)), text: kept }]
  };
}
