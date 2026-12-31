/** 说话人评测的打分：编号怎么起不影响结果，抢话、短句、不确定分开算。 */
import { describe, expect, it } from "vitest";
import { alignCharacters } from "../electron/services/speech-timing.mjs";
import { assignSpeakers, parseTurns, scoreTranscript, scoreTurns } from "../scripts/speakers-eval/score.mjs";

const say = (speaker: string, startMs: number, endMs: number, text = "", kind = "turn") =>
  ({ speaker, startMs, endMs, text, kind, spans: [[startMs, endMs]] });

describe("说话人评测打分", () => {
  it("一位真人只配一个编号，取总分最高的配法", () => {
    expect(assignSpeakers([[10, 9], [9, 0]])).toEqual([1, 0]);
    expect(assignSpeakers([[5, 0], [4, 0]])).toEqual([0, -1]);
  });

  it("编号换了也算对；漏掉的抢话记作漏判", () => {
    const truth = [say("甲", 0, 2_000), say("乙", 1_500, 3_000)];
    expect(scoreTurns(truth, [{ speakerId: "x", startMs: 0, endMs: 2_000 }, { speakerId: "y", startMs: 1_500, endMs: 3_000 }], 3_000))
      .toMatchObject({ speech: 350, missed: 0, extra: 0, confused: 0, overlap: 50, overlapFound: 50 });
    expect(scoreTurns(truth, [{ speakerId: "x", startMs: 0, endMs: 2_000 }, { speakerId: "y", startMs: 2_000, endMs: 3_000 }], 3_000))
      .toMatchObject({ missed: 50, confused: 0, overlapFound: 0 });
  });

  it("读得懂手写的标注；写错的那一行说明在哪", () => {
    expect(parseTurns("# 周会\n0:01.5 0:03 王敏 谁来改 报价单\n\n1:00:02 1:00:02.4 陈涛* 嗯\n")).toEqual([
      { speaker: "王敏", text: "谁来改 报价单", startMs: 1_500, endMs: 3_000, kind: "turn", spans: [[1_500, 3_000]] },
      { speaker: "陈涛", text: "嗯", startMs: 3_602_000, endMs: 3_602_400, kind: "backchannel", spans: [[3_602_000, 3_602_400]] }
    ]);
    expect(() => parseTurns("0:01 0:02 王敏 好\n0:05 0:04 陈涛 行")).toThrow("第 2 行");
  });

  it("识别错字时仍能对上其余的字", () => {
    expect(alignCharacters([..."报价单谁来改"], [..."报假单谁改"])).toEqual([0, -1, 2, 3, -1, 4]);
  });

  it("短句归错、不确定和插进来的「嗯」分开算", () => {
    const truth = [say("甲", 0, 3_000, "报价单谁来改"), say("乙", 3_100, 3_800, "我来"), say("乙", 1_000, 1_300, "嗯", "backchannel"), say("乙", 4_000, 7_000, "明天中午之前发")];
    const line = (speakerId: string, startMs: number, text: string) => ({ speakerId, startMs, endMs: startMs + 1, text });
    expect(scoreTranscript(truth, [line("1", 0, "报价单谁来改，我来。"), line("2", 4_000, "明天中午之前发。")]))
      .toMatchObject({ shortWrong: 1, longRight: 2 });
    expect(scoreTranscript(truth, [line("1", 0, "报价单谁来改"), line("unsure", 3_100, "我来"), line("2", 4_000, "明天中午之前发")]))
      .toMatchObject({ shortWrong: 0, shortUnsure: 1, longRight: 2 });
  });
});
