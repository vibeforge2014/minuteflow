/**
 * 会议时间轴：一场会议可以分多次录（继续录音），每次录音各有一份音频文件。
 *
 * 所有录音共用一条会议时间轴：续录从已有内容的末尾接着往后排，不再从 0 重来。
 * 每份录音文件记下自己在这条时间轴上的起点（audio_assets.timeline_offset_ms），
 * 于是任意时刻都能换算回「哪份文件的第几秒」。会后精修、整场回放、单段重识别都靠它。
 *
 * 起点未知（null）的录音来自旧版本：那时续录会从 0 重来、与上一段重叠，无法可靠还原，
 * 这里的函数对它们一律保守处理（不精修、不参与整场回放，除非它是唯一的最早一段）。
 *
 * 本文件全是纯函数，便于单测。
 */

const RECORDED_TRACKS = new Set(["microphone", "system"]);

/** 整场回放混音的资产 id（每次续录结束后重新生成，id 带上那次录音的会话）。 */
export function timelineMixAssetId(sessionId) {
  return `${sessionId}:timeline`;
}

export function isTimelineMixAsset(asset) {
  return String(asset?.id ?? "").endsWith(":timeline");
}

/** 录音资产 id 形如「会话:轨道」。 */
function sessionOf(asset) {
  return String(asset.id).split(":")[0];
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 会议时间轴上已有内容的末尾（毫秒，向上取整到秒）：新一次录音从这里开始。
 * 取会议时长、最后一段转写、各份音频末尾三者的最大值，任何一个偏小都不会让新旧内容重叠。
 */
export function meetingTimelineEndMs(meeting, assets = []) {
  let end = Math.max(0, (Number(meeting?.durationSeconds) || 0) * 1000);
  for (const segment of meeting?.transcript ?? []) {
    if (finite(segment?.endMs)) end = Math.max(end, segment.endMs);
  }
  for (const asset of assets) {
    if (!finite(asset?.durationMs)) continue;
    end = Math.max(end, (finite(asset.timelineOffsetMs) ? asset.timelineOffsetMs : 0) + asset.durationMs);
  }
  return Math.ceil(end / 1000) * 1000;
}

/** 一份录音在会议时间轴上占的区间；起点或时长未知时返回 null。 */
export function assetWindow(asset) {
  if (!finite(asset?.timelineOffsetMs) || !finite(asset?.durationMs) || asset.durationMs <= 0) return null;
  return { startMs: asset.timelineOffsetMs, endMs: asset.timelineOffsetMs + asset.durationMs };
}

/** 段落是否落在区间内（按段落中点判断，相邻两次录音交界处的段落不会被算到两边）。 */
export function segmentInWindow(segment, window) {
  const middle = (segment.startMs + segment.endMs) / 2;
  return middle >= window.startMs && middle <= window.endMs;
}

function overlapMs(left, right) {
  return Math.max(0, Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs));
}

/**
 * 需要精修的录音：时间轴起点已知，且它的区间里还有没精修过的实时转写。
 * 上一段的精修若被「继续录音」打断，这里会在下一次结束时一并补上；
 * 已经精修过的录音不会重跑。
 * @returns {Array<{track: string, asset: object, offsetMs: number, window: {startMs: number, endMs: number}}>}
 */
export function planRefineJobs(assets, transcript) {
  const recordings = assets.filter((asset) => asset.sourceType === "recording" && RECORDED_TRACKS.has(asset.track));
  const jobs = [];
  for (const asset of recordings) {
    const window = assetWindow(asset);
    if (!window) continue;
    // 同一音轨上与别的录音重叠超过 1 秒：时间轴不可信，不动它。
    const overlapped = recordings.some((other) => {
      if (other === asset || other.track !== asset.track) return false;
      const otherWindow = assetWindow(other);
      return otherWindow ? overlapMs(window, otherWindow) > 1_000 : false;
    });
    if (overlapped) continue;
    const pending = (transcript ?? []).some((segment) => segment.track === asset.track
      && segment.status === "final"
      && !segment.edited
      && !String(segment.id).includes(":refine:")
      && segmentInWindow(segment, window));
    if (pending) jobs.push({ track: asset.track, asset, offsetMs: window.startMs, window });
  }
  return jobs.sort((left, right) => left.offsetMs - right.offsetMs);
}

/**
 * 整场回放混音的输入：把会议里每份录音按各自的时间轴起点排好。
 * 只录过一次的会议不需要（沿用单次录音的回放逻辑），返回 null。
 * 起点未知的音频只允许是「最早的那一组」（旧版本录的第一段，或导入的原始音频），按 0 秒对齐；
 * 否则无法还原，返回 null，回放保持原样。
 * @returns {{inputs: Array<{path: string, offsetMs: number}>, durationMs: number}|null}
 */
export function planTimelineMix(assets, totalDurationMs) {
  const sources = assets.filter((asset) => asset.sourceType !== "mixdown");
  const recordings = sources.filter((asset) => asset.sourceType === "recording" && RECORDED_TRACKS.has(asset.track));
  const known = recordings.filter((asset) => finite(asset.timelineOffsetMs));
  const unknown = sources.filter((asset) => !known.includes(asset));
  const inputs = known.map((asset) => ({ path: asset.path, offsetMs: Math.max(0, Math.round(asset.timelineOffsetMs)) }));

  if (unknown.length) {
    const groups = new Set(unknown.map((asset) => (asset.sourceType === "recording" ? sessionOf(asset) : asset.id)));
    if (groups.size !== 1) return null;
    const earliest = [...sources].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))[0];
    if (!unknown.includes(earliest)) return null;
    const [group] = groups;
    // 旧版本的线上会议：优先用它当时生成的双轨混音；没有就只放麦克风轨。
    const sessionMix = assets.find((asset) => asset.sourceType === "mixdown" && asset.id === `${group}:mixed`);
    const anchor = sessionMix
      ?? unknown.find((asset) => asset.track === "microphone")
      ?? unknown.find((asset) => asset.sourceType !== "recording");
    if (!anchor) return null;
    inputs.unshift({ path: anchor.playbackPath || anchor.path, offsetMs: 0 });
  }

  const sessions = new Set(recordings.map(sessionOf));
  const groupsCount = sessions.size + sources.filter((asset) => asset.sourceType !== "recording").length;
  if (groupsCount < 2 || inputs.length < 2) return null;
  const durationMs = Math.max(
    Number(totalDurationMs) || 0,
    ...known.map((asset) => asset.timelineOffsetMs + (finite(asset.durationMs) ? asset.durationMs : 0))
  );
  return durationMs > 0 ? { inputs, durationMs } : null;
}

/**
 * 会后说话人分离的输入：某条音轨在整场会议里的全部录音，按时间轴起点排好。
 * 分多次录的会议要把这条音轨的几份录音拼成一条再分离，同一个人在前后几段里才会被认成同一位；
 * 分开逐份分离的话，每份里的「发言人1」并不是同一个人。
 * 只有一份录音时直接用它（起点未知时用 fallbackOffsetMs，沿用只录一次的会议的做法）。
 * 多份录音里只要有一份起点未知就无法拼接，返回 null。
 * @returns {{inputs: Array<{path: string, offsetMs: number}>, durationMs: number}|null}
 */
export function planTrackDiarization(assets, track, fallbackOffsetMs = null) {
  const recordings = assets.filter((asset) => asset.sourceType === "recording" && asset.track === track);
  if (!recordings.length) return null;
  if (recordings.length === 1) {
    const [asset] = recordings;
    const offsetMs = finite(asset.timelineOffsetMs) ? asset.timelineOffsetMs : fallbackOffsetMs;
    if (!finite(offsetMs) || offsetMs < 0) return null;
    return { inputs: [{ path: asset.path, offsetMs }], durationMs: offsetMs + (finite(asset.durationMs) ? asset.durationMs : 0) };
  }
  if (recordings.some((asset) => !assetWindow(asset))) return null;
  const inputs = recordings
    .map((asset) => ({ path: asset.path, offsetMs: Math.max(0, Math.round(asset.timelineOffsetMs)) }))
    .sort((left, right) => left.offsetMs - right.offsetMs);
  return { inputs, durationMs: Math.max(...recordings.map((asset) => assetWindow(asset).endMs)) };
}

/** 最早的录音之前还有话：那次的录音已经不在了（到期清理或手动删除），整场重分会把那些话的发言人冲掉。 */
export function hasSpeechBeforeAudio(plan, segments) {
  return segments.some((segment) => segment.endMs <= plan.inputs[0].offsetMs);
}

/** 重新转录选轨的优先级：导入音频 / 已重转过的录音（mixed）> 麦克风 > 系统音频。 */
const RETRANSCRIBE_TRACK_ORDER = ["mixed", "microphone", "system"];

/**
 * 重新转录该用哪些音频：每次录音（或导入的原始音频）各取一份，按时间轴起点排好。
 * 只有一份时返回 { asset }，沿用直接转这份文件的做法；
 * 分多次录的会议返回 { inputs, durationMs }，调用方先拼成一条再转，时间戳与会议时间轴一致。
 * 起点未知的音频只允许是最早的那一份（按 0 秒对齐）；否则无法还原，返回 { unplannable: true }。
 * 没有可用音频时返回 null。
 * @returns {{asset: object}|{inputs: Array<{path: string, offsetMs: number}>, durationMs: number}|{unplannable: true}|null}
 */
export function planRetranscribeSource(assets, totalDurationMs = 0) {
  const sources = assets.filter((asset) => asset.track && asset.path && asset.sourceType !== "mixdown");
  if (!sources.length) return null;
  const groups = new Map();
  for (const asset of sources) {
    const key = asset.sourceType === "recording" ? sessionOf(asset) : asset.id;
    groups.set(key, [...(groups.get(key) ?? []), asset]);
  }
  const rank = (asset) => {
    const index = RETRANSCRIBE_TRACK_ORDER.indexOf(asset.track);
    return index < 0 ? RETRANSCRIBE_TRACK_ORDER.length : index;
  };
  const picks = [...groups.values()].map((group) => [...group].sort((left, right) => rank(left) - rank(right))[0]);
  if (picks.length === 1) return { asset: picks[0] };

  const unknown = picks.filter((asset) => !assetWindow(asset));
  if (unknown.length > 1) return { unplannable: true };
  if (unknown.length === 1) {
    const earliest = [...picks].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))[0];
    if (earliest !== unknown[0]) return { unplannable: true };
  }
  const known = picks.filter((asset) => assetWindow(asset));
  const windows = known.map(assetWindow);
  const overlapped = windows.some((window, index) => windows.some((other, otherIndex) => otherIndex > index && overlapMs(window, other) > 1_000));
  if (overlapped) return { unplannable: true };
  const inputs = [
    ...unknown.map((asset) => ({ path: asset.path, offsetMs: 0 })),
    ...known.map((asset) => ({ path: asset.path, offsetMs: Math.max(0, Math.round(asset.timelineOffsetMs)) }))
  ].sort((left, right) => left.offsetMs - right.offsetMs);
  const durationMs = Math.max(Number(totalDurationMs) || 0, ...windows.map((window) => window.endMs));
  return { inputs, durationMs };
}

/**
 * 单段重识别该用哪份音频、从文件的第几毫秒裁：
 * 优先同音轨、区间包含该段落的录音；其次整场回放混音（与会议时间轴一致）。
 * 都没有时返回 null，调用方沿用旧的选择方式。
 * @returns {{asset: object, offsetMs: number}|null}
 */
export function locateSegmentAudio(assets, segment) {
  const candidates = assets.filter((asset) => asset.sourceType === "recording" && assetWindow(asset));
  const inWindow = candidates.filter((asset) => segmentInWindow(segment, assetWindow(asset)));
  const sameTrack = inWindow.find((asset) => asset.track === segment.track);
  if (sameTrack) return { asset: sameTrack, offsetMs: sameTrack.timelineOffsetMs };
  const timelineMix = [...assets].reverse().find(isTimelineMixAsset);
  if (timelineMix) return { asset: timelineMix, offsetMs: 0 };
  const [other] = inWindow;
  return other ? { asset: other, offsetMs: other.timelineOffsetMs } : null;
}
