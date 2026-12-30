import type { MeetingSummary, TranscriptSegment } from "../types";

/** 首版要有足够的发言。之后即使只是很短的一句改口，也在下次更新时带上。
 * 看实际新增的发言时长，不能把中场的静音算成讨论。 */
export function readyForLiveSummary(transcript: TranscriptSegment[], through = 0) {
  let count = 0;
  let chars = 0;
  let duration = 0;
  let end = through;
  for (const line of transcript) {
    if (line.status !== "final" || line.endMs <= through || !line.text.trim()) continue;
    if (through > 0) return true;
    count += 1;
    chars += line.text.replace(/\s/g, "").length;
    duration += Math.max(0, line.endMs - Math.max(end, line.startMs));
    end = Math.max(end, line.endMs);
    if (count >= 4 || chars >= 80 || duration >= 30_000) return true;
  }
  return false;
}

/** 同一进度下允许用户重新生成。只拦截落后于已保存结果、或在终稿之后才返回的请求。 */
export function supersededRollingSummary(before: MeetingSummary, latest: MeetingSummary, through: number) {
  if (latest.generationMode !== "online") return false;
  return (latest.sourceThroughMs ?? 0) > through
    || (latest.changedBy === "generate" && latest.updatedAt !== before.updatedAt);
}
