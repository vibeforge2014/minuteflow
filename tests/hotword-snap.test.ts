import { describe, expect, it } from "vitest";
import { snapHotwords, snapTranscriptionResult } from "../electron/services/hotword-snap.mjs";

const snap = (text: string, terms: string[]) => snapHotwords(text, terms).text;

describe("热词归位", () => {
  it("三字及以上的术语按同音或模糊同音改成标准写法", () => {
    expect(snap("以前主要用飞书妙计记录", ["飞书妙记"])).toBe("以前主要用飞书妙记记录");
    expect(snap("华东驱贡献最大", ["华东区"])).toBe("华东区贡献最大");
    // 平翘舌、前后鼻音算模糊同音
    expect(snap("冷链仓除的温度", ["冷链仓储"])).toBe("冷链仓储的温度");
  });

  it("两字术语必须逐字同音", () => {
    expect(snap("请章伟同步一下", ["张伟"])).toBe("请张伟同步一下");
    // 现场/信产只是近音，留给 AI 校对结合上下文判断
    expect(snap("现场的同事", ["信产"])).toBe("现场的同事");
  });

  it("读音只是相近时不替换", () => {
    expect(snap("私有或部署的报价", ["私有化部署"])).toBe("私有或部署的报价");
    expect(snap("可以直接上线", ["一体机"])).toBe("可以直接上线");
  });

  it("片段本身是另一条术语时不动", () => {
    expect(snap("权利和权力要分开", ["权利", "权力"])).toBe("权利和权力要分开");
  });

  it("高频双字词即使同音也不改成术语", () => {
    expect(snap("我们今天开会", ["窝门"])).toBe("我们今天开会");
  });

  it("字母读法的混合术语按读音归位", () => {
    expect(snap("转到小红书和避站", ["B站"])).toBe("转到小红书和B站");
  });

  it("英文术语统一大小写，合并被拆开的字母和单词", () => {
    expect(snap("对比了 whisper 和 paraformer", ["Whisper", "Paraformer"])).toBe("对比了 Whisper 和 Paraformer");
    expect(snap("同步一下 i o s 一点二版本", ["iOS"])).toBe("同步一下 iOS 一点二版本");
    expect(snap("包括 apple silicon 机器", ["Apple Silicon"])).toBe("包括 Apple Silicon 机器");
    expect(snap("接入 deep seek 的接口", ["DeepSeek"])).toBe("接入 DeepSeek 的接口");
  });

  it("长英文词容忍近似拼写，短词只认大小写", () => {
    expect(snap("parreformer 的速度更快", ["Paraformer"])).toBe("Paraformer 的速度更快");
    expect(snap("先 build 一次", ["Guild"])).toBe("先 build 一次");
    expect(snap("跑一下 radis", ["Redis"])).toBe("跑一下 radis");
  });

  it("不改动已经写对的文字，也不处理空输入", () => {
    const text = "张伟提交了 TestFlight";
    expect(snapHotwords(text, ["张伟", "TestFlight"])).toEqual({ text, replacements: [] });
    expect(snapHotwords("", ["张伟"])).toEqual({ text: "", replacements: [] });
    expect(snapHotwords(text, [])).toEqual({ text, replacements: [] });
  });

  it("返回替换明细", () => {
    expect(snapHotwords("请章伟看 i o s", ["张伟", "iOS"]).replacements).toEqual([
      { from: "章伟", to: "张伟" },
      { from: "i o s", to: "iOS" }
    ]);
  });

  it("识别结果的正文与分段一起归位，其余字段保留", () => {
    const result = snapTranscriptionResult(
      { text: "请章伟同步", segments: [{ startMs: 0, endMs: 900, text: "请章伟同步" }], language: "zh" },
      ["张伟"]
    );
    expect(result).toEqual({ text: "请张伟同步", segments: [{ startMs: 0, endMs: 900, text: "请张伟同步" }], language: "zh" });
  });
});

describe("snapHotwords 的确定替换（用户别名与词汇记忆）", () => {
  const aliases = [
    { from: "密尼特弗洛", to: "MinuteFlow" },
    { from: "wisper", to: "Whisper" },
    { from: "黎明", to: "李明" },
    { from: "deep sick", to: "DeepSeek" }
  ];

  it("读音对不上的误听写法也照改，英文不分大小写", () => {
    expect(snapHotwords("我们用密尼特弗洛和 Wisper 做记录", [], aliases).text).toBe("我们用MinuteFlow和 Whisper 做记录");
    expect(snapHotwords("用 deep  sick 跑一遍", [], aliases).text).toBe("用 DeepSeek 跑一遍");
  });

  it("英文误听写法只在词边界上匹配", () => {
    expect(snapHotwords("换成 wisperx 试试", [], aliases).text).toBe("换成 wisperx 试试");
  });

  it("误听写法本身是另一条术语、或是日常双字词时不动", () => {
    expect(snapHotwords("黎明负责这块", ["黎明"], aliases).text).toBe("黎明负责这块");
    expect(snapHotwords("我们开始吧", [], [{ from: "我们", to: "沃门" }]).text).toBe("我们开始吧");
  });

  it("没有热词只有替换时，整段结果也会处理", () => {
    const result = snapTranscriptionResult({ text: "黎明来了", segments: [{ text: "黎明来了", startMs: 0 }] }, [], aliases);
    expect(result.text).toBe("李明来了");
    expect(result.segments[0]).toEqual({ text: "李明来了", startMs: 0 });
  });
});
