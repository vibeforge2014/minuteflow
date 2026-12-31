/** 发言人的几条共同规则，主进程和渲染层共用。 */

/** 听不出是谁说的那几个字：宁可写「不确定」，也不猜一个人。 */
export const UNSURE_SPEAKER = Object.freeze({ speakerId: "unsure", speakerName: "不确定" });

export const isUnsureSpeaker = (item) => item?.speakerId === UNSURE_SPEAKER.speakerId;

const PLACEHOLDER_NAME = /^(?:我|远端(?:发言人)?\s*\d*|未分离|待识别|待确认|不确定|未命名发言人|发言人\s*\w*(?:\s*·\s*待校准)?|speaker\s*\d*)$/i;

/** 是真实姓名，不是「我」「发言人2」「不确定」这类代称。 */
export function isNamedSpeaker(name) {
  const trimmed = String(name ?? "").trim();
  return Boolean(trimmed) && !PLACEHOLDER_NAME.test(trimmed);
}

/**
 * 自己答应下来的事，负责人跟着那位发言人走：改了名就换成新名字，还没有名字就是「待确认」。
 * 用户手填过的负责人没有 ownerSpeakerId，不受影响。
 */
export function syncOwners(summary, transcript) {
  const names = new Map(transcript.map((segment) => [segment.speakerId, segment.speakerName]));
  const ownerOf = (item) => {
    const name = names.get(item.ownerSpeakerId);
    if (name === undefined || name === item.owner) return item.owner;
    return isNamedSpeaker(name) ? name : "待确认";
  };
  if (!summary?.actionItems?.some((item) => ownerOf(item) !== item.owner)) return summary;
  return { ...summary, actionItems: summary.actionItems.map((item) => ({ ...item, owner: ownerOf(item) })) };
}

const withTranscript = (meeting, transcript, actionItems = meeting.summary.actionItems) => ({
  ...meeting,
  transcript,
  summary: { ...syncOwners({ ...meeting.summary, actionItems }, transcript), stale: true }
});

/** 给一个人改名：他说过的每一段、他答应的每一件事都改。 */
export function renameSpeakerInMeeting(meeting, speakerId, name) {
  return withTranscript(meeting, meeting.transcript.map((segment) => (segment.speakerId === speakerId ? { ...segment, speakerName: name } : segment)));
}

/** 同一个人被分成了两个：把 sourceId 说的话和答应的事都归到 target。 */
export function mergeSpeakersInMeeting(meeting, sourceId, target) {
  return withTranscript(
    meeting,
    meeting.transcript.map((segment) => (segment.speakerId === sourceId ? { ...segment, ...target } : segment)),
    meeting.summary.actionItems?.map((item) => (item.ownerSpeakerId === sourceId ? { ...item, ownerSpeakerId: target.speakerId } : item))
  );
}

/** 录音时系统给的代称会变（来了第二个人，「我」就成了「发言人1」）：让已经写下的段落跟上，改过的名字不动。 */
export function followLiveNames(transcript, people) {
  const names = new Map(people.map((person) => [person.id, person.name]));
  const stale = (segment) => names.has(segment.speakerId) && !segment.speakerPicked
    && names.get(segment.speakerId) !== segment.speakerName && !isNamedSpeaker(segment.speakerName);
  if (!transcript.some(stale)) return transcript;
  return transcript.map((segment) => (stale(segment) ? { ...segment, speakerName: names.get(segment.speakerId) } : segment));
}

/** 只改一段是谁说的，这一段里答应的事也归他。用户选过的不再被后台重新分人覆盖。 */
export function pickSpeaker(meeting, segmentId, { speakerId, speakerName }) {
  const before = meeting.transcript.find((segment) => segment.id === segmentId)?.speakerId;
  return withTranscript(
    meeting,
    meeting.transcript.map((segment) => (segment.id === segmentId ? { ...segment, speakerId, speakerName, speakerPicked: true } : segment)),
    meeting.summary.actionItems?.map((item) => (before && item.ownerSpeakerId === before && item.evidenceSegmentIds?.includes(segmentId)
      ? { ...item, ownerSpeakerId: speakerId } : item))
  );
}

/** 会上有谁，按在这一刻前后说话的远近排：选「这句是谁说的」时，最可能的在最前。 */
export function speakersNear(transcript, atMs) {
  const people = new Map();
  for (const segment of transcript) {
    if (segment.status !== "final" || isUnsureSpeaker(segment) || segment.speakerId.startsWith("pending-speaker-")) continue;
    const distance = Math.max(0, segment.startMs - atMs, atMs - segment.endMs);
    const known = people.get(segment.speakerId);
    if (!known || distance < known.distance) people.set(segment.speakerId, { id: segment.speakerId, name: segment.speakerName, distance });
  }
  return [...people.values()].sort((left, right) => left.distance - right.distance).map(({ id, name }) => ({ id, name }));
}
