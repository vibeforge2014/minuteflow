/** 按人看的待办和发给他的话：写的都在纪要里，没定的不写成定了。 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messageForGroup, messageForPerson, messageSubject, ownersOf, peopleWithTodos, todosOf } from "../shared/follow-ups.mjs";
import type { ActionItem, Meeting } from "../src/types";

const action = (title: string, owner: string, dueDate = "待确认", extra: Partial<ActionItem> = {}): ActionItem =>
  ({ id: title, title, owner, dueDate, status: "todo", done: false, ...extra });
const meeting = (title: string, actionItems: ActionItem[], extra: { openQuestions?: string[]; questionEvidence?: object[]; transcript?: [string, string][]; scheduledAt?: string } = {}) => ({
  id: title, title, scheduledAt: extra.scheduledAt ?? "2026-12-23T10:00:00",
  transcript: (extra.transcript ?? []).map(([speakerName, text], index) => ({ id: `s${index}`, speakerId: speakerName, speakerName, text, startMs: index * 1_000, endMs: index * 1_000 + 900, status: "final", track: "microphone" })),
  summary: { actionItems, openQuestions: extra.openQuestions ?? [], questionEvidence: extra.questionEvidence }
}) as unknown as Meeting;

const opening = meeting("新店开业筹备会", [
  action("订购保温杯 100 个。", "方琪", "12月25日前", { evidenceSegmentIds: ["s0"] }),
  action("重做门口招牌", "罗敏", "待确认", { evidenceSegmentIds: ["s1"] }),
  action("检查后厨排烟管道", "待确认"),
  action("搬桌椅", "方琪、罗敏", "周五"),
  action("签停车场合同", "方琪", "上周五", { done: true, status: "done" })
], {
  openQuestions: ["试营业要不要做", "员工宿舍租在哪？"],
  questionEvidence: [{ text: "员工宿舍租在哪？", segmentId: "s2" }],
  transcript: [["方琪", "好，保温杯我来订，二十五号之前下单。"], ["沈岚", "对，这个要重做，罗敏你盯一下。"], ["沈岚", "罗敏，员工宿舍租在哪？"]]
});

describe("按人看没做完的事", () => {
  it("一条可以有几个人；没人认领的不算任何人的", () => {
    expect(ownersOf({ owner: "王敏、陈涛" })).toEqual(["王敏", "陈涛"]);
    expect(ownersOf({ owner: "待确认" })).toEqual([]);
    expect(ownersOf({ owner: "发言人2、我" })).toEqual(["我"]);
    expect(peopleWithTodos([opening, meeting("周会", [action("写周报", "我"), action("改方案", "罗敏")])])).toEqual([
      { name: "我", count: 1 }, { name: "罗敏", count: 3 }, { name: "方琪", count: 2 }
    ]);
  });

  it("全部的范围与 iOS 一致：按会议分组，去掉做完的，保持原来的顺序", () => {
    const entries = todosOf([opening, meeting("空会", [])]);
    expect(entries).toHaveLength(1);
    expect(entries[0].actions.map((item) => item.title)).toEqual(["订购保温杯 100 个。", "重做门口招牌", "检查后厨排烟管道", "搬桌椅"]);
    expect(todosOf([opening], "方琪", new Set(["签停车场合同"]))[0].actions).toHaveLength(3);
    expect(todosOf([opening], "")[0].actions.map((item) => item.title)).toEqual(["检查后厨排烟管道"]);
  });

  it("问他还没回答的也在他名下，他自己问的不算", () => {
    expect(todosOf([opening], "罗敏")[0].questions).toEqual(["员工宿舍租在哪？"]);
    expect(todosOf([opening], "沈岚")).toEqual([]);
  });
});

describe("发给他的话", () => {
  it("写清答应了什么、什么时候要、会上原话；没定的写成想确认", () => {
    expect(messageForPerson(todosOf([opening], "罗敏"), "罗敏")).toBe(`罗敏，你好：

「新店开业筹备会」（12月23日）上，由你跟进的事：
1. 重做门口招牌
   会上原话（沈岚）：「对，这个要重做，罗敏你盯一下。」
2. 搬桌椅，周五（和方琪一起）

想跟你确认：
- 「重做门口招牌」什么时候能完成？
- 员工宿舍租在哪？
`);
    expect(messageForPerson(todosOf([opening], "方琪"), "方琪")).toContain("1. 订购保温杯 100 个，12月25日前\n   会上原话：「好，保温杯我来订，二十五号之前下单。」");
    expect(messageForPerson(todosOf([opening], "方琪"), "方琪", { quotes: false })).not.toContain("原话");
  });

  it("只有问题没有任务时不说「由你跟进」；几场会分开写", () => {
    const asked = meeting("周会", [], { openQuestions: ["陈涛的固件什么时候好"], scheduledAt: "2026-12-20T10:00:00" });
    expect(messageForPerson(todosOf([asked], "陈涛"), "陈涛")).toBe("陈涛，你好：\n\n「周会」（12月20日）上还没定，想跟你确认：\n- 陈涛的固件什么时候好？\n");
    const both = todosOf([opening, meeting("月会", [action("交总结", "方琪", "月底")])], "方琪");
    expect(messageForPerson(both, "方琪").match(/由你跟进的事/g)).toHaveLength(2);
    expect(messageSubject(both)).toBe("会后跟进");
    expect(messageSubject(both.slice(0, 1))).toBe("「新店开业筹备会」会后跟进");
  });

  it("群里那份按人列出，没人认领、没有期限的单独列", () => {
    expect(messageForGroup(opening)).toBe(`「新店开业筹备会」（12月23日）会后要做的事：

方琪
- 订购保温杯 100 个，12月25日前

罗敏
- 重做门口招牌

方琪、罗敏
- 搬桌椅，周五

还没定的：
- 重做门口招牌：什么时候完成？
- 检查后厨排烟管道：谁来做、什么时候完成？
- 试营业要不要做？
- 员工宿舍租在哪？
`);
  });
});

/** 计划里的验收：10 场会逐条对照，内容与纪要完全一致，「待确认」没有写成确定的事。 */
describe("逐场对照评测用的会", () => {
  const { cases } = JSON.parse(readFileSync("eval/summary/long.json", "utf8"));
  const { cases: live } = JSON.parse(readFileSync("eval/live/cases.json", "utf8"));
  const { cases: series } = JSON.parse(readFileSync("eval/summary/series.json", "utf8"));
  const meetings: Meeting[] = [
    ...cases.map((item: { title: string; gold: { actionItems: { all: string[][]; owners: string[]; due?: string[] }[] } }) =>
      meeting(item.title, item.gold.actionItems.map((gold) => action(gold.all.map((words) => words[0]).join(""), gold.owners[0], gold.due?.[0])))),
    ...live.map((item: { id: string; actions: { all: string[][]; who?: string; due: number | string | null }[] }) =>
      meeting(item.id, item.actions.map((gold) => action(gold.all.map((words) => words[0]).join(""), gold.who ?? "待确认", typeof gold.due === "number" ? "周五" : "待确认")))),
    ...series.map((item: { previous: { title: string; actionItems: ActionItem[]; openQuestions?: string[] } }) =>
      meeting(item.previous.title, item.previous.actionItems.map((entry) => action(entry.title, entry.owner, entry.dueDate)), { openQuestions: item.previous.openQuestions }))
  ];

  it("十场都对得上", () => {
    expect(meetings.length).toBeGreaterThanOrEqual(10);
    for (const item of meetings) {
      const settled = messageForGroup(item).split("还没定的：")[0];
      for (const entry of item.summary.actionItems) {
        const title = entry.title.replace(/[。，；]+$/, "");
        const owners = ownersOf(entry);
        expect(settled.includes(title), `${item.title}：${title}`).toBe(owners.length > 0);
        for (const owner of owners) {
          const message = messageForPerson(todosOf([item], owner), owner, { quotes: false });
          expect(message).toContain(title);
          // 每一行都来自纪要，没有别人的事。
          for (const other of item.summary.actionItems) if (!ownersOf(other).includes(owner)) expect(message.includes(other.title)).toBe(false);
        }
      }
      expect(messageForGroup(item)).not.toContain("待确认");
    }
  });
});
