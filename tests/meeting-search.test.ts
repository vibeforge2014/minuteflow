import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractSummarySearchText,
  filterAndRankMeetings,
  findMeetingSearchSnippet,
  matchesMeetingQuery,
  scoreMeetingQuery
} from "../shared/meeting-search.mjs";
import { splitHighlight } from "../src/lib/library";
import type { Meeting } from "../src/types";

function makeMeeting(overrides: Partial<Meeting> = {}): Meeting {
  return {
    id: overrides.id ?? "m-1",
    title: overrides.title ?? "季度复盘会",
    scheduledAt: overrides.scheduledAt ?? "2026-08-01T10:00:00+08:00",
    durationSeconds: 600,
    status: "complete",
    mode: "online",
    favorite: false,
    participants: overrides.participants ?? ["张三", "李四"],
    tags: overrides.tags ?? [],
    goals: overrides.goals ?? [],
    notes: overrides.notes ?? [],
    notesMarkdown: overrides.notesMarkdown ?? "",
    summary: overrides.summary ?? {
      topics: [],
      keyPoints: [],
      decisions: [],
      actionItems: [],
      openQuestions: [],
      risks: [],
      nextSteps: [],
      stale: false
    },
    transcript: overrides.transcript ?? [],
    createdAt: "2026-08-01T10:00:00+08:00",
    updatedAt: "2026-08-01T10:10:00+08:00"
  };
}

describe("会议全文搜索纯逻辑（中英文子串、无 JSON 误命中、相关度与摘要）", () => {
  it("纯中文会议不会被 summary 的 JSON 键名或内部字段误命中", () => {
    const meeting = makeMeeting({
      title: "季度产品评审",
      participants: ["王五"],
      summary: {
        overview: "确认下月上线节奏",
        topics: ["排期"],
        keyPoints: ["完成验收"],
        decisions: ["周五封板"],
        actionItems: [{ id: "act-1", title: "提交测试单", owner: "王五", dueDate: "本周五", status: "todo", done: false }],
        openQuestions: [],
        risks: [],
        nextSteps: [],
        stale: false,
        updatedAt: "2026-08-01T10:00:00.000Z"
      },
      transcript: [
        { id: "seg-1", startMs: 0, endMs: 5000, speakerId: "spk-1", speakerName: "王五", text: "今天先对齐验收标准", status: "final", track: "mixed" }
      ]
    });

    const summaryText = extractSummarySearchText(meeting.summary);
    expect(summaryText).toContain("确认下月上线节奏");
    expect(summaryText).toContain("提交测试单");
    expect(summaryText).not.toContain("actionItems");
    expect(summaryText).not.toContain("stale");
    expect(summaryText).not.toContain("todo");
    expect(summaryText).not.toContain("false");

    // 单字母和内部 JSON 键名绝不误命中纯中文会议
    for (const falsePositive of ["a", "t", "s", "k", "d", "f", "o", "r", "n", "actionItems", "topics", "stale", "false", "todo", "act-1", "spk-1"]) {
      expect(matchesMeetingQuery(meeting, falsePositive)).toBe(false);
    }
  });

  it("支持中文句中任意子串、英文子串、全半角与跨字段多词 AND 匹配", () => {
    const meeting = makeMeeting({
      title: "Q3 产品路线图评审",
      participants: ["陈敏"],
      tags: ["硬件"],
      goals: ["对齐采购预算"],
      notesMarkdown: "- 重点确认 **MinuteFlow** 桌面端发布节奏",
      summary: {
        overview: "讨论了供应链交付和预算上限",
        topics: ["供应链"],
        keyPoints: ["预算控制在二十万以内"],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        risks: [],
        nextSteps: [],
        stale: false
      },
      transcript: [
        { id: "s1", startMs: 0, endMs: 4000, speakerId: "spk-1", speakerName: "陈敏", text: "下周完成供应商比价和合同评审", status: "final", track: "mixed" }
      ]
    });

    // 中文句中任意 1/2/3 字子串均可命中（修复旧 FTS5 unicode61 只能前缀命中的问题）
    expect(matchesMeetingQuery(meeting, "路线图")).toBe(true);
    expect(matchesMeetingQuery(meeting, "比价")).toBe(true);
    expect(matchesMeetingQuery(meeting, "合同")).toBe(true);
    expect(matchesMeetingQuery(meeting, "陈敏")).toBe(true);
    expect(matchesMeetingQuery(meeting, "硬件")).toBe(true);
    expect(matchesMeetingQuery(meeting, "预算")).toBe(true);
    // 英文大小写与子串
    expect(matchesMeetingQuery(meeting, "flow")).toBe(true);
    expect(matchesMeetingQuery(meeting, "Ｑ３")).toBe(true);
    // 跨字段多词 AND（标题 + 逐字稿）
    expect(matchesMeetingQuery(meeting, "路线图 比价")).toBe(true);
    expect(matchesMeetingQuery(meeting, "路线图 不存在的词")).toBe(false);
  });

  it("特殊符号与 FTS 运算符按字面量匹配且不抛错", () => {
    const meeting = makeMeeting({
      title: "zz-no-such meeting",
      notesMarkdown: "Q3 OKR: review C++ 100% pass"
    });
    expect(matchesMeetingQuery(meeting, "zz-no")).toBe(true);
    expect(matchesMeetingQuery(meeting, "OKR:")).toBe(true);
    expect(matchesMeetingQuery(meeting, "C++ 100%")).toBe(true);
    for (const hostile of ['say "hi', "a AND (", "NOT", "title:x", "*", "^start"]) {
      expect(() => matchesMeetingQuery(meeting, hostile)).not.toThrow();
    }
  });

  it("按「标题 > 纪要/元信息 > 笔记 > 仅逐字稿」相关度排序", () => {
    const transcriptOnly = makeMeeting({
      id: "transcript-only",
      title: "日常同步",
      scheduledAt: "2026-08-05T10:00:00+08:00",
      transcript: [{ id: "t1", startMs: 0, endMs: 3000, speakerId: "1", speakerName: "甲", text: "顺便提了一句采购方案", status: "final", track: "mixed" }]
    });
    const summaryHit = makeMeeting({
      id: "summary-hit",
      title: "周二例会",
      scheduledAt: "2026-08-03T10:00:00+08:00",
      summary: { overview: "敲定采购方案", topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] }
    });
    const titleHit = makeMeeting({
      id: "title-hit",
      title: "采购方案评审会",
      scheduledAt: "2026-08-01T10:00:00+08:00"
    });

    expect(scoreMeetingQuery(titleHit, "采购方案")).toBeGreaterThan(scoreMeetingQuery(summaryHit, "采购方案"));
    expect(scoreMeetingQuery(summaryHit, "采购方案")).toBeGreaterThan(scoreMeetingQuery(transcriptOnly, "采购方案"));
    expect(filterAndRankMeetings([transcriptOnly, summaryHit, titleHit], "采购方案").map((m) => m.id))
      .toEqual(["title-hit", "summary-hit", "transcript-only"]);
  });

  it("内容命中时提取摘要片段，标题已全覆盖时不重复展示摘要", () => {
    const meeting = makeMeeting({
      title: "产品团队周会",
      transcript: [
        { id: "t1", startMs: 0, endMs: 4000, speakerId: "1", speakerName: "林总", text: "我们决定把离线语音模型的下载源切到国内镜像站", status: "final", track: "mixed" }
      ]
    });
    expect(findMeetingSearchSnippet(meeting, "产品")).toBeNull();
    const snippet = findMeetingSearchSnippet(meeting, "镜像站");
    expect(snippet).toContain("镜像站");
  });

  it("splitHighlight 支持多词高亮与全半角匹配", () => {
    expect(splitHighlight("Ｑ３ 产品团队周会 Kickoff", "q3 kick")).toEqual([
      { text: "Ｑ３", match: true },
      { text: " 产品团队周会 ", match: false },
      { text: "Kick", match: true },
      { text: "off", match: false }
    ]);
  });
});

describe("useMeetingStore 搜索稳定性（不置 loading、不卸载当前会议、防乱序与 IME 组合）", () => {
  const listMock = vi.fn<(query?: string) => Promise<Meeting[]>>();

  beforeEach(async () => {
    vi.resetModules();
    listMock.mockReset();
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      meetingAPI: {
        meetings: {
          list: listMock,
          get: vi.fn(),
          create: vi.fn(),
          save: vi.fn(),
          delete: vi.fn(),
          restore: vi.fn()
        },
        pages: { list: vi.fn().mockResolvedValue([]), search: vi.fn().mockResolvedValue([]) },
        models: { list: vi.fn().mockResolvedValue([]) },
        preferences: { get: vi.fn().mockResolvedValue({}), save: vi.fn() }
      }
    };
  });

  it("搜索时不触碰 loading 且保留全量 meetings，避免侧栏卸载失焦或中断当前会议", async () => {
    const { useMeetingStore } = await import("../src/store/meetingStore");
    const m1 = makeMeeting({ id: "m-1", title: "设计评审" });
    const m2 = makeMeeting({ id: "m-2", title: "研发周会" });
    useMeetingStore.setState({
      meetings: [m1, m2],
      selectedId: "m-1",
      loading: false,
      search: "",
      appliedSearch: "",
      searchResultIds: null
    });

    let resolveSearch!: (items: Meeting[]) => void;
    listMock.mockImplementationOnce(() => new Promise<Meeting[]>((resolve) => { resolveSearch = resolve; }));

    const pending = useMeetingStore.getState().setSearch("x");
    // 发起搜索瞬间：search 同步更新，loading 仍为 false，当前打开的 m-1 仍在 meetings 中！
    expect(useMeetingStore.getState().search).toBe("x");
    expect(useMeetingStore.getState().loading).toBe(false);
    expect(useMeetingStore.getState().meetings.map((m) => m.id)).toEqual(["m-1", "m-2"]);

    resolveSearch([]);
    await pending;

    // 搜索返回空结果后：loading 仍为 false，meetings 仍完整，仅 searchResultIds 为空数组。
    expect(useMeetingStore.getState().loading).toBe(false);
    expect(useMeetingStore.getState().meetings.map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(useMeetingStore.getState().searchResultIds).toEqual([]);
    expect(useMeetingStore.getState().appliedSearch).toBe("x");
  });

  it("输入法组合中不触发后台检索，上屏后立即检索", async () => {
    const { useMeetingStore } = await import("../src/store/meetingStore");
    const m1 = makeMeeting({ id: "m-1", title: "采购评审" });
    useMeetingStore.setState({ meetings: [m1], selectedId: "m-1", loading: false, search: "", appliedSearch: "", searchResultIds: null });

    await useMeetingStore.getState().setSearch("caigou", { composing: true });
    expect(listMock).not.toHaveBeenCalled();
    expect(useMeetingStore.getState().search).toBe("caigou");
    expect(useMeetingStore.getState().searchResultIds).toBeNull();

    listMock.mockResolvedValueOnce([m1]);
    await useMeetingStore.getState().setSearch("采购");
    expect(listMock).toHaveBeenCalledWith("采购");
    expect(useMeetingStore.getState().appliedSearch).toBe("采购");
    expect(useMeetingStore.getState().searchResultIds).toEqual(["m-1"]);
  });

  it("旧搜索响应晚于新搜索返回时会被丢弃，不会覆盖最新结果", async () => {
    const { useMeetingStore } = await import("../src/store/meetingStore");
    const m1 = makeMeeting({ id: "m-1", title: "Alpha" });
    const m2 = makeMeeting({ id: "m-2", title: "Alpha Beta" });
    useMeetingStore.setState({ meetings: [m1, m2], selectedId: "m-1", loading: false, search: "", appliedSearch: "", searchResultIds: null });

    let resolveFirst!: (items: Meeting[]) => void;
    let resolveSecond!: (items: Meeting[]) => void;
    listMock
      .mockImplementationOnce(() => new Promise<Meeting[]>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<Meeting[]>((resolve) => { resolveSecond = resolve; }));

    const first = useMeetingStore.getState().setSearch("a");
    const second = useMeetingStore.getState().setSearch("beta");

    resolveSecond([m2]);
    await second;
    expect(useMeetingStore.getState().appliedSearch).toBe("beta");
    expect(useMeetingStore.getState().searchResultIds).toEqual(["m-2"]);

    // 较慢的第一次查询后返回，必须被忽略
    resolveFirst([m1, m2]);
    await first;
    expect(useMeetingStore.getState().appliedSearch).toBe("beta");
    expect(useMeetingStore.getState().searchResultIds).toEqual(["m-2"]);
  });
});
