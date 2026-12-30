import { describe, expect, it } from "vitest";
import { filterTranscriptionResult } from "../electron/services/transcription-filter.mjs";

describe("识别出口过滤", () => {
  it.each([
    "請不吝點贊訂閱轉發打賞支持明鏡與點點欄目",
    "字幕由 Amara.org 社區提供",
    "感谢大家的观看！欢迎订阅我们的频道。",
    "感谢观看，记得点赞和订阅。",
    "添加微信 M F １２３４５ 免费领取红包！",
    "Thanks for watching! Please like and subscribe.",
    "……", "【掌声】", "[BLANK_AUDIO]", "(music)"
  ])("抑制独立广告或非语音标注 %s", (text) => {
    expect(filterTranscriptionResult({ text, segments: [{ text }] })).toMatchObject({ text: "", segments: [] });
    expect(filterTranscriptionResult({ text }).text).toBe("");
  });

  it.each([
    "加微信联系李经理。", "订阅", "下周统计点赞、订阅、转发的数据。", "广告预算下调到 10%。",
    "结尾别写“感谢观看”，改成联系方式。", "Please share the subscription figures.",
    "请关注本季度的续订率。", "谢谢大家。", "好！", "周五之前我会订阅。"
  ])("保留正常发言 %s", (text) => {
    const raw = { text, tokens: [text], timestamps: [0.4], segments: [{ text, startMs: 400, endMs: 2000 }] };
    expect(filterTranscriptionResult(raw)).toEqual(raw);
  });

  it("混合内容保留实话、置信度和片段时间，废弃受污染的逐字时间", () => {
    const text = "周五交付。请点赞、订阅！";
    const result = filterTranscriptionResult({
      text, tokens: [...text], timestamps: [...text].map((_, i) => i / 5),
      segments: [{ text, startMs: 300, endMs: 1200, confidence: 0.82 }, { text: "谢谢观看！", startMs: 1400, endMs: 2400 }]
    });
    expect(result).toEqual({
      text: "周五交付。", tokens: null, timestamps: null,
      segments: [{ text: "周五交付。", startMs: 300, endMs: 1200, confidence: 0.82 }]
    });
  });

  it("剔除拆成多段的片尾，不从整段结果重新引入", () => {
    const segments = ["请不吝点赞", "订阅转发打赏", "支持明镜与点点栏目"].map((text) => ({ text }));
    expect(filterTranscriptionResult({ text: segments.map((s) => s.text).join(""), segments })).toMatchObject({ text: "", segments: [] });
  });
});
