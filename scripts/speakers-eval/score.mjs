/** 说话人评测的打分：全是纯函数，编号怎么起都不影响结果。 */

import { isUnsureSpeaker } from "../../shared/speakers.mjs";
import { alignCharacters } from "../../electron/services/speech-timing.mjs";

const FRAME_MS = 10;
/** 短句：现有做法要 1.5 秒以上的声音才比得出是谁。 */
export const SHORT_MS = 1_500;

/**
 * 真人录音的标注：一行一句，「开始 结束 谁 说了什么」，时间写成 分:秒 或 时:分:秒，可带小数。
 * 抢话就让两行的时间重叠；随口的「嗯」在名字后面加 *，只算时间，不算归错。
 */
export function parseTurns(text) {
  const toMs = (value) => Math.round(value.split(":").reduce((total, part) => total * 60 + Number(part), 0) * 1_000);
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim() || line.startsWith("#")) return [];
    const match = line.trim().match(/^((?:\d+:)?\d+:\d+(?:\.\d+)?)\s+((?:\d+:)?\d+:\d+(?:\.\d+)?)\s+(\S+?)(\*?)\s+(.+)$/);
    const [startMs, endMs] = match ? [toMs(match[1]), toMs(match[2])] : [];
    if (!match || endMs <= startMs) throw new Error(`第 ${index + 1} 行看不懂：${line}`);
    return [{ speaker: match[3], text: match[5], startMs, endMs, kind: match[4] ? "backchannel" : "turn", spans: [[startMs, endMs]] }];
  });
}

/** 给每个识别出的编号配一位真人，让总分最高；一位真人只配一个编号。score[编号][真人] */
export function assignSpeakers(score) {
  const people = score[0]?.length ?? 0;
  let best = new Map([[0, { total: 0, picks: [] }]]);
  for (const row of score) {
    const next = new Map();
    const offer = (mask, total, picks) => {
      if ((next.get(mask)?.total ?? -1) < total) next.set(mask, { total, picks });
    };
    for (const [mask, state] of best) {
      offer(mask, state.total, [...state.picks, -1]);
      for (let person = 0; person < people; person += 1) {
        if (!(mask & (1 << person)) && row[person] > 0) offer(mask | (1 << person), state.total + row[person], [...state.picks, person]);
      }
    }
    best = next;
  }
  return [...best.values()].sort((left, right) => right.total - left.total)[0].picks;
}

function toFrames(spans, ids, length) {
  const frames = ids.map(() => new Uint8Array(length));
  for (const { id, startMs, endMs } of spans) {
    frames[ids.indexOf(id)].fill(1, Math.max(0, Math.round(startMs / FRAME_MS)), Math.min(length, Math.round(endMs / FRAME_MS)));
  }
  return frames;
}

/** 时间轴上的错误率（抢话计入，不留边界余量），以及同时说话的那些时刻找出了多少。 */
export function scoreTurns(utterances, turns, durationMs) {
  const length = Math.ceil(durationMs / FRAME_MS);
  const people = [...new Set(utterances.map((item) => item.speaker))];
  const ids = [...new Set(turns.map((turn) => turn.speakerId))];
  const truth = toFrames(utterances.flatMap((item) => item.spans.map(([startMs, endMs]) => ({ id: item.speaker, startMs, endMs }))), people, length);
  const found = toFrames(turns.map((turn) => ({ id: turn.speakerId, startMs: turn.startMs, endMs: turn.endMs })), ids, length);
  const shared = found.map((row) => truth.map((other) => row.reduce((sum, on, index) => sum + (on & other[index]), 0)));
  const mapping = ids.length ? assignSpeakers(shared) : [];
  const totals = { speech: 0, missed: 0, extra: 0, confused: 0, overlap: 0, overlapFound: 0 };
  for (let frame = 0; frame < length; frame += 1) {
    let actual = 0;
    let guessed = 0;
    let right = 0;
    truth.forEach((row) => { actual += row[frame]; });
    found.forEach((row, index) => {
      if (!row[frame]) return;
      guessed += 1;
      if (mapping[index] >= 0 && truth[mapping[index]][frame]) right += 1;
    });
    totals.speech += actual;
    totals.missed += Math.max(0, actual - guessed);
    totals.extra += Math.max(0, guessed - actual);
    totals.confused += Math.min(actual, guessed) - right;
    if (actual > 1) {
      totals.overlap += 1;
      if (right > 1) totals.overlapFound += 1;
    }
  }
  return { ...totals, people: people.length, found: ids.length };
}

const plain = (text) => [...String(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")];

/**
 * 用户在转写里看到的：每句话的字归对人没有。插进来的「嗯」不算，转写常常本来就没写出来。
 * 标成「不确定」的另计，不算对也不算错。
 */
export function scoreTranscript(utterances, segments) {
  const spoken = utterances.filter((item) => item.kind !== "backchannel");
  const people = [...new Set(spoken.map((item) => item.speaker))];
  const truth = spoken.flatMap((item, index) => plain(item.text).map((char) => ({ char, index })));
  const heard = [...segments].sort((left, right) => left.startMs - right.startMs)
    .flatMap((segment) => plain(segment.text).map((char) => ({ char, segment })));
  const matched = alignCharacters(truth.map((item) => item.char), heard.map((item) => item.char));
  const ids = [...new Set(segments.map((segment) => segment.speakerId))];
  const score = ids.map(() => people.map(() => 0));
  truth.forEach((item, index) => {
    const segment = heard[matched[index]]?.segment;
    if (segment && !isUnsureSpeaker(segment)) score[ids.indexOf(segment.speakerId)][people.indexOf(spoken[item.index].speaker)] += 1;
  });
  const mapping = ids.length ? assignSpeakers(score) : [];
  const rows = spoken.map((item) => ({ durationMs: item.endMs - item.startMs, text: item.text, speaker: item.speaker, right: 0, wrong: 0, unsure: 0 }));
  truth.forEach((item, index) => {
    const segment = heard[matched[index]]?.segment;
    if (!segment) return;
    const row = rows[item.index];
    if (isUnsureSpeaker(segment)) row.unsure += 1;
    else if (people[mapping[ids.indexOf(segment.speakerId)]] === row.speaker) row.right += 1;
    else row.wrong += 1;
  });
  const totals = { shortRight: 0, shortWrong: 0, shortUnsure: 0, longRight: 0, longWrong: 0, longUnsure: 0, unheard: 0 };
  for (const row of rows) {
    const size = row.durationMs < SHORT_MS ? "short" : "long";
    if (!(row.right + row.wrong + row.unsure)) totals.unheard += 1;
    else if (row.unsure > row.right + row.wrong) totals[`${size}Unsure`] += 1;
    else totals[`${size}${row.right > row.wrong ? "Right" : "Wrong"}`] += 1;
  }
  return { ...totals, rows };
}
