/** 发言人的共同规则：谁算有名字、只改一段、录音时的代称跟着变。 */
import { describe, expect, it } from "vitest";
import { followLiveNames, isNamedSpeaker, mergeSpeakersInMeeting, pickSpeaker, renameSpeakerInMeeting, speakersNear, syncOwners } from "../shared/speakers.mjs";
import { lane, SpeakerRibbon } from "../src/lib/speaker-ribbon";
import { speakerColor } from "../src/lib/speaker-color";
import { displayParticipants, groupTranscriptSegments } from "../src/lib/transcript";
import { deriveSpeakerShare } from "../shared/minutes-structure.mjs";
import { applyDiarization } from "../electron/services/diarization.mjs";
import type { ActionItem, Meeting, TranscriptSegment } from "../src/types";

const segment = (id: string, speakerId: string, speakerName: string, startMs: number, extra: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id, speakerId, speakerName, startMs, endMs: startMs + 1_000, text: "好的", status: "final", track: "microphone", ...extra
});

const meetingWith = (transcript: TranscriptSegment[], actionItems: Partial<ActionItem>[] = []) => ({
  id: "m", transcript, summary: { actionItems: actionItems.map((item, index) => ({ id: `a${index}`, title: `事项${index}`, owner: "待确认", dueDate: "待确认", status: "todo", done: false, ...item })) }
}) as unknown as Meeting;
const owners = (meeting: Meeting) => meeting.summary.actionItems.map((item) => item.owner);

describe("负责人跟着发言人走", () => {
  const transcript = [segment("a", "voice-1", "王敏", 0), segment("b", "voice-2", "发言人2", 1_200), segment("c", "unsure", "不确定", 2_400)];
  const actions = [
    { owner: "王敏", ownerSpeakerId: "voice-1", evidenceSegmentIds: ["a"] },
    { ownerSpeakerId: "voice-2", evidenceSegmentIds: ["b"] },
    { ownerSpeakerId: "unsure", evidenceSegmentIds: ["c"] },
    { owner: "王敏" }
  ];

  it("给人写上名字，他答应的事就有了负责人；别人的、手填的不动", () => {
    const named = renameSpeakerInMeeting(meetingWith(transcript, actions), "voice-2", "陈涛");
    expect(owners(named)).toEqual(["王敏", "陈涛", "待确认", "王敏"]);
    expect(owners(renameSpeakerInMeeting(named, "voice-1", "王旻"))).toEqual(["王旻", "陈涛", "待确认", "王敏"]);
  });

  it("认定「不确定」的那段是谁说的，那段里答应的事归他", () => {
    const picked = pickSpeaker(meetingWith(transcript, actions), "c", { speakerId: "voice-1", speakerName: "王敏" });
    expect(owners(picked)).toEqual(["王敏", "待确认", "王敏", "王敏"]);
    expect(owners(renameSpeakerInMeeting(picked, "voice-1", "李雷"))).toEqual(["李雷", "待确认", "李雷", "王敏"]);
  });

  it("合并两个发言人时，说的话和答应的事一起过去", () => {
    const merged = mergeSpeakersInMeeting(meetingWith(transcript, actions), "voice-2", { speakerId: "voice-1", speakerName: "王敏" });
    expect(merged.transcript.map((item) => item.speakerName)).toEqual(["王敏", "王敏", "不确定"]);
    expect(owners(merged)).toEqual(["王敏", "王敏", "待确认", "王敏"]);
  });

  it("纪要生成期间改了名字，存下来的是新名字；重新分人后找不到的编号保持原样", () => {
    const { summary } = meetingWith(transcript, [{ owner: "发言人旧名", ownerSpeakerId: "voice-1" }, { owner: "陈涛", ownerSpeakerId: "gone" }]);
    expect(syncOwners(summary, transcript).actionItems.map((item) => item.owner)).toEqual(["王敏", "陈涛"]);
    const settled = meetingWith(transcript, actions).summary;
    expect(syncOwners(settled, transcript)).toBe(settled);
  });
});

describe("发言人规则", () => {
  it("代称不算名字", () => {
    for (const name of ["我", "发言人", "发言人2", "发言人 A", "远端发言人3", "不确定", "待确认", "speaker 1", ""]) expect(isNamedSpeaker(name), name).toBe(false);
    for (const name of ["王敏", "Alex", "发言稿负责人", "我爱罗"]) expect(isNamedSpeaker(name), name).toBe(true);
  });

  it("只改选中的那一段，之后后台重新分人也不动它", () => {
    const transcript = [segment("a", "voice-1", "王敏", 0), segment("b", "unsure", "不确定", 1_200), segment("c", "unsure", "不确定", 9_000)];
    const picked = pickSpeaker(meetingWith(transcript), "b", { speakerId: "voice-1", speakerName: "王敏" }).transcript;
    expect(picked.map((item) => item.speakerName)).toEqual(["王敏", "王敏", "不确定"]);
    const relabelled = applyDiarization(picked, [{ startMs: 0, endMs: 10_000, speakerId: "speaker-9", speakerName: undefined }]);
    expect(relabelled.map((item) => item.speakerId)).toEqual(["speaker-9", "voice-1", "speaker-9"]);
  });

  it("选人时离这句最近的排最前，不列「不确定」", () => {
    const transcript = [segment("a", "voice-1", "王敏", 0), segment("b", "voice-2", "陈涛", 20_000), segment("c", "unsure", "不确定", 21_500)];
    expect(speakersNear(transcript, 21_500)).toEqual([{ id: "voice-2", name: "陈涛" }, { id: "voice-1", name: "王敏" }]);
  });

  it("来了第二个人，「我」跟着变成「发言人1」；改过的名字和选过的段落不动", () => {
    const transcript = [segment("a", "voice-1", "我", 0), segment("b", "voice-2", "陈涛", 2_000), segment("c", "voice-1", "我", 4_000, { speakerPicked: true })];
    const people = [{ id: "voice-1", name: "发言人1" }, { id: "voice-2", name: "发言人2" }];
    const followed = followLiveNames(transcript, people);
    expect(followed.map((item) => item.speakerName)).toEqual(["发言人1", "陈涛", "我"]);
    expect(followLiveNames(followed, people)).toBe(followed);
  });

  it("「不确定」不进参会人、不算发言占比，前后两句也不并成一段", () => {
    const transcript = [segment("a", "voice-1", "王敏", 0), segment("b", "unsure", "不确定", 1_100), segment("c", "unsure", "不确定", 2_200)];
    expect(displayParticipants(["待识别"], transcript)).toEqual(["王敏"]);
    expect(deriveSpeakerShare(transcript)).toBeNull();
    expect(groupTranscriptSegments(transcript)).toHaveLength(3);
    expect(speakerColor("unsure")).toBe("none");
  });

  it("录音时分清的人前六个各用一种颜色，线上会议里蓝色留给「我」", () => {
    expect(new Set([1, 2, 3, 4, 5, 6].map((number) => speakerColor(`voice-${number}`))).size).toBe(6);
    expect([1, 2, 3, 4, 5].map((number) => speakerColor(`remote-voice-${number}`))).not.toContain("blue");
  });
});

describe("录音条颜色带", () => {
  it("先是没有归属的声音，判断出来后归给说话的人；抢话时两个人都有", () => {
    const ribbon = new SpeakerRibbon();
    for (let at = 0; at < 2_000; at += 50) ribbon.hear(0.4, at);
    expect(ribbon.bars.every((bar) => bar.speakers === null)).toBe(true);
    ribbon.settle([{ id: "voice-1", startMs: 0, endMs: 1_000 }, { id: "voice-2", startMs: 750, endMs: 1_250 }], 1_500, 10);
    expect(ribbon.bars.map((bar) => bar.speakers)).toEqual([
      ["voice-1"], ["voice-1"], ["voice-1"], ["voice-1", "voice-2"], ["voice-2"], [], null, null
    ]);
    expect([...ribbon.speaking(1_250)]).toEqual(["voice-1", "voice-2"]);
  });

  it("暂停时时间不走，不会多出空柱", () => {
    const ribbon = new SpeakerRibbon();
    for (let index = 0; index < 100; index += 1) ribbon.hear(0, 1_000);
    expect(ribbon.bars).toHaveLength(1);
  });

  it("窗口在后台时采样变稀：中间补齐，时间带不断开", () => {
    const ribbon = new SpeakerRibbon();
    ribbon.hear(0.2, 0);
    ribbon.hear(0.6, 1_000);
    expect(ribbon.bars.map((bar) => bar.startMs)).toEqual([0, 250, 500, 750, 1_000]);
    ribbon.hear(0.6, 3_600_000);
    expect(ribbon.bars.length).toBeLessThan(400);
    expect(ribbon.bars.at(-1)!.startMs).toBe(3_600_000);
  });

  it("几个人平分高度", () => {
    expect([0, 1, 2].map((index) => lane(index, 3, 30).center)).toEqual([5, 15, 25]);
  });
});
