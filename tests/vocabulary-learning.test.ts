/**
 * 词汇记忆学习规则单测：核心承诺是「宁可少学也不乱学」——
 * 学到的词会在同主题后续会议里直接改写识别结果，所以改意思、改语法、整句重写都不能记。
 */
import { describe, expect, it } from "vitest";
import {
  LEARN_THRESHOLD,
  applyObservations,
  extractCorrectionPairs,
  qualifyCorrection,
  vocabularyToGlossary
} from "../electron/services/vocabulary-learning.mjs";

const learn = (before: string, after: string, knownTerms: string[] = []) =>
  extractCorrectionPairs(before, after, { knownTerms }).map(qualifyCorrection);

describe("extractCorrectionPairs", () => {
  it("只改了一个字的人名带出整个名字", () => {
    expect(extractCorrectionPairs("先请张三风同步一下进度", "先请张三丰同步一下进度"))
      .toEqual([{ wrong: "张三风", right: "张三丰" }]);
    expect(extractCorrectionPairs("这周王雷负责灰度发布", "这周王磊负责灰度发布"))
      .toEqual([{ wrong: "王雷", right: "王磊" }]);
  });

  it("被分词器切成单字的术语并回一个词，一次修改里的多处各自成对", () => {
    expect(extractCorrectionPairs("用飞书秒记记录冷练仓储的温空碳头", "用飞书妙记记录冷链仓储的温控探头")).toEqual([
      { wrong: "飞书秒记", right: "飞书妙记" },
      { wrong: "冷练仓储", right: "冷链仓储" },
      { wrong: "温空碳头", right: "温控探头" }
    ]);
  });

  it("分词器认得的词不向两边多带字", () => {
    expect(extractCorrectionPairs("华东区宿州的客户", "华东区苏州的客户")).toEqual([{ wrong: "宿州", right: "苏州" }]);
  });

  it("已知的人名和术语优先决定词的边界", () => {
    expect(extractCorrectionPairs("周欧阳小名来了", "周欧阳晓明来了", { knownTerms: ["欧阳晓明"] }))
      .toEqual([{ wrong: "欧阳小名", right: "欧阳晓明" }]);
  });

  it("英文按整词比对，被拆开的多词术语并成一处", () => {
    expect(extractCorrectionPairs("模型用 deep seek 和 wisper", "模型用 DeepSeek 和 Whisper")).toEqual([
      { wrong: "deep seek", right: "DeepSeek" },
      { wrong: "wisper", right: "Whisper" }
    ]);
    expect(extractCorrectionPairs("git hub actions 的 runner 挂了", "GitHub Actions 的 runner 挂了"))
      .toEqual([{ wrong: "git hub actions", right: "GitHub Actions" }]);
  });

  it("增删内容、整句改写、没有改动都不产生词对", () => {
    expect(extractCorrectionPairs("我们明天上线", "我们明天上午上线")).toEqual([]);
    expect(extractCorrectionPairs("我们明天上午上线", "我们明天上线")).toEqual([]);
    expect(extractCorrectionPairs("这个方案我觉得不太行，需要重新评估成本", "方案整体可行，但成本要重新算，下周给结论")).toEqual([]);
    expect(extractCorrectionPairs("一样的文字", "一样的文字")).toEqual([]);
  });

  it("只动了助词、代词的修改不产生词对", () => {
    expect(extractCorrectionPairs("效果好的多", "效果好得多")).toEqual([]);
    expect(extractCorrectionPairs("他负责这块", "她负责这块")).toEqual([]);
  });
});

describe("qualifyCorrection", () => {
  it("读音相近的中文改法记下误听写法", () => {
    expect(qualifyCorrection({ wrong: "生文", right: "声纹" })).toEqual({ term: "声纹", wrong: "生文" });
    expect(qualifyCorrection({ wrong: "黎明", right: "李明" })).toEqual({ term: "李明", wrong: "黎明" });
  });

  it("改了意思的中文改法不记：日常词、长短不一、像一句话的", () => {
    expect(qualifyCorrection({ wrong: "明天", right: "后天" })).toBeNull();
    expect(qualifyCorrection({ wrong: "下周", right: "本周" })).toBeNull();
    expect(qualifyCorrection({ wrong: "第三季度", right: "年度" })).toBeNull();
    expect(learn("他说明天再看", "她说后天再看")).toEqual([null]);
  });

  it("听得很偏的中文专名只记词，不记误听（照改会改坏别处）", () => {
    expect(qualifyCorrection({ wrong: "有一", right: "抖音" })).toEqual({ term: "抖音", wrong: "" });
    expect(qualifyCorrection({ wrong: "您要", right: "李娜" })).toEqual({ term: "李娜", wrong: "" });
    expect(qualifyCorrection({ wrong: "种练插除", right: "冷链仓储" })).toEqual({ term: "冷链仓储", wrong: "" });
    expect(learn("两家客户因为私有或部署的报价太高", "两家客户因为私有化部署的报价太高")).toEqual([{ term: "私有化", wrong: "" }]);
  });

  it("跨文字的误听：一看就不是正常词的才照改", () => {
    expect(qualifyCorrection({ wrong: "密尼特弗洛", right: "MinuteFlow" })).toEqual({ term: "MinuteFlow", wrong: "密尼特弗洛" });
    expect(qualifyCorrection({ wrong: "万维网RTC", right: "WebRTC" })).toEqual({ term: "WebRTC", wrong: "万维网RTC" });
    expect(qualifyCorrection({ wrong: "P零", right: "P0" })).toEqual({ term: "P0", wrong: "P零" });
    // 本身是正常的词，或太短容易撞上别的内容：只记词。
    expect(qualifyCorrection({ wrong: "西岸", right: "CI" })).toEqual({ term: "CI", wrong: "" });
    expect(qualifyCorrection({ wrong: "交易", right: "ROI" })).toEqual({ term: "ROI", wrong: "" });
    expect(qualifyCorrection({ wrong: "必站", right: "B站" })).toEqual({ term: "B站", wrong: "" });
    expect(qualifyCorrection({ wrong: "21", right: "TestFlight" })).toEqual({ term: "TestFlight", wrong: "" });
  });

  it("英文误听只差一两个字母才照改", () => {
    expect(qualifyCorrection({ wrong: "Periformer", right: "Paraformer" })).toEqual({ term: "Paraformer", wrong: "Periformer" });
    expect(qualifyCorrection({ wrong: "ROID", right: "ROI" })).toEqual({ term: "ROI", wrong: "ROID" });
    expect(qualifyCorrection({ wrong: "Test Freak", right: "TestFlight" })).toEqual({ term: "TestFlight", wrong: "" });
    expect(qualifyCorrection({ wrong: "Beat Who Bastions", right: "GitHub Actions" })).toEqual({ term: "GitHub Actions", wrong: "" });
    expect(qualifyCorrection({ wrong: "School", right: "SKU" })).toEqual({ term: "SKU", wrong: "" });
    expect(qualifyCorrection({ wrong: "peaceful teams", right: "GitHub Actions" })).toEqual({ term: "GitHub Actions", wrong: "" });
  });

  it("只差大小写和空格的写法不占误听词条（热词归位本来就会处理）", () => {
    expect(qualifyCorrection({ wrong: "deep seek", right: "DeepSeek" })).toEqual({ term: "DeepSeek", wrong: "" });
  });

  it("小写普通英文词、日常词、带标点的长句、占位名不记", () => {
    expect(qualifyCorrection({ wrong: "their", right: "there" })).toBeNull();
    expect(qualifyCorrection({ wrong: "名天", right: "明天" })).toBeNull();
    expect(qualifyCorrection({ wrong: "好的，我们开始", right: "好，我们现在开始" })).toBeNull();
    expect(qualifyCorrection({ right: "发言人 2" })).toBeNull();
    expect(qualifyCorrection({ right: "我" })).toBeNull();
  });

  it("误听写法是日常词时只记标准写法，不记误听", () => {
    expect(qualifyCorrection({ wrong: "这样", right: "MinuteFlow" })).toEqual({ term: "MinuteFlow", wrong: "" });
  });

  it("发言人姓名只记词本身", () => {
    expect(qualifyCorrection({ right: " 王磊 " })).toEqual({ term: "王磊", wrong: "" });
    expect(qualifyCorrection({ right: "Alice Chen" })).toEqual({ term: "Alice Chen", wrong: "" });
  });
});

describe("applyObservations", () => {
  const pair = { term: "王磊", wrong: "王雷" };

  it(`同一种误听要出现 ${LEARN_THRESHOLD} 次才照改`, () => {
    const first = applyObservations([], [pair]);
    expect(first.learned).toEqual([]);
    expect(first.entries).toEqual([{ ...pair, count: 1, active: false }]);
    const second = applyObservations(first.entries, [pair]);
    expect(second.learned).toEqual([{ ...pair, count: 2, active: true }]);
    // 已生效的词再次出现只累计次数，不重复提示。
    expect(applyObservations(second.entries, [pair]).learned).toEqual([]);
  });

  it("全部替换和发言人改名一次生效", () => {
    expect(applyObservations([], [pair], { explicit: true }).learned).toEqual([{ ...pair, count: 1, active: true }]);
  });

  it("误听各不相同时，同一个词被改对两次就记住这个词，但两种误听都不照改", () => {
    const first = applyObservations([], [pair]);
    const second = applyObservations(first.entries, [{ term: "王磊", wrong: "王蕾" }]);
    expect(second.learned).toEqual([{ term: "王磊", wrong: "", count: 0, active: true }]);
    expect(vocabularyToGlossary(second.entries)).toEqual(["王磊"]);
    // 其中一种误听再出现一次，才开始照改。
    const third = applyObservations(second.entries, [pair]);
    expect(third.learned).toEqual([{ ...pair, count: 2, active: true }]);
    expect(vocabularyToGlossary(third.entries)).toEqual(["王磊 = 王雷"]);
  });

  it("只出现过一次的词不记，不同的词互不累计", () => {
    const result = applyObservations([], [pair, { term: "李娜", wrong: "" }]);
    expect(result.learned).toEqual([]);
    expect(vocabularyToGlossary(result.entries)).toEqual([]);
  });
});

describe("vocabularyToGlossary", () => {
  it("只输出生效的词，同一个词的多种误听合并成一条", () => {
    expect(vocabularyToGlossary([
      { term: "王磊", wrong: "王雷", count: 2, active: true },
      { term: "王磊", wrong: "王蕾", count: 3, active: true },
      { term: "DeepSeek", wrong: "", count: 1, active: true },
      { term: "声纹", wrong: "生文", count: 1, active: false }
    ])).toEqual(["王磊 = 王雷、王蕾", "DeepSeek"]);
  });
});

describe("词条字符", () => {
  it("带术语表分隔符的写法不记，避免喂回识别链路时被拆错", () => {
    expect(qualifyCorrection({ wrong: "A/B", right: "AB 测试" })).toBeNull();
    expect(qualifyCorrection({ wrong: "王雷", right: "王磊=负责人" })).toBeNull();
    expect(qualifyCorrection({ wrong: "王雷、王蕾", right: "王磊" })).toBeNull();
  });
});
