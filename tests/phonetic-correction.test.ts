import { describe, expect, it, vi } from "vitest";
import {
  findPhoneticHotwordMatches,
  hanziToPinyin,
  normalizeFuzzySyllable,
  syllableSimilarity
} from "../electron/services/phonetic-hotwords.mjs";
import {
  correctTranscriptWithLLM,
  validateCorrectionSafety
} from "../electron/services/transcript-correction.mjs";

vi.mock("../src/lib/api", () => ({
  api: {
    meetings: {
      save: vi.fn(async (meeting: unknown) => meeting),
      list: vi.fn(async () => [])
    }
  }
}));

const { useMeetingStore } = await import("../src/store/meetingStore");

describe("拼音与模糊音热词召回 (phonetic-hotwords.mjs)", () => {
  it("查表支持常用汉字与多音字，模糊音归一覆盖平翘舌与前后鼻音", () => {
    expect(hanziToPinyin("二")).toContain("er");
    expect(hanziToPinyin("行")).toEqual(expect.arrayContaining(["xing", "hang"]));
    expect(normalizeFuzzySyllable("zhang")).toBe("zan");
    expect(normalizeFuzzySyllable("sheng")).toBe("sen");
    expect(normalizeFuzzySyllable("ling")).toBe("nin");
    expect(syllableSimilarity("jing", "jing")).toBe(1);
    expect(syllableSimilarity("chan", "can")).toBe(0.92);
    expect(syllableSimilarity("xin", "xian")).toBe(0.8);
  });

  it("自动召回同音词、平翘舌/前后鼻音模糊词、数字字母混合读法与英文近拼写", () => {
    const hotwords = [
      "产数", "经分", "二开", "三同步", "一体机", "无感",
      "4A", "2+2", "5G", "智能体", "Whisper", "DeepSeek"
    ];
    const segments = [
      { id: "s1", text: "今天参数团队和精分系统先对一下尔开排期。" },
      { id: "s2", text: "合规要求做山同步，移体机要支持吴感切换，接入私诶认证和尔加尔架构，升级五记专网。" },
      { id: "s3", text: "对比了 Wisper 和 deepseek 在只能提上的表现。" }
    ];
    const hits = findPhoneticHotwordMatches(segments, hotwords);
    const pairs = hits.map((h) => `${h.span}=>${h.canonical}`);
    expect(pairs).toEqual(expect.arrayContaining([
      "参数=>产数",
      "精分=>经分",
      "尔开=>二开",
      "山同步=>三同步",
      "移体机=>一体机",
      "吴感=>无感",
      "私诶=>4A",
      "尔加尔=>2+2",
      "五记=>5G",
      "只能提=>智能体",
      "Wisper=>Whisper",
      "deepseek=>DeepSeek"
    ]));
    expect(hits.find((h) => h.span === "尔开")?.segmentIds).toEqual(["s1"]);
  });

  it("已正确拼写的词与高频虚词不产生冗余提示", () => {
    const hits = findPhoneticHotwordMatches(
      [{ id: "s1", text: "我们已经确认一体机和 DeepSeek 可以直接交付。" }],
      ["一体机", "DeepSeek", "窝门"]
    );
    expect(hits).toEqual([]);
  });
});

describe("热词感知安全护栏与全量热词 LLM 校对", () => {
  it("放行参考热词引入的数字/否定字修正，同时继续严防普通金额与否定极性被篡改", () => {
    const allowedHotwords = ["二开", "三同步", "一体机", "4A", "2+2", "无感"];

    // 合法热词修正（含数字或否定字）全部放行
    expect(validateCorrectionSafety(
      "这个月预算 300 万，先做尔开和山同步",
      "这个月预算 300 万，先做二开和三同步",
      { allowedHotwords }
    )).toEqual({ accepted: true });

    expect(validateCorrectionSafety(
      "接入四A认证和二加二模式，预算 50 万",
      "接入4A认证和2+2模式，预算 50 万",
      { allowedHotwords }
    )).toEqual({ accepted: true });

    expect(validateCorrectionSafety(
      "移体机支持吴感切换，不要中断服务",
      "一体机支持无感切换，不要中断服务",
      { allowedHotwords }
    )).toEqual({ accepted: true });

    // 同一句里混入真实金额篡改 → 必须拦截
    expect(validateCorrectionSafety(
      "这个月预算 300 万，先做尔开",
      "这个月预算 500 万，先做二开",
      { allowedHotwords }
    )).toEqual({ accepted: false, reason: "numeric_mismatch" });

    // 同一句里混入真实否定翻转 → 必须拦截
    expect(validateCorrectionSafety(
      "移体机支持吴感切换，不要中断服务",
      "一体机支持无感切换，可以中断服务",
      { allowedHotwords }
    )).toEqual({ accepted: false, reason: "negation_flip" });
  });

  it("突破 48 条热词上限：第 75 条自定义热词同样进入拼音召回与 LLM 提示词", async () => {
    const glossary = [
      ...Array.from({ length: 74 }, (_, i) => `自定义术语${i + 1}`),
      "二开",
      "三同步"
    ];
    const mockRequest = vi.fn().mockResolvedValue({
      corrections: [
        { id: "s1", text: "预算 200 万，先推进二开与三同步验收。" }
      ]
    });
    const meeting = {
      title: "交付评审",
      participants: [],
      transcript: [
        {
          id: "s1",
          startMs: 0,
          endMs: 5000,
          speakerId: "sp1",
          speakerName: "发言人1",
          status: "final",
          track: "mixed",
          text: "预算 200 万，先推进尔开与山同步验收。"
        }
      ]
    };
    const result = await correctTranscriptWithLLM({ model: "llm" }, "key", meeting, {
      globalGlossary: glossary,
      requestJson: mockRequest
    });
    const prompt = mockRequest.mock.calls[0][2].userPrompt;
    expect(prompt).toContain("二开");
    expect(prompt).toContain("三同步");
    expect(prompt).toContain("「尔开」≈「二开」");
    expect(prompt).toContain("「山同步」≈「三同步」");
    expect(result.phoneticHitCount).toBeGreaterThanOrEqual(2);
    expect(result.correctedCount).toBe(1);
    expect(result.rejectedCount).toBe(0);
    expect(result.transcript[0].text).toBe("预算 200 万，先推进二开与三同步验收。");
    expect(result.transcript[0].rawText).toBe("预算 200 万，先推进尔开与山同步验收。");
    expect(result.transcript[0].corrected).toBe(true);
  });
});

describe("meetingStore.mergeImportedMeeting 采纳后台 AI 校对结果", () => {
  it("用户未手改时采纳后台校对文本与原稿标记，用户已手改时保留本地编辑", () => {
    const meetingId = "test-meeting-merge-correction";
    const baseMeeting: any = {
      id: meetingId,
      title: "测试会议",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      durationSeconds: 60,
      status: "complete",
      participants: [],
      goals: [],
      notes: [],
      transcript: [
        { id: "seg-1", startMs: 0, endMs: 4000, speakerId: "sp1", speakerName: "发言人1", text: "今天先做尔开", status: "final", track: "mixed" },
        { id: "seg-2", startMs: 4000, endMs: 8000, speakerId: "sp1", speakerName: "发言人1", text: "用户已手动改过的句子", status: "final", track: "mixed" }
      ],
      summary: { overview: "", topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] }
    };

    useMeetingStore.setState({ meetings: [baseMeeting], selectedId: meetingId });

    useMeetingStore.getState().mergeImportedMeeting({
      ...baseMeeting,
      updatedAt: "2026-01-01T00:01:00Z",
      transcript: [
        { id: "seg-1", startMs: 0, endMs: 4000, speakerId: "sp1", speakerName: "发言人1", rawText: "今天先做尔开", text: "今天先做二开", corrected: true, status: "final", track: "mixed" },
        { id: "seg-2", startMs: 4000, endMs: 8000, speakerId: "sp1", speakerName: "发言人1", rawText: "原始未改的句子", text: "后台校对的句子", corrected: true, status: "final", track: "mixed" }
      ]
    });

    const merged = useMeetingStore.getState().meetings.find((m) => m.id === meetingId)!;
    // seg-1 未手改 → 必须采纳后台校对结果
    expect(merged.transcript[0].text).toBe("今天先做二开");
    expect(merged.transcript[0].rawText).toBe("今天先做尔开");
    expect(merged.transcript[0].corrected).toBe(true);
    // seg-2 用户已手改（本地 text !== rawText）→ 保留用户手改且不挂错误 corrected 徽标
    expect(merged.transcript[1].text).toBe("用户已手动改过的句子");
    expect(merged.transcript[1].corrected).toBeUndefined();
  });
});
