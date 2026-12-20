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
  deleteMeetingAudioRecords,
  listMeetingAudioAssets,
  listMeetingStorageRows,
  listVoiceprintPeople,
  loadMeeting,
  openDatabase,
  purgeDeletedMeeting,
  saveAudioAsset,
  softDeleteMeeting
} = await import("../electron/database.mjs");

describe("存储空间的数据库操作 (database.mjs)", () => {
  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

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
