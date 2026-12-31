/** 按应用录音时的做法把一场会播一遍：每到一个检查点更新一次滚动纪要，上一版带着走。 */
import { chatWithMeetingContext } from "../../electron/services/providers.mjs";
import { runSummaryPipeline } from "../../electron/services/summary-pipeline.mjs";
import { mergeAgenda } from "../../shared/agenda.mjs";
import { buildChatLines, buildChatSources, recentLines, recentQuestionTitle } from "../../shared/meeting-chat.mjs";
import { openItems } from "../../shared/open-items.mjs";

async function roll(profile, apiKey, meeting, previous, onUsage) {
  const { goals, participants, title, transcript } = meeting;
  const next = await runSummaryPipeline(profile, apiKey, {
    title, participants, goals, notes: [], transcript, previousSummary: previous, agenda: goals
  }, { final: false, onUsage });
  // 没有手动编辑过的会议，合并就是取新一版，议程进展另算（见 src/lib/summary.ts）。
  return { ...next, ...mergeAgenda(previous, next), generationMode: "online", sourceThroughMs: transcript.at(-1).endMs };
}

/** @returns 每个检查点的纪要和当时「还差几项」列出的内容 */
export async function replayMeeting(profile, apiKey, meeting, onUsage) {
  const snapshots = [];
  let summary = {};
  for (const lines of meeting.checkpoints) {
    summary = await roll(profile, apiKey, { ...meeting, transcript: meeting.transcript.slice(0, lines) }, summary, onUsage);
    snapshots.push({ lines, summary, items: openItems({ goals: meeting.goals, summary }) });
  }
  return snapshots;
}

/** 「最近 N 分钟说了什么」：与界面走同一条请求，引用只认这段时间里的发言。 */
export async function askRecent(profile, apiKey, meeting, { after, minutes }) {
  const transcript = meeting.transcript.slice(0, after);
  const recent = { minutes, toMs: transcript.at(-1).endMs };
  const range = recentLines(buildChatLines(transcript), recent);
  const { content } = await chatWithMeetingContext(profile, apiKey, {
    question: recentQuestionTitle(minutes),
    context: { title: meeting.title, participants: meeting.participants, goals: meeting.goals, notes: [], summary: {}, transcript, recent }
  });
  return { content, sources: buildChatSources(range), range };
}

/** 一小时的会每隔几分钟更新一次，记下每次的输入量和命中缓存的部分。 */
export async function measureCache(profile, apiKey, meeting, everyMinutes, onUpdate) {
  const updates = [];
  let summary = {};
  for (let minute = everyMinutes; minute * 60_000 <= meeting.transcript.at(-1).endMs + 60_000; minute += everyMinutes) {
    const transcript = meeting.transcript.filter((segment) => segment.endMs <= minute * 60_000);
    let usage;
    summary = await roll(profile, apiKey, { ...meeting, transcript }, summary, (value) => { usage = value; });
    updates.push({ minute, ...usage });
    onUpdate?.(updates.at(-1));
  }
  return updates;
}
