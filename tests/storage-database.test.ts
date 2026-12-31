import { afterAll, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const tempDir = path.join(os.tmpdir(), `mf-storage-db-test-${process.pid}-${Date.now()}`);

// 先用旧版表结构建库：声纹样本带「随会议级联删除」外键，验证打开时的迁移。
mkdirSync(path.join(tempDir, "data"), { recursive: true });
{
  const legacy = new DatabaseSync(path.join(tempDir, "data", "meetings.sqlite"));
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, scheduled_at TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'draft',
      mode TEXT NOT NULL DEFAULT 'online', favorite INTEGER NOT NULL DEFAULT 0,
      participants_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]',
      goals_json TEXT NOT NULL DEFAULT '[]', notes_json TEXT NOT NULL DEFAULT '[]',
      notes_markdown TEXT NOT NULL DEFAULT '', summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE TABLE voiceprint_samples (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, model_key TEXT NOT NULL, dimension INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      source_meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      source_speaker_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(source_meeting_id, source_speaker_id, model_key)
    );
    CREATE TABLE audio_assets (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      track TEXT NOT NULL DEFAULT 'mixed', source_type TEXT NOT NULL DEFAULT 'recording',
      original_name TEXT NOT NULL, mime_type TEXT, path TEXT NOT NULL, playback_path TEXT,
      byte_length INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, created_at TEXT NOT NULL
    );
    INSERT INTO meetings(id, title, scheduled_at, created_at, updated_at)
      VALUES ('legacy-meeting', '旧会议', '2026-01-01T00:00:00.000Z', '2026-01-01', '2026-01-01');
    INSERT INTO audio_assets(id, meeting_id, track, original_name, path, duration_ms, created_at)
      VALUES ('old-session:microphone', 'legacy-meeting', 'microphone', '现场麦克风录音', '/old/mic.webm', 60000, '2026-01-01');
    INSERT INTO voiceprint_samples VALUES ('vp-1', '张三', 'emb', 2, x'0000803f00000040', 'legacy-meeting', 'spk-1', '2026-01-01', '2026-01-01');
  `);
  legacy.close();
}

vi.mock("electron", () => ({
  app: { getPath: () => tempDir }
}));

const {
  createMeeting,
  createTopic,
  deleteMeetingAudioRecords,
  listMeetingAudioAssets,
  listMeetingCatalog,
  listMeetingStorageRows,
  listSummaryRevisions,
  listVoiceprintPeople,
  loadMeeting,
  loadPreviousTopicMeeting,
  matchMeetingTerm,
  openDatabase,
  purgeDeletedMeeting,
  saveAudioAsset,
  saveMeeting,
  softDeleteMeeting
} = await import("../electron/database.mjs");

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("存储空间的数据库操作 (database.mjs)", () => {
  it("旧库升级后录音多了时间轴起点字段：旧录音为未知，新录音能存取，补写其他字段时不丢", () => {
    const [legacy] = listMeetingAudioAssets("legacy-meeting");
    expect(legacy).toMatchObject({ id: "old-session:microphone", durationMs: 60000 });
    expect(legacy.timelineOffsetMs).toBeUndefined();

    const asset = {
      id: "new-session:microphone", meetingId: "legacy-meeting", track: "microphone", sourceType: "recording",
      originalName: "现场麦克风录音", path: "/new/mic.webm", durationMs: 30000
    };
    saveAudioAsset({ ...asset, timelineOffsetMs: 60000 });
    saveAudioAsset({ ...asset, durationMs: 31000 });
    const saved = listMeetingAudioAssets("legacy-meeting").find((item: { id: string }) => item.id === asset.id);
    expect(saved).toMatchObject({ timelineOffsetMs: 60000, durationMs: 31000 });
  });

  it("迁移后声纹样本不再随会议级联删除", () => {
    const db = openDatabase();
    const references = db.prepare("PRAGMA foreign_key_list(voiceprint_samples)").all() as Array<{ table: string }>;
    expect(references.some((reference) => reference.table === "meetings")).toBe(false);
    expect(listVoiceprintPeople().map((person: { name: string }) => person.name)).toContain("张三");
  });

  it("永久删除只作用于「最近删除」里的会议，声纹保留", () => {
    expect(purgeDeletedMeeting("legacy-meeting")).toBe(false);
    expect(loadMeeting("legacy-meeting")).not.toBeNull();

    softDeleteMeeting("legacy-meeting");
    expect(listMeetingStorageRows().find((row: { id: string }) => row.id === "legacy-meeting")?.deletedAt).toBeTruthy();
    expect(purgeDeletedMeeting("legacy-meeting")).toBe(true);
    expect(loadMeeting("legacy-meeting")).toBeNull();
    expect(listVoiceprintPeople().map((person: { name: string }) => person.name)).toContain("张三");
  });

  it("删除录音账目只清音频，会议与文字保留", () => {
    const meeting = createMeeting({ title: "需要瘦身的会议", mode: "online", participants: ["我"], goals: [] });
    saveAudioAsset({ meetingId: meeting.id, path: "/tmp/a.webm", track: "microphone", originalName: "a.webm", byteLength: 10 });
    expect(listMeetingAudioAssets(meeting.id)).toHaveLength(1);
    deleteMeetingAudioRecords(meeting.id);
    expect(listMeetingAudioAssets(meeting.id)).toHaveLength(0);
    expect(loadMeeting(meeting.id)?.title).toBe("需要瘦身的会议");
    const row = listMeetingStorageRows().find((item: { id: string }) => item.id === meeting.id);
    expect(row).toMatchObject({ title: "需要瘦身的会议", status: meeting.status });
    expect(row.textBytes).toBeGreaterThanOrEqual(0);
  });
});

describe("会议记忆的查询 (database.mjs)", () => {
  const emptySummary = { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] };
  const topicId = createTopic({ name: "预算", color: "sky" }).id;
  const add = (title: string, scheduledAt: string, patch: Record<string, unknown> = {}) => {
    const created = createMeeting({ title, mode: "offline", participants: ["张伟"], goals: [] });
    return saveMeeting({ ...created, scheduledAt, ...patch, summary: { ...emptySummary, ...(patch.summary as object ?? {}) } });
  };
  const first = add("预算会一", "2026-03-01T02:00:00.000Z", { topicId, summary: { openQuestions: ["场地费谁出"] } });
  const second = add("预算会二", "2026-03-08T02:00:00.000Z", {
    topicId,
    summary: { decisions: ["预算定为五十万"] },
    transcript: [{ id: "s1", startMs: 0, endMs: 1000, speakerId: "a", speakerName: "张伟", text: "供应商报价单我周五发。", status: "final" }]
  });
  const blank = add("空录音", "2026-03-10T02:00:00.000Z", { topicId });
  const other = add("无主题会", "2026-03-11T02:00:00.000Z", { summary: { keyPoints: ["不相关"] } });
  const latest = add("预算会三", "2026-03-15T02:00:00.000Z", { topicId });

  it("目录带纪要、不带转写，也不含最近删除的会议", () => {
    const removed = add("删掉的会", "2026-03-12T02:00:00.000Z", { topicId, summary: { keyPoints: ["供应商"] } });
    softDeleteMeeting(removed.id);
    const catalog = listMeetingCatalog();
    expect(catalog.map((item: { id: string }) => item.id)).not.toContain(removed.id);
    const entry = catalog.find((item: { id: string }) => item.id === second.id);
    expect(entry).toMatchObject({ title: "预算会二", topicId, participants: ["张伟"], summary: { decisions: ["预算定为五十万"] } });
    expect(entry).not.toHaveProperty("transcript");
    expect(matchMeetingTerm("供应商").map((item: { id: string }) => item.id)).toEqual([second.id]);
  });

  it("检索词命中的位置分得清标题、纪要和转写", () => {
    expect(matchMeetingTerm("报价单")).toEqual([{ id: second.id, title: false, summary: false, notes: false, transcript: true }]);
    expect(matchMeetingTerm("五十万")[0]).toMatchObject({ id: second.id, summary: true, transcript: false });
  });

  it("上一场取同主题里最近一场有纪要的会议，跳过空录音和其他主题", () => {
    expect(loadPreviousTopicMeeting(latest.id)).toMatchObject({ id: second.id, title: "预算会二", summary: { decisions: ["预算定为五十万"] } });
    expect(loadPreviousTopicMeeting(second.id)?.id).toBe(first.id);
    expect(loadPreviousTopicMeeting(first.id)).toBeNull();
    expect(loadPreviousTopicMeeting(other.id)).toBeNull();
    expect(blank.id).toBeTruthy();
    softDeleteMeeting(second.id);
    expect(loadPreviousTopicMeeting(latest.id)?.id).toBe(first.id);
  });
});

describe("纪要版本", () => {
  const empty = { topics: [], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [] };
  const at = (minute: number) => `2026-12-23T02:${String(minute).padStart(2, "0")}:00.000Z`;

  it("每次整体改写前留一份，最多 10 份，跟着会议一起删除", () => {
    const meeting = createMeeting({ title: "版本测试", mode: "online", participants: ["我"], goals: [] });
    for (let index = 0; index < 13; index += 1) {
      const latest = loadMeeting(meeting.id);
      saveMeeting({ ...latest, summary: { ...empty, keyPoints: [`第 ${index} 版`], updatedAt: at(index), changedBy: "generate" } });
    }
    const revisions = listSummaryRevisions(meeting.id);
    expect(revisions).toHaveLength(10);
    expect(revisions[0].summary.keyPoints).toEqual(["第 11 版"]);
    expect(revisions.at(-1).summary.keyPoints).toEqual(["第 2 版"]);
    softDeleteMeeting(meeting.id);
    expect(listSummaryRevisions(meeting.id)).toHaveLength(10);
    purgeDeletedMeeting(meeting.id);
    expect(listSummaryRevisions(meeting.id)).toHaveLength(0);
  });

  it("恢复旧版时当前这份也会留下，手动编辑一并保住", () => {
    const meeting = createMeeting({ title: "恢复测试", mode: "online", participants: ["我"], goals: [] });
    saveMeeting({ ...loadMeeting(meeting.id), summary: { ...empty, keyPoints: ["旧结论"], updatedAt: at(1) } });
    saveMeeting({ ...loadMeeting(meeting.id), summary: { ...empty, keyPoints: ["新结论"], updatedAt: at(2) } });
    saveMeeting({ ...loadMeeting(meeting.id), summary: { ...loadMeeting(meeting.id).summary, keyPoints: ["新结论，手改过"] } });
    const [old] = listSummaryRevisions(meeting.id);
    saveMeeting({ ...loadMeeting(meeting.id), summary: { ...old.summary, updatedAt: at(3), changedBy: "restore" } });
    expect(loadMeeting(meeting.id).summary.keyPoints).toEqual(["旧结论"]);
    expect(listSummaryRevisions(meeting.id)[0]).toMatchObject({ reason: "restore", summary: { keyPoints: ["新结论，手改过"] } });
  });
});
