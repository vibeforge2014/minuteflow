/**
 * 导入转录块 → 整场时间轴段落（纯函数，无 Electron 依赖）。
 * 从 import-queue.mjs 拆出，供导入流水线与 scripts/asr-eval 评测共用同一套
 * 重叠区去重逻辑，保证评测测到的就是用户实际得到的结果。
 */
import { splitTimedTranscriptText } from "./transcript-grouping.mjs";

/**
 * 把单个转录块的相对时间换算到整段录音，并过滤 1 秒重叠区内已经落盘的内容。
 * 作为纯函数导出，便于覆盖时间偏移、排序与重试去重测试。
 */
export function normalizeImportChunkSegments(result, extractionStartMs, nominalStartMs, chunkEndMs, idPrefix, existing = []) {
  const sourceSegments = result.segments?.length
    ? result.segments
    : result.text?.trim()
      ? [{ startMs: 0, endMs: Math.max(1, chunkEndMs - extractionStartMs), text: result.text.trim(), confidence: result.confidence }]
      : [];
  const source = sourceSegments.flatMap((segment) => {
    const startMs = Math.max(0, Number(segment.startMs) || 0);
    const endMs = Math.max(startMs + 1, Number(segment.endMs) || Math.max(1, chunkEndMs - extractionStartMs));
    return splitTimedTranscriptText(segment.text, startMs, endMs).map((fragment) => ({
      ...segment,
      ...fragment
    }));
  });
  const overlappingSegments = existing.filter((segment) => segment.endMs > extractionStartMs && segment.startMs < chunkEndMs);
  return source.flatMap((segment, index) => {
    const text = String(segment.text || "").trim();
    if (!text) return [];
    const rawStartMs = extractionStartMs + Math.max(0, Number(segment.startMs) || 0);
    const rawEndMs = extractionStartMs + Math.max(Number(segment.endMs) || 0, Number(segment.startMs) || 0);
    if (rawEndMs <= nominalStartMs || rawStartMs >= chunkEndMs) return [];
    const normalized = normalizeTranscriptText(text);
    // 同一句可能在录音里反复说。只在时间确实相交时匹配预滚重复。
    if (overlappingSegments.some((prior) => {
      const overlap = Math.min(rawEndMs, prior.endMs) - Math.max(rawStartMs, prior.startMs);
      if (overlap <= 0) return false;
      const priorText = normalizeTranscriptText(prior.text);
      return normalized === priorText || (normalized.length >= 6 && overlap >= (rawEndMs - rawStartMs) * 0.8 && priorText.includes(normalized));
    })) return [];
    const startMs = Math.max(nominalStartMs, rawStartMs);
    const endMs = Math.max(startMs + 1, Math.min(chunkEndMs, rawEndMs || chunkEndMs));
    return [{
      id: `${idPrefix}${index}`,
      startMs,
      endMs,
      speakerId: "speaker-1",
      speakerName: "发言人1",
      text,
      status: "final",
      track: "mixed",
      ...(segment.confidence === undefined ? {} : { confidence: segment.confidence })
    }];
  });
}

function normalizeTranscriptText(value) {
  return String(value || "").toLocaleLowerCase().replace(/[\s，。！？、,.!?;；:：'"“”‘’]/g, "");
}
