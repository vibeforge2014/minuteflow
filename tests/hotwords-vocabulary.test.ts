/**
 * 词汇记忆喂回识别链路的入口：学到的词排在用户手填术语之后，误听写法变成确定替换。
 */
import { describe, expect, it } from "vitest";
import { extractMeetingVocabulary } from "../electron/services/hotwords.mjs";

describe("extractMeetingVocabulary", () => {
  it("学到的词进热词，排在手填术语之后、参会人之前", () => {
    const { hotwords } = extractMeetingVocabulary({
      title: "周会",
      participants: ["李娜"],
      globalGlossary: ["MinuteFlow"],
      learnedGlossary: ["王磊 = 王雷、王蕾", "DeepSeek"],
      autoDetectDomains: false
    });
    expect(hotwords.slice(0, 4)).toEqual(["MinuteFlow", "王磊", "DeepSeek", "李娜"]);
  });

  it("手填别名和学到的误听都成为确定替换，内置领域词库的别名不算", () => {
    const { aliases } = extractMeetingVocabulary({
      title: "模型选型",
      globalGlossary: ["MinuteFlow = 密尼特弗洛"],
      learnedGlossary: ["王磊 = 王雷、王蕾"],
      selectedDomains: ["ai"]
    });
    expect(aliases).toEqual(expect.arrayContaining([
      { from: "密尼特弗洛", to: "MinuteFlow" },
      { from: "王雷", to: "王磊" },
      { from: "王蕾", to: "王磊" }
    ]));
    expect(aliases).toHaveLength(3);
  });

  it("没有学到的词时与原来的热词一致", () => {
    const options = { title: "Q3 复盘", globalGlossary: ["SKU"], autoDetectDomains: false };
    expect(extractMeetingVocabulary(options)).toEqual({ hotwords: ["SKU", "Q3"], aliases: [] });
  });
});
