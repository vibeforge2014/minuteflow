import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aggregateSummaryScores, matchesGold, scoreSummary } from "../electron/services/summary-eval.mjs";

const transcript = [
  { speakerName: "发言人 D", text: "第四季度我们不建议再增加抖音的预算，而是把五十万转到小红书和B站。" },
  { speakerName: "发言人 B", text: "同意。另外请李娜在下周五之前给出详细的 ROI 测算。" },
  { speakerName: "发言人 B", text: "可以考虑以后自建投放平台。" }
];
const gold = {
  decisions: [{ all: [["小红书"], ["B站"], ["50万"]] }],
  notDecisions: [{ all: [["自建"]] }],
  actionItems: [{ all: [["ROI"]], owners: ["李娜"], due: ["下周五"] }],
  numbers: [["50万"], ["45%"]]
};

describe("纪要评测打分", () => {
  it("关键词比较不受中文数字、全半角和大小写影响", () => {
    expect(matchesGold("把五十万预算转到小红书和 b站", gold.decisions[0])).toBe(true);
    expect(matchesGold("把预算转到小红书", gold.decisions[0])).toBe(false);
  });

  it("写对的纪要拿满分", () => {
    const score = scoreSummary({
      decisions: [{ text: "Q4 把 50 万预算从抖音转到小红书和 B站", evidenceSegmentId: "seg-1" }],
      actionItems: [{ id: "a1", title: "给出详细 ROI 测算", owner: "李娜", dueDate: "下周五之前", status: "todo" }],
      keyPoints: ["抖音投放占比 45%"]
    }, gold, transcript);
    expect(score).toMatchObject({
      decisionRecall: 1, falseDecisions: 0, actionRecall: 1, ownerAccuracy: 1, dueAccuracy: 1, inventedOwners: 0, numberRecall: 1
    });
  });

  it("把建议写成决定、编造负责人、漏掉数字都会被记下来", () => {
    const score = scoreSummary({
      decisions: ["自建投放平台"],
      actionItems: [{ title: "给出 ROI 测算", owner: "王芳", dueDate: "本周三" }],
      keyPoints: []
    }, gold, transcript);
    expect(score.decisionRecall).toBe(0);
    expect(score.falseDecisions).toBe(1);
    expect(score.actionRecall).toBe(1);
    expect(score.ownerAccuracy).toBe(0);
    expect(score.dueAccuracy).toBe(0);
    expect(score.inventedOwners).toBe(1);
    expect(score.numberRecall).toBe(0);
  });

  it("负责人写「待确认」不算编造；标准答案要求待确认时填了人名算错", () => {
    const pending = { actionItems: [{ all: [["回滚"]], owners: ["王磊"], due: ["待确认"] }] };
    const source = [{ speakerName: "发言人 E", text: "由王磊负责补齐回滚演练。" }];
    const good = scoreSummary({ actionItems: [{ title: "补齐回滚演练", owner: "王磊", dueDate: "待确认" }] }, pending, source);
    expect(good).toMatchObject({ ownerAccuracy: 1, dueAccuracy: 1, inventedOwners: 0 });
    const guessed = scoreSummary({ actionItems: [{ title: "补齐回滚演练", owner: "待确认", dueDate: "本周五" }] }, pending, source);
    expect(guessed).toMatchObject({ ownerAccuracy: 0, dueAccuracy: 0, inventedOwners: 0 });
  });

  it("撤回的任务、已答复的问题、更正前的数字和听错的人名算过时信息", () => {
    const stale = {
      notActions: [{ all: [["包装厂"]] }], resolvedQuestions: [{ all: [["电池"]] }], staleNumbers: [["620万"]], names: [{ wrong: "周民", right: "周敏" }]
    };
    expect(scoreSummary({
      actionItems: [{ title: "联系包装厂", owner: "周民" }], openQuestions: ["电池容量是多少"], keyPoints: ["完成六百二十万"]
    }, stale, transcript)).toMatchObject({ staleItems: 4, staleChecks: 4 });
    expect(scoreSummary({ keyPoints: ["完成 680 万"] }, stale, transcript).staleItems).toBe(0);
  });

  it("「一月十号」与「1月10日」的写法都能对上，none 排除否定说法", () => {
    expect(matchesGold("一月十号之前签合同", { all: [["1月10"]] })).toBe(true);
    const sharding = { all: [["分库分表"]], none: [["不做"]] };
    expect(matchesGold("采用分库分表", sharding)).toBe(true);
    expect(matchesGold("不做分库分表", sharding)).toBe(false);
  });

  it("汇总按条目数加权", () => {
    const total = aggregateSummaryScores([
      scoreSummary({ decisions: ["把 50 万转到小红书和B站"] }, { decisions: gold.decisions }, transcript),
      scoreSummary({ decisions: [] }, { decisions: [gold.decisions[0], gold.decisions[0], gold.decisions[0]] }, transcript)
    ]);
    expect(total.decisionRecall).toBe(0.25);
    expect(total.actionRecall).toBeNull();
  });

  it("每个标准答案都对应一场冒烟用例，且关键词确实出现在原文里", () => {
    const smoke = JSON.parse(readFileSync("eval/asr/smoke/cases.json", "utf8"));
    const answers = JSON.parse(readFileSync("eval/summary/gold.json", "utf8")).cases;
    for (const [id, answer] of Object.entries<any>(answers)) {
      const source = smoke.cases.find((item: any) => item.id === id);
      expect(source, id).toBeTruthy();
      const text = source.lines.map(([, line]: [string, string]) => line).join("");
      for (const alternatives of answer.numbers) {
        expect(matchesGold(text, { all: [alternatives] }), `${id} ${alternatives}`).toBe(true);
      }
    }
  });
});
