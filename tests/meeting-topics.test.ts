import { afterAll, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { rmSync } from "node:fs";

const tempDir = path.join(os.tmpdir(), `mf-topics-db-test-${process.pid}-${Date.now()}`);

vi.mock("electron", () => ({
  app: { getPath: () => tempDir }
}));

const {
  assignMeetingTopic,
  createMeeting,
  createTopic,
  deleteTopic,
  listMeetings,
  listTopics,
  loadMeeting,
  saveMeeting,
  updateTopic
} = await import("../electron/database.mjs");

describe("侧栏会议主题持久化 (database.mjs)", () => {
  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("支持主题创建、改名改色、会议归类与移出，且删除主题绝不删会议", () => {
    const topicA = createTopic({ name: "产品迭代", color: "coral" });
    const topicB = createTopic({ name: "客户交付", color: "sky" });
    expect(listTopics().map((t) => t.name)).toEqual(["产品迭代", "客户交付"]);

    const renamed = updateTopic(topicA.id, { name: "Q4 产品迭代", color: "sage" });
    expect(renamed.name).toBe("Q4 产品迭代");
    expect(renamed.color).toBe("sage");

    const meeting = createMeeting({ title: "周会评审", mode: "online", participants: ["我"], goals: [], topicId: topicA.id });
    expect(meeting.topicId).toBe(topicA.id);

    // 拖拽改主题：从 topicA 移到 topicB
    const moved = assignMeetingTopic(meeting.id, topicB.id);
    expect(moved.topicId).toBe(topicB.id);

    // 常规 saveMeeting 未传 topicId 字段时保留已归属的主题，不意外清空
    const { topicId: _omitted, ...withoutTopic } = moved;
    const saved = saveMeeting({ ...withoutTopic, title: "周会评审（更新）" });
    expect(saved.topicId).toBe(topicB.id);

    // 拖拽到「全部会议」：移出主题
    const cleared = assignMeetingTopic(meeting.id, null);
    expect(cleared.topicId).toBeUndefined();

    // 重新归入 topicB 后删除 topicB：会议保留且 topicId 置空
    assignMeetingTopic(meeting.id, topicB.id);
    expect(deleteTopic(topicB.id)).toBe(true);
    expect(listTopics().map((t) => t.id)).toEqual([topicA.id]);
    expect(loadMeeting(meeting.id)?.title).toBe("周会评审（更新）");
    expect(loadMeeting(meeting.id)?.topicId).toBeUndefined();
    expect(listMeetings().some((m) => m.id === meeting.id)).toBe(true);
  });
});

vi.mock("../src/lib/api", () => {
  const topics: any[] = [];
  return {
    api: {
      meetings: {
        list: vi.fn(async () => []),
        save: vi.fn(async (m: any) => m),
        setTopic: vi.fn(async (id: string, topicId: string | null) => ({ id, topicId }))
      },
      topics: {
        list: vi.fn(async () => [...topics]),
        create: vi.fn(async (input: any) => {
          const item = { id: `t-${topics.length + 1}`, name: input.name, color: input.color ?? "coral", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
          topics.push(item);
          return item;
        }),
        update: vi.fn(async (id: string, input: any) => ({ id, name: input.name ?? "x", color: input.color ?? "coral", createdAt: "2026-01-01", updatedAt: "2026-01-01" })),
        delete: vi.fn(async () => true)
      }
    }
  };
});

const { useMeetingStore } = await import("../src/store/meetingStore");

describe("meetingStore 主题与拖拽归类状态", () => {
  it("支持创建主题、筛选、拖拽改主题并在删除主题时回到全部会议", async () => {
    const meeting: any = {
      id: "m-1",
      title: "演示会议",
      scheduledAt: "2026-12-07T08:00:00Z",
      durationSeconds: 120,
      status: "complete",
      mode: "online",
      favorite: false,
      participants: ["我"],
      tags: [],
      goals: [],
      notes: [],
      summary: { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] },
      transcript: [],
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z"
    };
    useMeetingStore.setState({ meetings: [meeting], topics: [], selectedTopicId: null, selectedId: "m-1" });

    const created = await useMeetingStore.getState().createTopic({ name: "专项汇报", color: "amber" });
    expect(useMeetingStore.getState().topics).toHaveLength(1);

    await useMeetingStore.getState().assignMeetingTopic("m-1", created.id);
    expect(useMeetingStore.getState().meetings[0].topicId).toBe(created.id);

    useMeetingStore.getState().selectTopic(created.id);
    expect(useMeetingStore.getState().selectedTopicId).toBe(created.id);

    await useMeetingStore.getState().deleteTopic(created.id);
    expect(useMeetingStore.getState().selectedTopicId).toBeNull();
    expect(useMeetingStore.getState().meetings[0].topicId).toBeUndefined();
  });
});

describe("词汇记忆持久化 (database.mjs)", () => {
  it("按主题记词：手动修改两次生效，全部替换一次生效，未归类单独一份", async () => {
    const { applyObservations, vocabularyToGlossary } = await import("../electron/services/vocabulary-learning.mjs");
    const { countTopicVocabulary, forgetTopicVocabulary, listTopicVocabulary, meetingVocabularyContext, recordTopicVocabulary } =
      await import("../electron/database.mjs");
    const topic = createTopic({ name: "词汇主题", color: "sky" });
    const pair = { term: "王磊", wrong: "王雷" };

    expect(recordTopicVocabulary(topic.id, [pair], applyObservations)).toEqual([]);
    expect(listTopicVocabulary(topic.id)).toEqual([]);
    const learned = recordTopicVocabulary(topic.id, [pair], applyObservations);
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatchObject({ topicId: topic.id, term: "王磊", wrong: "王雷", count: 2, active: true });

    const explicit = recordTopicVocabulary(null, [{ term: "DeepSeek", wrong: "" }], applyObservations, { explicit: true });
    expect(explicit[0]).toMatchObject({ topicId: null, term: "DeepSeek", count: 1 });
    expect(listTopicVocabulary(topic.id).map((entry) => entry.term)).toEqual(["王磊"]);
    expect(listTopicVocabulary(null).map((entry) => entry.term)).toEqual(["DeepSeek"]);
    expect(vocabularyToGlossary(listTopicVocabulary(topic.id))).toEqual(["王磊 = 王雷"]);

    // 词按标准写法累计：两次误听不同，也记住这个词（但不照改任何一种误听）。
    expect(recordTopicVocabulary(topic.id, [{ term: "抖音", wrong: "" }], applyObservations)).toEqual([]);
    const byTerm = recordTopicVocabulary(topic.id, [{ term: "抖音", wrong: "豆瓶音" }], applyObservations);
    expect(byTerm).toHaveLength(1);
    expect(byTerm[0]).toMatchObject({ term: "抖音", wrong: "", active: true });
    expect(forgetTopicVocabulary(listTopicVocabulary(topic.id).filter((entry) => entry.term === "抖音").map((entry) => entry.id))).toBe(1);
    // 忘掉一个词会连累计次数一起清掉：之后再改一次不会立刻又记住。
    expect(recordTopicVocabulary(topic.id, [{ term: "抖音", wrong: "" }], applyObservations)).toEqual([]);
    expect(recordTopicVocabulary(topic.id, [{ term: "抖音", wrong: "" }], applyObservations)).toHaveLength(1);
    forgetTopicVocabulary(listTopicVocabulary(topic.id).filter((entry) => entry.term === "抖音").map((entry) => entry.id));
    expect(countTopicVocabulary()).toEqual(expect.arrayContaining([{ topicId: topic.id, count: 1 }, { topicId: null, count: 1 }]));

    const meeting = createMeeting({ title: "词汇会议", mode: "online", participants: ["我", "李娜"], goals: [], topicId: topic.id });
    expect(meetingVocabularyContext(meeting.id)).toMatchObject({ topicId: topic.id, names: expect.arrayContaining(["李娜"]) });
    expect(meetingVocabularyContext("不存在")).toBeNull();

    // 删除主题：词汇跟着会议回到未归类，不丢。
    deleteTopic(topic.id);
    expect(listTopicVocabulary(topic.id)).toEqual([]);
    expect(listTopicVocabulary(null).map((entry) => entry.term).sort()).toEqual(["DeepSeek", "王磊"]);

    expect(forgetTopicVocabulary(listTopicVocabulary(null).map((entry) => entry.id))).toBe(2);
    expect(listTopicVocabulary(null)).toEqual([]);
  });
});
