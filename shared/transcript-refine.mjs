/**
 * 会后精修：把整场重转得到的新段落并入会议（纯函数，主进程与渲染层共用）。
 *
 * 精修按音轨整体替换实时转写，但三类内容必须保留：
 *   1. 用户手动改过的段落（edited）：它所在的时间段保留用户文字，不再放入精修段落；
 *   2. 精修期间新出现或被改动的段落（与开始时的快照不同）：同上；
 *   3. 精修结果明显缺内容的音轨（模型整段塌缩、只出几个字）：整条音轨保留实时转写。
 * 说话人沿用实时转写里同一音轨、时间重叠最多的段落，已校准的姓名不会丢。
 */

const comparable = (value) => String(value ?? "").replace(/[\s，。！？、,.!?;；:：'"“”‘’()（）]/g, "");

/** 两段时间的重叠毫秒数。 */
function overlapMs(left, right) {
  return Math.max(0, Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs));
}

/**
 * 精修结果是否可信：内容量不低于实时转写的 70%。
 * 实时转写太短（不足 20 个字）时无从比较，直接采纳。
 */
export function shouldAcceptRefinedTrack(liveSegments, refinedSegments, { minRatio = 0.7, minLiveChars = 20 } = {}) {
  const liveChars = comparable(liveSegments.map((segment) => segment.text).join("")).length;
  const refinedChars = comparable(refinedSegments.map((segment) => segment.text).join("")).length;
  if (liveChars < minLiveChars) return refinedChars > 0 || liveChars === 0;
  return refinedChars >= liveChars * minRatio;
}

/**
 * 为精修段落沿用实时转写的说话人：同音轨时间重叠最多者优先，没有重叠时取时间最近的一段。
 * @param {Array} refined 精修段落（startMs/endMs/text）
 * @param {Array} live 实时转写段落
 * @param {{speakerId: string, speakerName: string}} fallback 该音轨没有任何实时段落时使用
 */
export function assignSpeakersByOverlap(refined, live, fallback) {
  return refined.map((segment) => {
    let best = null;
    let bestScore = -Infinity;
    for (const candidate of live) {
      const shared = overlapMs(segment, candidate);
      const gap = shared > 0 ? 0 : Math.min(Math.abs(candidate.startMs - segment.endMs), Math.abs(segment.startMs - candidate.endMs));
      const score = shared > 0 ? shared : -gap;
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    const source = best ?? fallback;
    return { ...segment, speakerId: source.speakerId, speakerName: source.speakerName, ...(source.speakerPicked ? { speakerPicked: true } : {}) };
  });
}

/** 段落是否必须原样保留（见文件头 1、2）。snapshot 缺省时只认 edited 标记。 */
function isProtected(segment, snapshotById) {
  if (segment.edited) return true;
  if (!snapshotById) return false;
  const before = snapshotById.get(segment.id);
  return !before || before.text !== segment.text || before.speakerName !== segment.speakerName;
}

/** 段落中点是否落在任一区间内；未给区间表示整条音轨。 */
export function segmentInWindows(segment, windows) {
  if (!windows) return true;
  const middle = (segment.startMs + segment.endMs) / 2;
  return windows.some((window) => middle >= window.startMs && middle <= window.endMs);
}

/**
 * 合并精修结果。
 * @param {Array} current 当前（最新）转写
 * @param {Array|null} snapshot 精修开始时的转写；渲染层合并主进程结果时传 null
 * @param {Record<string, Array>} refinedByTrack 被替换的音轨 → 该音轨的精修段落
 * @param {Record<string, Array<{startMs: number, endMs: number}>>|null} [windowsByTrack]
 *   每条音轨上被重转的时间区间。会议分多次录时只替换重转过的那几次录音，区间之外的段落原样保留；
 *   缺省表示整条音轨。
 * @returns {Array} 按时间排序的新转写
 */
export function mergeRefinedTranscript(current, snapshot, refinedByTrack, windowsByTrack = null) {
  const snapshotById = snapshot ? new Map(snapshot.map((segment) => [segment.id, segment])) : null;
  const replacedTracks = new Set(Object.keys(refinedByTrack));
  const kept = [];
  const protectedByTrack = new Map();
  for (const segment of current) {
    if (!replacedTracks.has(segment.track) || !segmentInWindows(segment, windowsByTrack?.[segment.track])) {
      kept.push(segment);
      continue;
    }
    if (!isProtected(segment, snapshotById)) continue;
    kept.push(segment);
    if (!protectedByTrack.has(segment.track)) protectedByTrack.set(segment.track, []);
    protectedByTrack.get(segment.track).push(segment);
  }
  for (const [track, segments] of Object.entries(refinedByTrack)) {
    const guarded = protectedByTrack.get(track) ?? [];
    for (const segment of segments) {
      const duration = Math.max(1, segment.endMs - segment.startMs);
      // 与保留段落重叠过半的精修段落视为同一句话，以保留段落为准。
      const covered = guarded.some((keep) => overlapMs(segment, keep) >= duration / 2);
      if (!covered) kept.push(segment);
    }
  }
  return kept.sort((left, right) => left.startMs - right.startMs || String(left.id).localeCompare(String(right.id)));
}
