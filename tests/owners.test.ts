/** 谁答应的：负责人要么自己答应过，要么被点了名；对不上的改回「待确认」。 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkOwners, takesItOn } from "../electron/services/owners.mjs";
import type { TranscriptSegment } from "../src/types";

type Line = [string, string];
const speakerIds = new Map<string, string>();
const segments = (lines: Line[], track: "microphone" | "system" = "microphone") => lines.map(([speakerName, text], index) => {
  if (!speakerIds.has(speakerName)) speakerIds.set(speakerName, speakerName === "不确定" ? "unsure" : `id-${speakerName}`);
  return { id: `s${index}`, speakerId: speakerIds.get(speakerName)!, speakerName, text, startMs: index * 1_000, endMs: index * 1_000 + 900, status: "final", track } as TranscriptSegment;
});
const check = (lines: Line[], owner: string, evidence: number[], context: { previous?: object[]; written?: string } = {}, title = "整理报价单") =>
  checkOwners([{ id: "a", title, owner, dueDate: "待确认", evidenceSegmentIds: evidence.map((index) => `s${index}`) }], { transcript: segments(lines), ...context })[0];

describe("听不听得出是答应", () => {
  const says = (text: string) => takesItOn({ speakerId: "a", text });

  it.each(["我来。", "我来吧，周五给大家。", "这个我负责。", "渠道那边我去说。", "我一月十五号之前出新版本。", "交给我。", "这块归我。", "周五前给你。",
    "我会先让实验室预检一遍再送。", "我明天下午把合同发过去。", "我跟法务确认一下条款再回复。", "那我一月底之后开始跑全量对账。", "I'll send the draft tomorrow.", "我们这边来出方案。"])("答应：%s", (text) => {
    expect(says(text)).toBe(true);
  });

  it.each(["我想想。", "我看看吧。", "我再考虑一下。", "要不我来？", "要不要我约一下？", "我来不了。", "我来说一下进度。", "我上周已经发过了。", "我觉得可以改。",
    "我做的那版在群里。", "我不确定。", "我建议三百九十九。", "如果我来做，得加两个人。", "那次我印象很深。", "时间有点紧，我尽量。", "我更正一下，是六百八十万。",
    "周五之前给我。", "陈涛你来写。", "我补充一点。", "我理解的是这样。", "我发现一个问题。"])("没答应：%s", (text) => {
    expect(says(text)).toBe(false);
  });

  it("被派到时应一声也算；接着说别的事不算，同一个人自问自答不算", () => {
    const ask = { speakerId: "a", text: "你周五前把报价单整理出来。" };
    expect(takesItOn({ speakerId: "b", text: "好，没问题。" }, ask)).toBe(true);
    expect(takesItOn({ speakerId: "b", text: "好的，我想想。" }, ask)).toBe(false);
    expect(takesItOn({ speakerId: "b", text: "明白，头部那家占我们收入百分之四十一，议价能力确实弱。" }, ask)).toBe(false);
    expect(takesItOn({ speakerId: "a", text: "好。" }, ask)).toBe(false);
    expect(takesItOn({ speakerId: "b", text: "好。" }, { speakerId: "a", text: "那今天就到这儿。" })).toBe(false);
  });
});

describe("负责人对照原话", () => {
  const lines: Line[] = [
    ["王敏", "报价单谁来整理？"], ["陈涛", "我来，周五前发群里。"], ["发言人3", "合同那边我去跟。"], ["不确定", "我负责订会议室。"],
    ["王敏", "李雷，样机你周三之前寄出去。"], ["赵倩", "嗯。"], ["王敏", "下一项。"], ["赵倩", "上个月的数据涨了两成。"], ["王敏", "挺好。"], ["赵倩", "继续保持。"]
  ];

  it("自己答应的：记下是哪位发言人", () => {
    expect(check(lines, "陈涛", [1])).toMatchObject({ owner: "陈涛", ownerSpeakerId: "id-陈涛" });
    // 证据只引了提问那句，答应的话就在下一句。
    expect(check(lines, "陈涛", [0])).toMatchObject({ owner: "陈涛", ownerSpeakerId: "id-陈涛" });
  });

  it("还没有名字、没听出是谁：写「待确认」，但记住是谁说的", () => {
    expect(check(lines, "发言人3", [2])).toMatchObject({ owner: "待确认", ownerSpeakerId: "id-发言人3" });
    expect(check(lines, "不确定", [3])).toMatchObject({ owner: "待确认", ownerSpeakerId: "unsure" });
  });

  it("被点名的：认名字，不跟着发言人改名", () => {
    const item = check(lines, "李雷", [4]);
    expect(item.owner).toBe("李雷");
    expect(item).not.toHaveProperty("ownerSpeakerId");
  });

  it("只是汇报、提到或者凭空写的人，改回「待确认」", () => {
    expect(check(lines, "赵倩", [7]).owner).toBe("待确认");
    expect(check(lines, "周杰", [1]).owner).toBe("待确认");
    expect(check(lines, "赵倩", []).owner).toBe("待确认");
    expect(check([["王敏", "我去跟陈涛确认一下交期。"]], "陈涛", [0]).owner).toBe("待确认");
    expect(check([["王敏", "我去跟陈涛确认一下交期。"]], "王敏", [0]).owner).toBe("王敏");
  });

  it("名字的同音字和会上的叫法都认", () => {
    expect(check([["王敏", "汪民，你把样机寄了。"]], "王民", [0]).owner).toBe("王民");
    for (const called of ["小王", "王总", "敏姐", "老王"]) expect(check([["陈涛", `${called}你跟一下供应商。`]], "王敏", [0]).owner, called).toBe("王敏");
    expect(check([["陈涛", "设计那边下周出稿。"]], "设计组", [0]).owner).toBe("设计组");
    expect(check([["陈涛", "Please ask Alex to draft it."]], "alex", [0]).owner).toBe("alex");
  });

  it("几个人一起的，留下查得到的", () => {
    expect(check([["王敏", "陈涛和李雷，你们把方案写出来。"]], "陈涛、李雷", [0]).owner).toBe("陈涛、李雷");
    expect(check([["王敏", "陈涛你把方案写出来。"]], "陈涛和李雷", [0]).owner).toBe("陈涛");
  });

  it("线上会议里的「我」就是用本机的人；线下的「我」还没分清是谁", () => {
    const item = { id: "a", title: "整理报价单", owner: "我", dueDate: "待确认", evidenceSegmentIds: ["s0"] };
    const mine = segments([["我", "我来整理。"]]);
    const remote = { ...segments([["远端发言人", "好的。"]], "system")[0], id: "r" };
    expect(checkOwners([item], { transcript: [...mine, remote] })[0]).toMatchObject({ owner: "我", ownerSpeakerId: "id-我" });
    expect(checkOwners([item], { transcript: mine })[0]).toMatchObject({ owner: "待确认", ownerSpeakerId: "id-我" });
  });

  it("用户手写的、画面上写着的算依据；上一版核对过的同一件事沿用", () => {
    expect(check(lines, "周杰", [1], { written: "周杰负责报价" }).owner).toBe("周杰");
    const previous = [{ title: "整理报价单", owner: "周杰", ownerSpeakerId: "id-周杰" }];
    expect(check(lines, "周杰", [], { previous })).toMatchObject({ owner: "周杰", ownerSpeakerId: "id-周杰" });
    expect(check(lines, "待确认", [], { previous: [{ title: "整理报价单", owner: "待确认", ownerSpeakerId: "voice-3" }] })).toMatchObject({ owner: "待确认", ownerSpeakerId: "voice-3" });
    expect(check(lines, "陈涛", [1], { previous }).owner).toBe("陈涛");
  });
});

describe("放进评测用的整场会", () => {
  const { cases } = JSON.parse(readFileSync("eval/summary/long.json", "utf8")) as { cases: { id: string; participants: string[]; lines: Line[] }[] };
  /** 自己答应下来的事：在哪场会、哪句话。 */
  const OWN_WORDS: [string, string][] = [
    ["何俊", "渠道那边我去说"], ["陈涛", "我一月十五号之前出新版本"], ["周敏", "我会先让实验室预检一遍再送"], ["刘倩", "好，我来做"],
    ["罗成", "我来写，一月底给你"], ["唐宁", "那我一月底之后开始跑全量对账"], ["蒋薇", "我去吧，争取打个折"]
  ];
  const found = OWN_WORDS.map(([name, words]) => {
    const meeting = cases.find((item) => item.lines.some(([speaker, text]) => speaker === name && text.includes(words)))!;
    return { name, words, meeting, index: meeting.lines.findIndex(([, text]) => text.includes(words)) };
  });

  it("靠谁在说认出来的负责人全部留下", () => {
    for (const { name, words, meeting, index } of found) {
      expect(check(meeting.lines, name, [index]), words).toMatchObject({ owner: name, ownerSpeakerId: `id-${name}` });
    }
  });

  it("安到别人头上的，除非那几句里点了他的名，都改回「待确认」", () => {
    let wrong = 0;
    for (const { name, meeting, index } of found) {
      const around = meeting.lines.slice(Math.max(0, index - 2), index + 3);
      for (const other of meeting.participants.filter((person) => person !== name)) {
        if (around.some(([speaker, text]) => text.includes(other) || (speaker === other && takesItOn({ speakerId: other, text })))) continue;
        if (check(meeting.lines, other, [index]).owner !== "待确认") wrong += 1;
      }
    }
    expect(wrong).toBe(0);
  });
});
