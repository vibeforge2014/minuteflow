import { describe, expect, it } from "vitest";
import { advanceLiveItems, isCorrection, numbersIn, syncLiveItems, textSimilarity, type LiveItem } from "../src/lib/live-revisions";

const texts = (items: readonly LiveItem[]) => items.map((item) => [item.text, item.change, item.corrections]);
const start = (...items: string[]) => advanceLiveItems(null, items.map((text) => ({ text })));

describe("改口的判断", () => {
  it("数字不论写法，按数值比较", () => {
    expect([...numbersIn("三月二十四号发布，预算五十万")]).toEqual([3, 24, 500_000]);
    expect([...numbersIn("3月24日发布，预算 50 万")]).toEqual([3, 24, 500_000]);
    expect([...numbersIn("先放百分之十，一百零五人参加，两千三")]).toEqual([10, 105, 2003]);
    expect([...numbersIn("统一口径，周三再看一下")]).toEqual([]);
  });

  it.each([
    ["发布时间定在三月十号", "发布时间改为3月24日"],
    ["推广预算八十万", "推广预算 60 万"],
    ["采用 A 方案", "采用 B 方案"],
    ["周三交付初稿", "周五交付初稿"],
    ["今年做海外版", "今年不做海外版"],
    ["由张伟负责验收", "由李娜负责验收"]
  ])("「%s」→「%s」算更正", (before, after) => {
    expect(isCorrection(before, after, ["张伟", "李娜"])).toBe(true);
  });

  it.each([
    ["预算五十万", "推广预算定为50万元"],
    ["确认采用 A 方案", "决定采用 A 方案"],
    ["下周发布", "下周发布，由张伟负责，预算 20 万"],
    ["张伟负责验收", "验收由张伟负责，李娜配合"],
    ["体验不错，准备推广", "体验良好，准备推广"]
  ])("「%s」→「%s」只是换个说法", (before, after) => {
    expect(isCorrection(before, after, ["张伟", "李娜"])).toBe(false);
  });
});

describe("实时总结的条目身份", () => {
  it("首次显示全部静止；之后只有真正新增的才入场", () => {
    const first = start("发布时间定在三月十号", "推广预算八十万");
    expect(texts(first).map((item) => item[1])).toEqual(["none", "none"]);
    const second = advanceLiveItems(first, [{ text: "发布时间定在三月十号" }, { text: "客服需要补两个人" }, { text: "推广预算八十万" }]);
    expect(second.map((item) => item.change)).toEqual(["none", "added", "none"]);
    expect([second[0].id, second[2].id]).toEqual([first[0].id, first[1].id]);
  });

  it("改口保留身份并记下旧说法，连续改两次都留着", () => {
    const first = start("发布时间定在三月十号");
    const second = advanceLiveItems(first, [{ text: "发布时间改为3月24日" }]);
    expect(second[0]).toMatchObject({ id: first[0].id, change: "revised", replaced: "发布时间定在三月十号", corrections: ["发布时间定在三月十号"] });
    const third = advanceLiveItems(second, [{ text: "发布时间改为3月28日" }]);
    expect(third[0].corrections).toEqual(["发布时间改为3月24日", "发布时间定在三月十号"]);
  });

  it.each([
    ["定价先按三百九十九", "定价改为四百二十九"],
    ["灰度先放百分之五", "灰度改到 10%"],
    ["周三交付初稿", "初稿改到周五交付"],
    ["由张伟负责验收", "验收改由李娜负责"]
  ])("「%s」→「%s」认得出是同一条", (before, after) => {
    const [item] = advanceLiveItems(start(before), [{ text: after }], { names: ["张伟", "李娜"] });
    expect(item).toMatchObject({ change: "revised", corrections: [before] });
  });

  it("主题不同的两条不会因为句式相近配到一起", () => {
    const first = start("客服需要补两个人", "包装厂档期留到三月");
    const second = advanceLiveItems(first, [{ text: "市场需要出一版海报" }, { text: "渠道返点按百分之二十五" }]);
    expect(second.map((item) => item.change)).toEqual(["added", "added"]);
  });

  it("换个说法不留「已更正」，但沿用已有的更正记录", () => {
    const revised = advanceLiveItems(start("推广预算八十万"), [{ text: "推广预算六十万" }]);
    const reworded = advanceLiveItems(revised, [{ text: "推广预算定为60万元" }]);
    expect(reworded[0]).toMatchObject({ change: "revised", corrections: ["推广预算八十万"] });
  });

  it("负责人换了也算更正，题目没变就不重播文字", () => {
    const first = advanceLiveItems(null, [{ text: "整理接口文档", detail: "张伟 · 周五" }]);
    const second = advanceLiveItems(first, [{ text: "整理接口文档", detail: "李娜 · 周五" }], { names: ["张伟", "李娜"] });
    expect(second[0]).toMatchObject({ corrections: ["整理接口文档（张伟 · 周五）"], replaced: undefined });
    const filled = advanceLiveItems(advanceLiveItems(null, [{ text: "整理接口文档" }]), [{ text: "整理接口文档", detail: "张伟" }], { names: ["张伟"] });
    expect(filled[0].corrections).toEqual([]);
  });

  it("同一处证据的两句话更容易认成同一条；不相干的不硬配", () => {
    const first = advanceLiveItems(null, [{ text: "灰度先放百分之五", ms: 60_000 }]);
    expect(textSimilarity("灰度先放百分之五", "第一批灰度用户放开10%")).toBeLessThan(0.42);
    expect(advanceLiveItems(first, [{ text: "第一批灰度用户放开10%", ms: 90_000 }])[0].change).toBe("added");
    expect(advanceLiveItems(first, [{ text: "第一批灰度用户放开10%", ms: 60_000 }])[0]).toMatchObject({ id: first[0].id, corrections: ["灰度先放百分之五"] });
    expect(advanceLiveItems(first, [{ text: "场地费由市场部承担", ms: 60_000 }])[0].change).toBe("added");
  });

  it("只有数字不同的几条并列时，没变的先对上自己", () => {
    const first = start("一组预算五十万", "二组预算八十万");
    const second = advanceLiveItems(first, [{ text: "二组预算八十万" }, { text: "一组预算六十万" }]);
    expect(second.map((item) => [item.id, item.corrections])).toEqual([[first[1].id, []], [first[0].id, ["一组预算五十万"]]]);
  });

  it("内容没变时返回原对象；手动编辑按位置跟上，不算改口", () => {
    const first = start("推广预算八十万");
    expect(advanceLiveItems(first, [{ text: "推广预算八十万" }])).toBe(first);
    const edited = syncLiveItems(first, [{ text: "推广预算九十万" }, { text: "新加一条" }]);
    expect(texts(edited)).toEqual([["推广预算九十万", "none", []], ["新加一条", "none", []]]);
    expect(edited[0].id).toBe(first[0].id);
  });
});
