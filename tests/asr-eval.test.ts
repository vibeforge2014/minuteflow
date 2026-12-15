/**
 * 转写评测指标单测：写法差异（简繁、全半角、中文数字、大小写、标点）不能算成识别错误，
 * 真正的误听、漏听、多听要被精确计数，专名与数字指标要能定位到具体条目。
 */
import { describe, expect, it } from "vitest";
import {
  aggregateScores,
  alignTokens,
  missedTerms,
  normalizeForEval,
  scoreTranscript,
  tokenizeForEval,
  topConfusions
} from "../electron/services/asr-eval.mjs";

describe("normalizeForEval / tokenizeForEval", () => {
  it("中文逐字、英文逐词、数字整体，忽略标点与空白", () => {
    expect(tokenizeForEval("我们用 WebRTC，延迟 120ms！")).toEqual(["我", "们", "用", "webrtc", "延", "迟", "120", "ms"]);
  });

  it("统一简繁、全角与大小写", () => {
    expect(tokenizeForEval("會議ＡＰＩ")).toEqual(tokenizeForEval("会议api"));
  });

  it("中文数字、百分比、小数与万亿单位折成同一写法", () => {
    expect(normalizeForEval("百分之三十")).toBe("30%");
    expect(normalizeForEval("增长三点五个点")).toBe("增长3.5个点");
    expect(normalizeForEval("预算一万二千元")).toBe(normalizeForEval("预算12000元"));
    expect(normalizeForEval("营收三点五亿")).toBe(normalizeForEval("营收3.5亿"));
    expect(normalizeForEval("二零二六年")).toBe("2026年");
    expect(normalizeForEval("1,200 元")).toBe("1200 元");
  });

  it("不把副词和成语里的字当成数字", () => {
    expect(normalizeForEval("我们一起看一下")).toBe("我们一起看一下");
    expect(normalizeForEval("万一延期")).toBe("万一延期");
  });
});

describe("alignTokens", () => {
  it("计出替换、删除、插入", () => {
    const ops = alignTokens(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]).map((step) => step.op);
    expect(ops).toEqual(["match", "sub", "match", "match", "ins"]);
  });

  it("带状对齐与完整对齐结果一致", () => {
    const ref = Array.from("今天我们讨论第三季度的增长目标和渠道预算分配方案");
    const hyp = Array.from("今天讨论第三季度增长的目标和渠到预算分配方案吧");
    const cost = (path: Array<{ op: string }>) => path.filter((step) => step.op !== "match").length;
    expect(cost(alignTokens(ref, hyp, { bandWidth: 3 }))).toBe(cost(alignTokens(ref, hyp, { bandWidth: 1000 })));
  });

  it("空输入全部记为插入或删除", () => {
    expect(alignTokens([], ["a"]).map((step) => step.op)).toEqual(["ins"]);
    expect(alignTokens(["a"], []).map((step) => step.op)).toEqual(["del"]);
  });
});

describe("scoreTranscript", () => {
  it("写法不同但内容相同记为零错误", () => {
    const score = scoreTranscript("Q3 的转化率提升了百分之十二。", "q3的转化率提升了12%");
    expect(score.errors).toBe(0);
    expect(score.mer).toBe(0);
  });

  it("按单元计算混合错误率并给出错误片段", () => {
    const score = scoreTranscript("我们接入 DeepSeek 做纪要", "我们接入迪普西克做纪要");
    // 参考 7 个单元：我 们 接 入 deepseek 做 纪 要 → 8 个；deepseek 被替换并多出 3 字。
    expect(score.refUnits).toBe(8);
    expect(score.errors).toBe(4);
    expect(score.spans).toEqual([{ ref: "deepseek", hyp: "迪普西克" }]);
  });

  it("专名按出现次数计召回与精确率", () => {
    const score = scoreTranscript("张伟说 WebRTC 方案可行，张伟负责", "张维说 WebRTC 方案可行，张伟负责", {
      terms: ["张伟", "WebRTC", "Kubernetes"]
    });
    expect(score.terms).toEqual([
      { term: "张伟", inRef: 2, inHyp: 1, hits: 1 },
      { term: "WebRTC", inRef: 1, inHyp: 1, hits: 1 }
    ]);
  });

  it("数字召回不受写法影响，并统计凭空多出的数字", () => {
    const score = scoreTranscript("预算三十万，周期两周", "预算30万，周期2周，加5个人");
    expect(score.numbers).toEqual({ total: 2, hits: 2, extra: 1 });
  });
});

describe("aggregateScores / topConfusions / missedTerms", () => {
  it("按单元数加权汇总并找出系统性误听", () => {
    const scores = [
      scoreTranscript("接入 DeepSeek", "接入迪普西克", { terms: ["DeepSeek"] }),
      scoreTranscript("DeepSeek 很快，成本降低百分之二十", "迪普西克很快，成本降低20%", { terms: ["DeepSeek"] })
    ];
    const total = aggregateScores(scores);
    expect(total.cases).toBe(2);
    expect(total.refUnits).toBe(scores[0].refUnits + scores[1].refUnits);
    expect(total.mer).toBeCloseTo(total.errors / total.refUnits);
    expect(total.termRecall).toBe(0);
    expect(total.numberRecall).toBe(1);
    expect(topConfusions(scores)[0]).toEqual({ pair: "deepseek → 迪普西克", count: 2 });
    expect(missedTerms(scores)).toEqual([{ term: "DeepSeek", count: 2 }]);
  });

  it("没有术语或数字时对应指标为空，而不是满分", () => {
    const total = aggregateScores([scoreTranscript("你好", "你好")]);
    expect(total.termF1).toBeNull();
    expect(total.numberRecall).toBeNull();
  });
});
