/**
 * 会议数据的本地持久化层（Electron 主进程 / 数据层）。
 * 基于 node:sqlite（DatabaseSync）管理 userData/data/meetings.sqlite 中的会议、
 * 转录段落、模型档案、录音块/音频资产、后台任务表以及 FTS5 全文索引。
 * 主要导出：openDatabase、listMeetings、loadMeeting、saveMeeting、createMeeting、
 * softDeleteMeeting、restoreMeeting、appendAudioChunk、finalizeAudioPath、
 * listMeetingAudioPaths、listExpiredAudioPaths、deleteAudioPathRecord、saveAudioAsset、
 * listMeetingAudioAssets、loadAudioAsset、saveJob、loadJob、listJobs、声纹样本读写、
 * markRunningJobsInterrupted、listModelProfiles、saveModelProfile、markInterruptedRecordings。
 * 被 main.mjs 注册的 IPC 处理器与 services/import-queue.mjs 导入流水线调用。
 */
import { app } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { simplifyChinese, simplifyMeetingAiText, simplifySummary } from "./services/chinese.mjs";
import { buildMeetingSearchIndexRow, pageSearchSnippet, parseSearchTerms } from "../shared/meeting-search.mjs";
import { SUMMARY_REVISION_LIMIT, revisionToKeep, summaryFingerprint } from "../shared/summary-revisions.mjs";

let database;
// node:sqlite's DatabaseSync is a single shared connection and all its
// operations are synchronous/blocking, so two writes cannot truly interleave
// within Node's single thread. This guard catches the case where a re-entrant
// call (e.g. an IPC handler invoking saveMeeting while another saveMeeting is
// already mid-transaction on the same tick) would otherwise throw
// "cannot start a transaction within a transaction" and lose the write.
let transactionInProgress = false;

const nowIso = () => new Date().toISOString();

/** 容错地解析 JSON 字符串，失败时返回 fallback（损坏的库字段不至于让整条记录不可读）。 */
const safeJson = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

/** 首次启动（空库）时写入的示例会议数据，让新用户直接看到完整的产品形态。编号须是 UUID，否则读不了录音和画面。 */
const seedMeetings = [
  {
    id: "cc61e1ad-ddc5-4072-8b50-bb5f8a71f2b5",
    title: "产品团队周会",
    scheduledAt: "2026-07-30T10:00:00+08:00",
    durationSeconds: 1477,
    status: "complete",
    mode: "online",
    favorite: false,
    participants: ["我", "刘婷", "周哲", "王敏"],
    tags: ["产品", "周会"],
    goals: ["对齐本周重点进展与风险", "决定登录流程改版的下一步方案", "明确需要跨团队协作的事项"],
    notes: ["关注登录改版的 AB 方案选择", "确认埋点需求与数据口径", "跟进客服反馈的两类高频问题"],
    summary: {
      topics: ["登录流程改版", "AB 测试流量", "客服高频问题"],
      keyPoints: [
        "会议开始，主持人说明本周议程与目标。",
        "刘婷汇报登录流程改版进展，A 方案已完成可用性测试。",
        "周哲反馈数据埋点方案，需要补充登录失败原因的细分埋点。",
        "讨论 AB 测试方案，倾向先在 5% 流量灰度。",
        "确认需要法务评估第三方登录的合规风险。",
        "建议下周邀请客服参与需求评审。",
        "决定本周四前完成埋点方案评审。",
        "针对用户反馈的高频问题，由产品与客服对齐处理方案。"
      ],
      decisions: ["本周四前完成埋点方案评审。"],
      actionItems: [
        { id: "a1", title: "输出登录流程 AB 测试方案并评审", owner: "刘婷", dueDate: "08-03", status: "in_progress", done: false },
        { id: "a2", title: "补充登录失败原因的埋点设计", owner: "周哲", dueDate: "08-01", status: "in_progress", done: false },
        { id: "a3", title: "法务评估第三方登录合规风险", owner: "王敏（法务）", dueDate: "08-02", status: "todo", done: false },
        { id: "a4", title: "整理客服高频问题并对齐处理方案", owner: "我", dueDate: "08-04", status: "todo", done: false }
      ],
      openQuestions: ["登录失败原因是否需要拆分到设备维度？"],
      risks: ["第三方登录合规评估可能影响上线时间。"],
      nextSteps: ["完成小流量灰度后复盘转化和留存表现。"],
      updatedAt: "2026-07-30T10:20:00+08:00",
      visualSummary: {
        schemaVersion: 1,
        title: "登录流程改版与灰度决策",
        subtitle: "聚焦体验方案、数据验证与合规风险，形成可执行的上线闭环",
        generatedAt: "2026-07-30T10:21:00+08:00",
        sourceSummaryUpdatedAt: "2026-07-30T10:20:00+08:00",
        stale: false,
        sections: [
          { id: "overview", number: 1, title: "方案与风险总览", tone: "amber", layout: "table", table: { columns: ["议题", "核心结论", "风险 / 约束", "状态"], rows: [["登录体验", "A 方案可用性反馈优于 B 方案", "仍需验证真实流量表现", "主推方向"], ["数据验证", "先以 5% 流量启动灰度", "失败原因埋点需要补齐", "准备中"], ["第三方登录", "进入法务合规评估", "可能影响上线时间", "需关注"]] } },
          { id: "delivery", number: 2, title: "系统对接与验证", tone: "violet", layout: "cards", cards: [{ title: "埋点方案评审", status: "进行中", bullets: ["细分登录失败原因", "统一转化与留存口径", "周四前完成评审"], takeaway: "先补齐数据能力，再进入灰度。" }, { title: "跨团队协作", status: "待协调", bullets: ["邀请客服参与需求评审", "整理两类高频用户问题", "同步法务合规结论"], takeaway: "把体验、数据和合规放进同一条发布链路。" }] },
          { id: "actions", number: 3, title: "行动安排", tone: "green", layout: "cards", cards: [{ title: "输出 AB 测试方案", status: "刘婷 · 08-03", bullets: ["明确 5% 灰度范围", "定义转化与留存观察指标"] }, { title: "补充失败原因埋点", status: "周哲 · 08-01", bullets: ["拆分失败类型", "完成评审并冻结口径"] }] },
          { id: "closing", number: 4, title: "会议定调", tone: "coral", layout: "callout", callout: "先完成埋点与合规前置，再启动 5% 小流量灰度，并在下周复盘真实用户表现。" }
        ]
      },
      stale: false
    },
    transcript: [
      { id: "t1", startMs: 0, endMs: 12000, speakerId: "me", speakerName: "我", text: "大家好，我们开始今天的周会，先快速对齐议程。", status: "final", track: "microphone" },
      { id: "t2", startMs: 60000, endMs: 92000, speakerId: "liuting", speakerName: "刘婷", text: "我先汇报登录流程改版的进展。A 方案的可用性测试已经完成，整体反馈比 B 方案更好。", status: "final", track: "system" },
      { id: "t3", startMs: 180000, endMs: 212000, speakerId: "zhouzhe", speakerName: "周哲", text: "我这边看了初版埋点方案，有个补充：登录失败原因需要再细分几个类型，方便后续分析。", status: "final", track: "system" },
      { id: "t4", startMs: 300000, endMs: 327000, speakerId: "me", speakerName: "我", text: "好的，这个很关键，细分一下原因我们才能更准确定位问题。", status: "final", track: "microphone" },
      { id: "t5", startMs: 360000, endMs: 392000, speakerId: "liuting", speakerName: "刘婷", text: "关于 AB 测试，我倾向先在 5% 流量灰度，验证转化和留存影响。", status: "final", track: "system" },
      { id: "t6", startMs: 480000, endMs: 512000, speakerId: "zhouzhe", speakerName: "周哲", text: "同意，另外需要确认一下埋点评审的时间，我争取周四前完成。", status: "final", track: "system" },
      { id: "t7", startMs: 600000, endMs: 632000, speakerId: "me", speakerName: "我", text: "下周可以邀请客服一起参与需求评审，把高频问题的处理方案一起过一遍。", status: "final", track: "microphone" }
    ],
    createdAt: "2026-07-30T09:52:00+08:00",
    updatedAt: "2026-07-30T10:24:00+08:00"
  },
  {
    id: "dd8ef16c-b8e8-4c70-bd89-06c8bee71bb8",
    title: "项目复盘：移动端体验优化",
    scheduledAt: "2026-07-28T16:00:00+08:00",
    durationSeconds: 3492,
    status: "complete",
    mode: "online",
    favorite: false,
    participants: ["我", "赵宇"],
    tags: ["复盘"],
    goals: ["复盘移动端体验问题"],
    notes: ["聚焦首屏速度与导航层级"],
    summary: { topics: ["移动端体验"], keyPoints: ["确认首屏加载和导航层级是主要改进点。"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false },
    transcript: [],
    createdAt: "2026-07-28T15:55:00+08:00",
    updatedAt: "2026-07-28T17:02:00+08:00"
  },
  {
    id: "1bb5d08d-3736-4add-9b53-8e25ca88132d",
    title: "设计评审：登录流程改版",
    scheduledAt: "2026-07-28T10:00:00+08:00",
    durationSeconds: 2538,
    status: "complete",
    mode: "online",
    favorite: true,
    participants: ["我", "刘婷", "王敏"],
    tags: ["设计"],
    goals: ["评审登录流程"],
    notes: ["重点关注错误恢复"],
    summary: { topics: ["登录流程"], keyPoints: ["A 方案在错误恢复上更清晰。"], decisions: ["进入可用性测试。"], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false },
    transcript: [],
    createdAt: "2026-07-28T09:52:00+08:00",
    updatedAt: "2026-07-28T10:47:00+08:00"
  },
  {
    id: "dee6eca7-7535-4933-b2a9-05f1e98ded36",
    title: "与市场团队对齐会",
    scheduledAt: "2026-07-27T14:30:00+08:00",
    durationSeconds: 2165,
    status: "complete",
    mode: "offline",
    favorite: false,
    participants: ["我", "陈晨"],
    tags: ["市场"],
    goals: ["对齐发布节奏"],
    notes: [],
    summary: { topics: ["发布节奏"], keyPoints: [], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], stale: false },
    transcript: [],
    createdAt: "2026-07-27T14:22:00+08:00",
    updatedAt: "2026-07-27T15:10:00+08:00"
  }
];

/**
 * 创建全部表结构与索引（幂等，IF NOT EXISTS）。
 * WAL 日志模式保证崩溃安全；结尾对老库做轻量迁移（补 notes_markdown 列）。
 * @param {import("node:sqlite").DatabaseSync} db 已打开的数据库连接
 */
function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      mode TEXT NOT NULL DEFAULT 'online',
      favorite INTEGER NOT NULL DEFAULT 0,
      participants_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      goals_json TEXT NOT NULL DEFAULT '[]',
      notes_json TEXT NOT NULL DEFAULT '[]',
      notes_markdown TEXT NOT NULL DEFAULT '',
      summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS transcript_segments (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      speaker_id TEXT NOT NULL,
      speaker_name TEXT NOT NULL,
      text TEXT NOT NULL,
      raw_text TEXT,
      corrected INTEGER NOT NULL DEFAULT 0,
      edited INTEGER NOT NULL DEFAULT 0,
      speaker_picked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'final',
      track TEXT NOT NULL DEFAULT 'mixed',
      confidence REAL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS transcript_meeting_time
      ON transcript_segments(meeting_id, start_ms);
    CREATE TABLE IF NOT EXISTS speech_timings (
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      track TEXT NOT NULL,
      start_ms INTEGER NOT NULL,
      timing TEXT NOT NULL,
      PRIMARY KEY (meeting_id, track, start_ms)
    );
    CREATE TABLE IF NOT EXISTS model_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      transport TEXT NOT NULL,
      base_url TEXT,
      model TEXT,
      secret_id TEXT,
      options_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audio_chunks (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      track TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      byte_length INTEGER NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audio_assets (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      track TEXT NOT NULL DEFAULT 'mixed',
      source_type TEXT NOT NULL DEFAULT 'recording',
      original_name TEXT NOT NULL,
      mime_type TEXT,
      path TEXT NOT NULL,
      playback_path TEXT,
      byte_length INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voiceprint_samples (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      model_key TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      source_meeting_id TEXT NOT NULL,
      source_speaker_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_meeting_id, source_speaker_id, model_key)
    );
    CREATE INDEX IF NOT EXISTS idx_voiceprint_name_model
      ON voiceprint_samples(name, model_key, updated_at);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      meeting_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      progress REAL NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_type_status_updated
      ON jobs(type, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_audio_assets_meeting
      ON audio_assets(meeting_id, created_at);
    CREATE TABLE IF NOT EXISTS meeting_search_docs (
      meeting_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      meta TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      transcript TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS meeting_topics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'coral',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS topic_vocabulary (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT '',
      term TEXT NOT NULL,
      wrong TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(scope, term, wrong)
    );
    CREATE TABLE IF NOT EXISTS summary_revisions (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      reason TEXT NOT NULL DEFAULT 'generate',
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_summary_revisions_meeting
      ON summary_revisions(meeting_id, created_at);
    CREATE TABLE IF NOT EXISTS meeting_pages (
      id TEXT PRIMARY KEY,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      start_ms INTEGER NOT NULL,
      spans_json TEXT NOT NULL DEFAULT '[]',
      text TEXT NOT NULL DEFAULT '',
      boxes_json TEXT NOT NULL DEFAULT '[]',
      reading_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_pages_meeting
      ON meeting_pages(meeting_id, start_ms);
  `);
  const meetingColumns = db.prepare("PRAGMA table_info(meetings)").all();
  // 老库迁移：早期版本没有 notes_markdown 列，检测缺失时补列（SQLite 不支持 IF NOT EXISTS 的 ADD COLUMN）。
  if (!meetingColumns.some((column) => column.name === "notes_markdown")) {
    db.exec("ALTER TABLE meetings ADD COLUMN notes_markdown TEXT NOT NULL DEFAULT ''");
  }
  if (!meetingColumns.some((column) => column.name === "topic_id")) {
    db.exec("ALTER TABLE meetings ADD COLUMN topic_id TEXT");
  }
  // 老库迁移：模型档案从「同类单启用」改为「全部可用 + 每类一个默认档」。
  const profileColumns = db.prepare("PRAGMA table_info(model_profiles)").all();
  if (!profileColumns.some((column) => column.name === "is_default")) {
    db.exec("ALTER TABLE model_profiles ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0");
  }
  // 老库迁移：转写段落增加 raw_text（原始 ASR 文本）与 corrected（是否经 LLM 语义校对）列，
  // 以便纠错后仍可对照或一键恢复原始识别文本。
  const transcriptColumns = db.prepare("PRAGMA table_info(transcript_segments)").all();
  if (!transcriptColumns.some((column) => column.name === "raw_text")) {
    db.exec("ALTER TABLE transcript_segments ADD COLUMN raw_text TEXT");
  }
  if (!transcriptColumns.some((column) => column.name === "corrected")) {
    db.exec("ALTER TABLE transcript_segments ADD COLUMN corrected INTEGER NOT NULL DEFAULT 0");
  }
  // edited：用户手动改过文字的段落，会后精修不会覆盖。
  if (!transcriptColumns.some((column) => column.name === "edited")) {
    db.exec("ALTER TABLE transcript_segments ADD COLUMN edited INTEGER NOT NULL DEFAULT 0");
  }
  // speaker_picked：用户亲自选过是谁说的段落，后台重新分人不会覆盖。
  if (!transcriptColumns.some((column) => column.name === "speaker_picked")) {
    db.exec("ALTER TABLE transcript_segments ADD COLUMN speaker_picked INTEGER NOT NULL DEFAULT 0");
  }
  // timeline_offset_ms：这份录音在会议时间轴上的起点（续录从已有内容末尾接着排）。
  // 旧录音为 NULL，表示起点未知。
  const assetColumns = db.prepare("PRAGMA table_info(audio_assets)").all();
  if (!assetColumns.some((column) => column.name === "timeline_offset_ms")) {
    db.exec("ALTER TABLE audio_assets ADD COLUMN timeline_offset_ms INTEGER");
  }
  detachVoiceprintSamples(db);
}

/**
 * 老库迁移：声纹样本原先随来源会议级联删除。永久删除会议（清空最近删除）时
 * 声纹簿不应跟着丢样本，所以重建表去掉外键，来源会议 id 只作记录。
 * SQLite 不能 ALTER 掉外键，只能整表重建；foreign_keys 必须在事务外关闭。
 */
function detachVoiceprintSamples(db) {
  const references = db.prepare("PRAGMA foreign_key_list(voiceprint_samples)").all();
  if (!references.some((reference) => reference.table === "meetings")) return;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE voiceprint_samples_detached (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          model_key TEXT NOT NULL,
          dimension INTEGER NOT NULL,
          embedding BLOB NOT NULL,
          source_meeting_id TEXT NOT NULL,
          source_speaker_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(source_meeting_id, source_speaker_id, model_key)
        );
        INSERT INTO voiceprint_samples_detached
          SELECT id, name, model_key, dimension, embedding, source_meeting_id, source_speaker_id, created_at, updated_at
          FROM voiceprint_samples;
        DROP TABLE voiceprint_samples;
        ALTER TABLE voiceprint_samples_detached RENAME TO voiceprint_samples;
        CREATE INDEX IF NOT EXISTS idx_voiceprint_name_model
          ON voiceprint_samples(name, model_key, updated_at);
      `);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/** 把 meetings 行 + 关联转录段落转换为渲染层使用的驼峰字段会议对象。 */
function rowToMeeting(db, row) {
  const transcript = db.prepare(`
    SELECT id, start_ms, end_ms, speaker_id, speaker_name, text, raw_text, corrected, edited, speaker_picked, status, track, confidence
    FROM transcript_segments WHERE meeting_id = ? ORDER BY start_ms ASC
  `).all(row.id).map((segment) => ({
    id: segment.id,
    startMs: segment.start_ms,
    endMs: segment.end_ms,
    speakerId: segment.speaker_id,
    speakerName: segment.speaker_name,
    text: simplifyChinese(segment.text),
    ...(segment.raw_text != null ? { rawText: simplifyChinese(segment.raw_text) } : {}),
    ...(segment.corrected ? { corrected: true } : {}),
    ...(segment.edited ? { edited: true } : {}),
    ...(segment.speaker_picked ? { speakerPicked: true } : {}),
    status: segment.status,
    track: segment.track,
    confidence: segment.confidence ?? undefined
  }));

  const notes = safeJson(row.notes_json, []);
  return {
    id: row.id,
    title: row.title,
    scheduledAt: row.scheduled_at,
    durationSeconds: row.duration_seconds,
    status: row.status,
    mode: row.mode,
    favorite: Boolean(row.favorite),
    ...(row.topic_id ? { topicId: row.topic_id } : {}),
    participants: safeJson(row.participants_json, []),
    tags: safeJson(row.tags_json, []),
    goals: safeJson(row.goals_json, []),
    notes,
    notesMarkdown: row.notes_markdown || notes.map((item) => `- ${item}`).join("\n"),
    summary: simplifySummary(safeJson(row.summary_json, {})),
    transcript,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? undefined
  };
}

/** 更新某会议的纯文本检索索引（仅收录用户可读内容，不含 JSON 键名与内部元数据）。 */
function indexMeeting(db, meeting) {
  const row = buildMeetingSearchIndexRow({ ...meeting, pages: selectMeetingPages(db, meeting.id) });
  db.prepare(`
    INSERT INTO meeting_search_docs(
      meeting_id, title, meta, notes, summary, transcript, search_text, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET
      title = excluded.title,
      meta = excluded.meta,
      notes = excluded.notes,
      summary = excluded.summary,
      transcript = excluded.transcript,
      search_text = excluded.search_text,
      updated_at = excluded.updated_at
  `).run(
    meeting.id,
    row.title,
    row.meta,
    row.notes,
    row.summary,
    row.transcript,
    row.searchText,
    meeting.updatedAt ?? nowIso()
  );
}

/**
 * 把会议对象 UPSERT 进 meetings 表，并全量重写其转录段落（先删后插）。
 * 由 saveMeeting 在事务内调用；写库副作用。
 * @returns {object} 落库后重新读出的完整会议对象
 */
function persistMeeting(db, meeting, options = {}) {
  const timestamp = nowIso();
  // deleted_at 只能由 softDeleteMeeting / restoreMeeting 改变。渲染层列表里的会议
  // 不带删除标记，如果整行 UPSERT 把它写成 NULL，删除后迟到的那一次防抖保存就会
  // 让已删会议「复活」。未显式携带删除标记时沿用库里的原值。
  const existingRow = db.prepare("SELECT deleted_at, topic_id, summary_json FROM meetings WHERE id = ?").get(meeting.id);
  if (existingRow) keepSummaryRevision(db, meeting, safeJson(existingRow.summary_json, {}), timestamp);
  const storedDeletedAt = existingRow?.deleted_at ?? null;
  const deletedAt = meeting.deletedAt != null ? meeting.deletedAt : storedDeletedAt;
  const topicId = meeting.topicId === undefined
    ? (existingRow?.topic_id ?? null)
    : (meeting.topicId || null);
  db.prepare(`
    INSERT INTO meetings(
      id, title, scheduled_at, duration_seconds, status, mode, favorite, topic_id,
      participants_json, tags_json, goals_json, notes_json, notes_markdown, summary_json,
      created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      scheduled_at = excluded.scheduled_at,
      duration_seconds = excluded.duration_seconds,
      status = excluded.status,
      mode = excluded.mode,
      favorite = excluded.favorite,
      topic_id = excluded.topic_id,
      participants_json = excluded.participants_json,
      tags_json = excluded.tags_json,
      goals_json = excluded.goals_json,
      notes_json = excluded.notes_json,
      notes_markdown = excluded.notes_markdown,
      summary_json = excluded.summary_json,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at
  `).run(
    meeting.id,
    meeting.title,
    meeting.scheduledAt,
    meeting.durationSeconds ?? 0,
    meeting.status ?? "draft",
    meeting.mode ?? "online",
    meeting.favorite ? 1 : 0,
    topicId,
    JSON.stringify(meeting.participants ?? []),
    JSON.stringify(meeting.tags ?? []),
    JSON.stringify(meeting.goals ?? []),
    JSON.stringify(meeting.notes ?? []),
    meeting.notesMarkdown ?? (meeting.notes ?? []).map((item) => `- ${item}`).join("\n"),
    JSON.stringify(meeting.summary ?? {}),
    meeting.createdAt ?? timestamp,
    timestamp,
    deletedAt
  );

  persistTranscriptSegments(db, meeting, timestamp, options.preserveNewerSegments === true);
  const persisted = getMeeting(db, meeting.id);
  return persisted;
}

/** 纪要被整体改写之前留下旧的那份，每场会议只留最近几份。与会议保存在同一个事务里。 */
function keepSummaryRevision(db, meeting, previousSummary, timestamp) {
  const kept = revisionToKeep({ summary: previousSummary }, meeting);
  if (!kept) return;
  const latest = db.prepare(
    "SELECT summary_json FROM summary_revisions WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
  ).get(meeting.id);
  if (latest && summaryFingerprint(safeJson(latest.summary_json, {})) === summaryFingerprint(kept.summary)) return;
  db.prepare("INSERT INTO summary_revisions(id, meeting_id, reason, summary_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(randomUUID(), meeting.id, kept.reason, JSON.stringify(kept.summary), timestamp);
  db.prepare(`
    DELETE FROM summary_revisions WHERE meeting_id = ? AND id NOT IN (
      SELECT id FROM summary_revisions WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    )
  `).run(meeting.id, meeting.id, SUMMARY_REVISION_LIMIT);
}

/**
 * 差量更新某会议的转录段落：删除已消失的 id、插入新 id、原地更新已有 id。
 * 相比旧的“先删全表再重插”，长会议滚动保存（每 8 秒一条新段落）不再重写全部行，
 * 也保住了未变化段落的 created_at；FTS 是每会议一行的重建，代价与段数无关。
 */
function persistTranscriptSegments(db, meeting, timestamp, preserveNewerSegments = false) {
  const incoming = meeting.transcript ?? [];
  // 渲染层提交的是「某个时刻的内存快照」。它到达主进程之前，后台导入/录音可能
  // 已按块写入了新段落；若照惯例把不在快照里的 id 全删掉，这些段落就会被回滚。
  // 该保护只对渲染层 IPC 保存开启：后台自身写库用的是刚刚 loadMeeting 的最新
  // 快照，必须保留完整的差量删除语义（用户删段落靠它生效）。
  const snapshotAt = preserveNewerSegments && typeof meeting.updatedAt === "string"
    ? meeting.updatedAt
    : "";
  const existingRows = db.prepare(
    "SELECT id, created_at FROM transcript_segments WHERE meeting_id = ?"
  ).all(meeting.id);
  const incomingIds = new Set(incoming.map((segment) => segment.id).filter(Boolean));
  const removeSegment = db.prepare("DELETE FROM transcript_segments WHERE meeting_id = ? AND id = ?");
  for (const row of existingRows) {
    if (incomingIds.has(row.id)) continue;
    if (snapshotAt && String(row.created_at ?? "") > snapshotAt) continue;
    removeSegment.run(meeting.id, row.id);
  }
  const upsertSegment = db.prepare(`
    INSERT INTO transcript_segments(
      id, meeting_id, start_ms, end_ms, speaker_id, speaker_name, text, raw_text, corrected, edited, speaker_picked,
      status, track, confidence, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      start_ms = excluded.start_ms,
      end_ms = excluded.end_ms,
      speaker_id = excluded.speaker_id,
      speaker_name = excluded.speaker_name,
      text = excluded.text,
      raw_text = excluded.raw_text,
      corrected = excluded.corrected,
      edited = excluded.edited,
      speaker_picked = excluded.speaker_picked,
      status = excluded.status,
      track = excluded.track,
      confidence = excluded.confidence
    WHERE (start_ms, end_ms, speaker_id, speaker_name, text, raw_text, corrected, edited, speaker_picked, status, track, confidence)
      IS NOT (excluded.start_ms, excluded.end_ms, excluded.speaker_id, excluded.speaker_name, excluded.text,
        excluded.raw_text, excluded.corrected, excluded.edited, excluded.speaker_picked, excluded.status, excluded.track, excluded.confidence)
  `);
  for (const segment of incoming) {
    upsertSegment.run(
      segment.id ?? randomUUID(),
      meeting.id,
      segment.startMs,
      segment.endMs,
      segment.speakerId,
      segment.speakerName,
      segment.text,
      segment.rawText ?? null,
      segment.corrected ? 1 : 0,
      segment.edited ? 1 : 0,
      segment.speakerPicked ? 1 : 0,
      segment.status ?? "final",
      segment.track ?? "mixed",
      segment.confidence ?? null,
      timestamp
    );
  }
}

/**
 * 记下一块转写里每个字的时间（见 services/speech-timing.mjs），按说话人切段时用。
 * 只在主进程里用，不随会议发给界面。同一块重新识别时替换旧的。
 */
export function saveSpeechTiming(meetingId, track, startMs, endMs, timing) {
  const db = openDatabase();
  db.prepare("DELETE FROM speech_timings WHERE meeting_id = ? AND track = ? AND start_ms >= ? AND start_ms < ?")
    .run(meetingId, track, Math.round(startMs), Math.round(endMs));
  if (!timing) return;
  db.prepare("INSERT OR REPLACE INTO speech_timings(meeting_id, track, start_ms, timing) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM meetings WHERE id = ?)")
    .run(meetingId, track, Math.round(startMs), JSON.stringify(timing), meetingId);
}

/** 一条音轨上全部的逐字时间，按先后排列。 */
export function listSpeechTimings(meetingId, track) {
  return openDatabase().prepare("SELECT timing FROM speech_timings WHERE meeting_id = ? AND track = ? ORDER BY start_ms")
    .all(meetingId, track).map((row) => JSON.parse(row.timing));
}

/** 按主键读取单条会议（含转录），不存在返回 null。 */
function getMeeting(db, id) {
  const row = db.prepare("SELECT * FROM meetings WHERE id = ?").get(id);
  return row ? rowToMeeting(db, row) : null;
}

/**
 * 打开（或复用）单例数据库连接：建 schema、尽力重建 FTS 索引、空库时写入种子会议。
 * 所有导出函数都先经过它拿连接，因此首次调用任意导出函数即可完成初始化。
 * @returns {import("node:sqlite").DatabaseSync} 共享数据库连接
 */
export function openDatabase() {
  if (database) return database;
  const dataDirectory = path.join(app.getPath("userData"), "data");
  mkdirSync(dataDirectory, { recursive: true });
  database = new DatabaseSync(path.join(dataDirectory, "meetings.sqlite"));
  createSchema(database);

  const count = database.prepare("SELECT COUNT(*) AS count FROM meetings").get().count;
  if (count === 0) {
    // 空库才写种子数据，整体包在一个事务里，失败即回滚不留半截记录。
    database.exec("BEGIN");
    try {
      const seeded = [];
      for (const meeting of seedMeetings) seeded.push(persistMeeting(database, meeting));
      database.exec("COMMIT");
      for (const meeting of seeded) {
        try { indexMeeting(database, meeting); } catch (error) { console.error("索引种子会议失败：", error); }
      }
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  migrateAiTextToSimplified(database);
  migrateSearchIndex(database);
  return database;
}

/**
 * 只读打开，给外部助手的只读服务用：不建表、不迁移，之后本模块的查询都走这个连接。
 * 主应用还没建过库时会报错。
 */
export function openDatabaseReadOnly() {
  if (database) return;
  const opened = new DatabaseSync(path.join(app.getPath("userData"), "data", "meetings.sqlite"), { readOnly: true });
  opened.exec("PRAGMA busy_timeout = 5000");
  database = opened;
}

/**
 * 一次性把旧库中的 AI 转录与纪要改为简体。只触碰 transcript_segments.text 和
 * summary_json，绝不修改标题、个人笔记、术语表或说话人姓名。
 */
function migrateAiTextToSimplified(db) {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (version >= 3) return;
  db.exec("BEGIN");
  try {
    const updateSegment = db.prepare("UPDATE transcript_segments SET text = ? WHERE id = ?");
    for (const row of db.prepare("SELECT id, text FROM transcript_segments").all()) {
      const text = simplifyChinese(row.text);
      if (text !== row.text) updateSegment.run(text, row.id);
    }
    const updateSummary = db.prepare("UPDATE meetings SET summary_json = ? WHERE id = ?");
    for (const row of db.prepare("SELECT id, summary_json FROM meetings").all()) {
      const current = safeJson(row.summary_json, {});
      const summary = simplifySummary(current);
      if (JSON.stringify(summary) !== JSON.stringify(current)) updateSummary.run(JSON.stringify(summary), row.id);
    }
    db.exec("PRAGMA user_version = 3");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 迁移并自愈纯文本搜索索引：
 * - user_version < 4：从旧 FTS5 迁移到 meeting_search_docs，重算全部会议索引并清理旧虚表；
 * - 每次启动补齐任何缺失的索引行（例如旧数据或崩溃后残留未索引记录）。
 */
function migrateSearchIndex(db) {
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version < 4) {
      db.exec("BEGIN");
      try {
        db.exec("DELETE FROM meeting_search_docs");
        for (const row of db.prepare("SELECT * FROM meetings").all()) {
          indexMeeting(db, rowToMeeting(db, row));
        }
        db.exec("DROP TABLE IF EXISTS meeting_search");
        db.exec("PRAGMA user_version = 4");
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return;
    }
    const missing = db.prepare(`
      SELECT m.* FROM meetings m
      LEFT JOIN meeting_search_docs s ON s.meeting_id = m.id
      WHERE s.meeting_id IS NULL
    `).all();
    for (const row of missing) {
      indexMeeting(db, rowToMeeting(db, row));
    }
  } catch (error) {
    console.error("重建会议搜索索引失败：", error);
  }
}

function queryMeetingsByTerms(db, terms, includeDeleted) {
  const bounded = terms.slice(0, 24);
  const allTitleExpr = bounded.map(() => "INSTR(s.title, ?) > 0").join(" AND ");
  const anyTitleExpr = bounded.map(() => "INSTR(s.title, ?) > 0").join(" OR ");
  const anySummaryMetaExpr = bounded.map(() => "(INSTR(s.summary, ?) > 0 OR INSTR(s.meta, ?) > 0)").join(" OR ");
  const anyNotesExpr = bounded.map(() => "INSTR(s.notes, ?) > 0").join(" OR ");
  const whereTerms = bounded.map(() => "INSTR(s.search_text, ?) > 0").join(" AND ");
  const params = [
    ...bounded,
    ...bounded,
    ...bounded.flatMap((term) => [term, term]),
    ...bounded,
    includeDeleted ? 1 : 0,
    ...bounded
  ];
  return db.prepare(`
    SELECT m.*,
      CASE
        WHEN (${allTitleExpr}) THEN 40
        WHEN (${anyTitleExpr}) THEN 30
        WHEN (${anySummaryMetaExpr}) THEN 20
        WHEN (${anyNotesExpr}) THEN 15
        ELSE 10
      END AS search_score
    FROM meetings m
    JOIN meeting_search_docs s ON s.meeting_id = m.id
    WHERE (? = 1 OR m.deleted_at IS NULL)
      AND ${whereTerms}
    ORDER BY search_score DESC, m.scheduled_at DESC
  `).all(...params);
}

/**
 * 列出/搜索会议。带关键词时按空白切词（AND 语义），对纯文本检索索引做大小写/全半角不敏感
 * 精确子串匹配，并按「标题 > 纪要/元信息 > 笔记 > 逐字稿」相关度加时间倒序返回。
 * @param {string} query 搜索关键词，空串表示全部
 * @returns {Array<object>} 会议对象数组
 */
export function listMeetings(query = "", includeDeleted = false) {
  const db = openDatabase();
  const terms = parseSearchTerms(query);
  const rows = terms.length > 0
    ? queryMeetingsByTerms(db, terms, includeDeleted)
    : db.prepare(`
        SELECT * FROM meetings
        WHERE (? = 1 OR deleted_at IS NULL)
        ORDER BY scheduled_at DESC
      `).all(includeDeleted ? 1 : 0);
  return rows.map((row) => rowToMeeting(db, row));
}

/**
 * 会议目录：标题、时间、参会人、主题与纪要，不含转写和最近删除的会议。
 * 跨会议问答先看目录再决定读哪几场，避免一次把整个会议库的逐字稿读进内存。
 */
export function listMeetingCatalog() {
  return openDatabase().prepare(`
    SELECT id, title, scheduled_at, duration_seconds, participants_json, topic_id, summary_json
    FROM meetings WHERE deleted_at IS NULL ORDER BY scheduled_at DESC
  `).all().map((row) => ({
    id: row.id,
    title: row.title,
    scheduledAt: row.scheduled_at,
    durationSeconds: row.duration_seconds,
    participants: safeJson(row.participants_json, []),
    topicId: row.topic_id ?? undefined,
    summary: simplifySummary(safeJson(row.summary_json, {}))
  }));
}

/**
 * 一个检索词出现在哪些会议的哪些部分（词须已归一化）。
 * @returns {Array<{ id: string, title: boolean, summary: boolean, notes: boolean, transcript: boolean }>}
 */
export function matchMeetingTerm(term) {
  return openDatabase().prepare(`
    SELECT s.meeting_id AS id,
      INSTR(s.title, ?1) > 0 AS title,
      INSTR(s.summary, ?1) > 0 OR INSTR(s.meta, ?1) > 0 AS summary,
      INSTR(s.notes, ?1) > 0 AS notes,
      INSTR(s.transcript, ?1) > 0 AS transcript
    FROM meeting_search_docs s JOIN meetings m ON m.id = s.meeting_id
    WHERE m.deleted_at IS NULL AND INSTR(s.search_text, ?1) > 0
  `).all(term).map((row) => ({
    id: row.id,
    title: Boolean(row.title),
    summary: Boolean(row.summary),
    notes: Boolean(row.notes),
    transcript: Boolean(row.transcript)
  }));
}

/**
 * 同主题、时间更早、最近一场有纪要的会议（「上次遗留」用）；没归主题或没有上一场时返回 null。
 * 空录音、没生成纪要的会议没有可跟进的内容，跳过去看更早的一场。
 */
export function loadPreviousTopicMeeting(id) {
  const db = openDatabase();
  const current = db.prepare("SELECT topic_id, scheduled_at FROM meetings WHERE id = ?").get(id);
  if (!current?.topic_id) return null;
  const rows = db.prepare(`
    SELECT id, title, scheduled_at, summary_json FROM meetings
    WHERE topic_id = ? AND id != ? AND deleted_at IS NULL AND scheduled_at < ?
    ORDER BY scheduled_at DESC LIMIT 20
  `).all(current.topic_id, id, current.scheduled_at);
  for (const row of rows) {
    const summary = simplifySummary(safeJson(row.summary_json, {}));
    const hasMinutes = ["keyPoints", "decisions", "actionItems", "openQuestions"].some((key) => summary[key]?.length);
    if (hasMinutes) return { id: row.id, title: row.title, scheduledAt: row.scheduled_at, summary };
  }
  return null;
}

/** 按会议 ID 读取完整会议数据（meetings:get / 导入流水线调用），不存在返回 null。 */
export function loadMeeting(id) {
  return getMeeting(openDatabase(), id);
}

/**
 * 保存整场会议（写库副作用）：会议行 + 转录段落整体落在一个事务里；
 * FTS 索引更新放在事务之外且吞掉异常——索引损坏只降级搜索，绝不能回滚真实数据。
 * @param {object} meeting 完整会议对象（字段缺失处用默认值兜底）
 * @returns {object} 落库后的会议对象
 */
export function saveMeeting(meeting, options = {}) {
  meeting = simplifyMeetingAiText(meeting);
  const db = openDatabase();
  // 已软删的会议拒绝一切普通整场覆盖：既挡住渲染层在途的防抖保存，也挡住
  // 后台导入/分离任务完成后把会议写回来。恢复走 restoreMeeting 的独立 SQL。
  const stored = db.prepare("SELECT deleted_at FROM meetings WHERE id = ?").get(meeting.id);
  if (stored?.deleted_at && !meeting.deletedAt) return getMeeting(db, meeting.id);
  if (transactionInProgress) {
    // A re-entrant save would throw "cannot start a transaction within a
    // transaction". Persist directly without a nested transaction; the outer
    // transaction will make the change durable.
    const saved = persistMeeting(db, meeting, options);
    try {
      indexMeeting(db, saved);
    } catch (error) {
      console.error("更新会议搜索索引失败：", error);
    }
    return saved;
  }
  transactionInProgress = true;
  db.exec("BEGIN");
  let saved;
  try {
    saved = persistMeeting(db, meeting, options);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    transactionInProgress = false;
    throw error;
  }
  transactionInProgress = false;
  // Index the meeting for full-text search OUTSIDE the main transaction so a
  // corrupt FTS5 index (common after a force-quit) cannot roll back real
  // meeting data. FTS is best-effort; a failure only degrades search.
  try {
    indexMeeting(db, saved);
  } catch (error) {
    console.error("更新会议搜索索引失败：", error);
  }
  return saved;
}

/** 某会议留下的纪要版本，新的在前。 */
export function listSummaryRevisions(meetingId) {
  return openDatabase().prepare(
    "SELECT id, reason, summary_json, created_at FROM summary_revisions WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC"
  ).all(meetingId).map((row) => ({
    id: row.id,
    reason: row.reason,
    createdAt: row.created_at,
    summary: simplifySummary(safeJson(row.summary_json, {}))
  }));
}

function rowToPage(row) {
  const reading = safeJson(row.reading_json, null);
  return {
    id: row.id,
    meetingId: row.meeting_id,
    source: row.source,
    filePath: row.file_path,
    width: row.width,
    height: row.height,
    startMs: row.start_ms,
    spans: safeJson(row.spans_json, []),
    text: row.text,
    boxes: safeJson(row.boxes_json, []),
    ...(reading ? { reading } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function selectMeetingPages(db, meetingId) {
  return db.prepare("SELECT * FROM meeting_pages WHERE meeting_id = ? ORDER BY start_ms ASC, created_at ASC, rowid ASC")
    .all(meetingId).map(rowToPage);
}

/** 某会议收录的画面（投屏、截图、照片），按出现的先后。 */
export function listMeetingPages(meetingId) {
  return selectMeetingPages(openDatabase(), meetingId);
}

export function loadMeetingPage(id) {
  const row = openDatabase().prepare("SELECT * FROM meeting_pages WHERE id = ?").get(id);
  return row ? rowToPage(row) : null;
}

/** 画面的文字变了就重建这场会议的检索行；失败只影响搜索，不影响画面本身。 */
function reindexMeetingPages(db, meetingId) {
  try {
    const meeting = getMeeting(db, meetingId);
    if (meeting) indexMeeting(db, meeting);
  } catch (error) {
    console.error("更新会议搜索索引失败：", error);
  }
}

/** 新增或更新一页画面。画面单独存表：会议对象会被渲染层整场回写，放进去会互相覆盖。 */
export function saveMeetingPage(page) {
  const db = openDatabase();
  const timestamp = nowIso();
  const previous = db.prepare("SELECT text, reading_json FROM meeting_pages WHERE id = ?").get(page.id);
  const reading = page.reading ? JSON.stringify(page.reading) : null;
  db.prepare(`
    INSERT INTO meeting_pages(
      id, meeting_id, source, file_path, width, height, start_ms, spans_json, text, boxes_json, reading_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      file_path = excluded.file_path,
      width = excluded.width,
      height = excluded.height,
      start_ms = excluded.start_ms,
      spans_json = excluded.spans_json,
      text = excluded.text,
      boxes_json = excluded.boxes_json,
      reading_json = excluded.reading_json,
      updated_at = excluded.updated_at
  `).run(
    page.id, page.meetingId, page.source, page.filePath, page.width, page.height, Math.max(0, Math.round(page.startMs)),
    JSON.stringify(page.spans ?? []), page.text ?? "", JSON.stringify(page.boxes ?? []), reading, timestamp, timestamp
  );
  if (!previous || previous.text !== (page.text ?? "") || previous.reading_json !== reading) reindexMeetingPages(db, page.meetingId);
  return loadMeetingPage(page.id);
}

export function deleteMeetingPage(id) {
  const db = openDatabase();
  const page = loadMeetingPage(id);
  if (!page) return null;
  db.prepare("DELETE FROM meeting_pages WHERE id = ?").run(id);
  reindexMeetingPages(db, page.meetingId);
  return page;
}

/** 画面文字的搜索命中：每场会议给出第一处，供侧栏说明「为什么搜到它」并直接打开那一页。 */
export function searchMeetingPages(query) {
  const terms = parseSearchTerms(query);
  if (!terms.length) return [];
  const hits = new Map();
  const rows = openDatabase().prepare(`
    SELECT p.* FROM meeting_pages p JOIN meetings m ON m.id = p.meeting_id
    WHERE m.deleted_at IS NULL ORDER BY p.start_ms ASC
  `).all();
  for (const row of rows) {
    if (hits.has(row.meeting_id)) continue;
    const page = rowToPage(row);
    const text = pageSearchSnippet(page, terms);
    if (text) hits.set(row.meeting_id, { meetingId: row.meeting_id, pageId: page.id, startMs: page.startMs, text });
  }
  return [...hits.values()];
}

/** 新建一场草稿会议并落库（meetings:create / 导入入队时各建一场）。 */
export function createMeeting(input) {
  const timestamp = nowIso();
  return saveMeeting({
    id: randomUUID(),
    title: input.title || "未命名会议",
    scheduledAt: input.scheduledAt || timestamp,
    durationSeconds: 0,
    status: "draft",
    mode: input.mode || "online",
    favorite: false,
    topicId: input.topicId ?? null,
    participants: input.participants ?? ["我"],
    tags: input.tags ?? [],
    goals: input.goals ?? [],
    notes: [],
    notesMarkdown: "",
    summary: {
      topics: [],
      keyPoints: [],
      decisions: [],
      actionItems: [],
      openQuestions: [],
      risks: [],
      nextSteps: [],
      stale: false
    },
    transcript: [],
    createdAt: timestamp,
    updatedAt: timestamp
  });
}

/** 软删除会议：只写 deleted_at 时间戳，数据仍在库中可恢复。 */
export function softDeleteMeeting(id) {
  const db = openDatabase();
  db.prepare("UPDATE meetings SET deleted_at = ?, updated_at = ? WHERE id = ?")
    .run(nowIso(), nowIso(), id);
  return true;
}

/**
 * 存储空间页用：每场会议的元数据与文字体积估算（逐字稿 + 纪要 + 笔记的字节数）。
 * 文字都在同一个 SQLite 文件里，没法按会议量出真实占用，这里给的是量级。
 */
export function listMeetingStorageRows() {
  return openDatabase().prepare(`
    SELECT m.id, m.title, m.scheduled_at, m.status, m.deleted_at,
      LENGTH(CAST(m.summary_json AS BLOB)) + LENGTH(CAST(m.notes_json AS BLOB)) + LENGTH(CAST(m.notes_markdown AS BLOB))
        + COALESCE((SELECT SUM(LENGTH(CAST(t.text AS BLOB))) FROM transcript_segments t WHERE t.meeting_id = m.id), 0) AS text_bytes
    FROM meetings m
  `).all().map((row) => ({
    id: row.id,
    title: row.title,
    scheduledAt: row.scheduled_at,
    status: row.status,
    deletedAt: row.deleted_at ?? undefined,
    textBytes: Number(row.text_bytes) || 0
  }));
}

/** 删除某会议全部音频的账目（文件已由调用方移走）；逐字稿与纪要不受影响。 */
export function deleteMeetingAudioRecords(meetingId) {
  const db = openDatabase();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM audio_chunks WHERE meeting_id = ?").run(meetingId);
    db.prepare("DELETE FROM audio_assets WHERE meeting_id = ?").run(meetingId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 永久删除一场「最近删除」里的会议：只对 deleted_at 非空的行生效，正常会议原样返回 false。
 * 逐字稿、音频账目随外键级联删除；声纹样本已与会议解耦，保留在声纹簿里。
 */
export function purgeDeletedMeeting(id) {
  const db = openDatabase();
  db.exec("BEGIN");
  try {
    const removed = db.prepare("DELETE FROM meetings WHERE id = ? AND deleted_at IS NOT NULL").run(id).changes > 0;
    if (removed) {
      db.prepare("DELETE FROM meeting_search_docs WHERE meeting_id = ?").run(id);
      db.prepare("DELETE FROM jobs WHERE meeting_id = ?").run(id);
    }
    db.exec("COMMIT");
    return removed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 从回收站恢复会议（清空 deleted_at）。 */
export function restoreMeeting(id) {
  const db = openDatabase();
  db.prepare("UPDATE meetings SET deleted_at = NULL, updated_at = ? WHERE id = ?")
    .run(nowIso(), id);
  return loadMeeting(id);
}

const TOPIC_COLORS = new Set(["coral", "amber", "sage", "sky", "violet", "slate"]);
const normalizeTopicColor = (color) => (TOPIC_COLORS.has(color) ? color : "coral");

function rowToTopic(row) {
  return {
    id: row.id,
    name: row.name,
    color: normalizeTopicColor(row.color),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** 列出全部侧栏会议主题（按排序顺序）。 */
export function listTopics() {
  const db = openDatabase();
  return db.prepare("SELECT * FROM meeting_topics ORDER BY sort_order ASC, created_at ASC").all().map(rowToTopic);
}

/** 新建侧栏会议主题。 */
export function createTopic(input) {
  const name = String(input?.name ?? "").trim().slice(0, 32);
  if (!name) throw new Error("请输入主题名称。");
  const color = normalizeTopicColor(input?.color);
  const db = openDatabase();
  const timestamp = nowIso();
  const maxOrder = db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM meeting_topics").get()?.max_order ?? -1;
  const id = randomUUID();
  db.prepare(`
    INSERT INTO meeting_topics(id, name, color, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name, color, maxOrder + 1, timestamp, timestamp);
  return rowToTopic(db.prepare("SELECT * FROM meeting_topics WHERE id = ?").get(id));
}

/** 修改主题名称或色标。 */
export function updateTopic(id, input) {
  const db = openDatabase();
  const existing = db.prepare("SELECT * FROM meeting_topics WHERE id = ?").get(id);
  if (!existing) throw new Error("主题不存在。");
  const name = input?.name !== undefined ? String(input.name).trim().slice(0, 32) : existing.name;
  if (!name) throw new Error("主题名称不能为空。");
  const color = input?.color !== undefined ? normalizeTopicColor(input.color) : normalizeTopicColor(existing.color);
  const timestamp = nowIso();
  db.prepare("UPDATE meeting_topics SET name = ?, color = ?, updated_at = ? WHERE id = ?")
    .run(name, color, timestamp, id);
  return rowToTopic(db.prepare("SELECT * FROM meeting_topics WHERE id = ?").get(id));
}

/** 删除主题：仅解除关联会议的主题归属，绝不删除任何会议；学到的词汇跟着会议回到未归类。 */
export function deleteTopic(id) {
  const db = openDatabase();
  if (transactionInProgress) {
    db.prepare("UPDATE meetings SET topic_id = NULL WHERE topic_id = ?").run(id);
    releaseTopicVocabulary(db, id);
    db.prepare("DELETE FROM meeting_topics WHERE id = ?").run(id);
    return true;
  }
  transactionInProgress = true;
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE meetings SET topic_id = NULL WHERE topic_id = ?").run(id);
    releaseTopicVocabulary(db, id);
    db.prepare("DELETE FROM meeting_topics WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    transactionInProgress = false;
    throw error;
  }
  transactionInProgress = false;
  return true;
}

/** 原子更新单场会议的所属主题（支持拖拽改主题或移出主题，避免重写全部转写段落）。 */
export function assignMeetingTopic(meetingId, topicId) {
  const db = openDatabase();
  const nextTopicId = topicId ? String(topicId) : null;
  if (nextTopicId) {
    const exists = db.prepare("SELECT 1 FROM meeting_topics WHERE id = ?").get(nextTopicId);
    if (!exists) throw new Error("目标主题不存在。");
  }
  db.prepare("UPDATE meetings SET topic_id = ?, updated_at = ? WHERE id = ?")
    .run(nextTopicId, nowIso(), meetingId);
  return loadMeeting(meetingId);
}

/** 主题被删除时，学到的词汇并入未归类（与会议的去向一致），重复的词条保留未归类里已有的那条。 */
function releaseTopicVocabulary(db, topicId) {
  db.prepare("UPDATE OR IGNORE topic_vocabulary SET scope = '' WHERE scope = ?").run(topicId);
  db.prepare("DELETE FROM topic_vocabulary WHERE scope = ?").run(topicId);
}

function rowToVocabularyEntry(row) {
  return {
    id: row.id,
    topicId: row.scope || null,
    term: row.term,
    wrong: row.wrong,
    count: row.count,
    active: Boolean(row.active),
    updatedAt: row.updated_at
  };
}

/**
 * 词汇记忆的作用域：有主题的会议按主题记，未归类的会议共用一份。
 * 同时带回确定词边界用的已知人名（参会人与已命名的发言人）。
 */
export function meetingVocabularyContext(meetingId) {
  const db = openDatabase();
  const row = db.prepare("SELECT topic_id, participants_json FROM meetings WHERE id = ?").get(meetingId);
  if (!row) return null;
  let participants = [];
  try { participants = JSON.parse(row.participants_json || "[]"); } catch { participants = []; }
  const speakers = db.prepare("SELECT DISTINCT speaker_name FROM transcript_segments WHERE meeting_id = ?").all(meetingId)
    .map((item) => item.speaker_name);
  return { topicId: row.topic_id || null, names: [...participants, ...speakers].filter((name) => typeof name === "string" && name.trim()) };
}

/** 某个主题（null 为未归类）已经生效的词汇，最近用到的在前。 */
export function listTopicVocabulary(topicId) {
  const db = openDatabase();
  return db.prepare("SELECT * FROM topic_vocabulary WHERE scope = ? AND active = 1 ORDER BY updated_at DESC, term ASC")
    .all(topicId || "").map(rowToVocabularyEntry);
}

/** 各主题已生效的词数（设置页用）。 */
export function countTopicVocabulary() {
  const db = openDatabase();
  return db.prepare("SELECT scope, COUNT(*) AS total FROM topic_vocabulary WHERE active = 1 GROUP BY scope").all()
    .map((row) => ({ topicId: row.scope || null, count: row.total }));
}

/**
 * 把一批合格的词条记进某个主题，返回这次刚生效的词条。
 * 规则（几次生效）在 services/vocabulary-learning.mjs，这里只负责读写。
 */
export function recordTopicVocabulary(topicId, observations, applyObservations, { explicit = false } = {}) {
  if (!observations.length) return [];
  const db = openDatabase();
  const scope = topicId || "";
  const select = db.prepare("SELECT * FROM topic_vocabulary WHERE scope = ? AND term = ? AND wrong = ?");
  // 词按标准写法累计次数，所以要带上这些词已有的全部词条，而不只是这次出现的那几条。
  const byTerm = db.prepare("SELECT * FROM topic_vocabulary WHERE scope = ? AND term = ?");
  const existing = [...new Set(observations.map((observation) => observation.term))]
    .flatMap((term) => byTerm.all(scope, term).map(rowToVocabularyEntry));
  const { entries, learned } = applyObservations(existing, observations, { explicit });
  const timestamp = nowIso();
  const upsert = db.prepare(`
    INSERT INTO topic_vocabulary(id, scope, term, wrong, count, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, term, wrong) DO UPDATE SET
      count = excluded.count, active = excluded.active, updated_at = excluded.updated_at
  `);
  for (const entry of entries) {
    upsert.run(entry.id ?? randomUUID(), scope, entry.term, entry.wrong, entry.count, entry.active ? 1 : 0, timestamp, timestamp);
  }
  return learned.map((entry) => rowToVocabularyEntry(select.get(scope, entry.term, entry.wrong)));
}

/**
 * 忘掉指定词条所属的词（撤销刚学到的词，或在设置里删除）。同一个词在该主题下的全部记录一起删，
 * 包括还没生效的累计次数——否则下次只改一次就又会被记住。返回忘掉的词数。
 */
export function forgetTopicVocabulary(ids) {
  const db = openDatabase();
  const find = db.prepare("SELECT scope, term FROM topic_vocabulary WHERE id = ?");
  const remove = db.prepare("DELETE FROM topic_vocabulary WHERE scope = ? AND term = ?");
  let removed = 0;
  for (const id of ids) {
    const row = find.get(id);
    if (!row) continue;
    remove.run(row.scope, row.term);
    removed += 1;
  }
  return removed;
}

/**
 * 记录一条音频块账目（recordings:append 写盘成功后调用），
 * 用于审计"哪些字节写到了哪个文件"，stop 改名后由 finalizeAudioPath 统一更新路径。
 */
export function appendAudioChunk(record) {
  const db = openDatabase();
  db.prepare(`
    INSERT INTO audio_chunks(
      id, meeting_id, session_id, track, sequence, byte_length, path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    record.meetingId,
    record.sessionId,
    record.track,
    record.sequence,
    record.byteLength,
    record.path,
    nowIso()
  );
}

/** 录音完成后把该会话该轨的块记录路径从 .partial 批量改写为最终文件路径。 */
export function finalizeAudioPath(sessionId, track, targetPath) {
  openDatabase().prepare(`
    UPDATE audio_chunks SET path = ?
    WHERE session_id = ? AND track = ?
  `).run(targetPath, sessionId, track);
}

/**
 * 列出异常退出后仍指向 .partial 的录音会话（按 session+track 去重）。
 * 启动时由 recording-recovery 尝试修复并登记为可播放资产。
 */
export function listPendingAudioChunks() {
  return openDatabase().prepare(`
    SELECT session_id AS sessionId, track, MIN(path) AS path, MIN(meeting_id) AS meetingId
    FROM audio_chunks
    WHERE path LIKE '%.partial'
    GROUP BY session_id, track
  `).all();
}

/** 汇总某会议全部音频文件路径（录音块 + 导入/播放资产，去重），导出 zip 与"打开所在位置"用。 */
export function listMeetingAudioPaths(meetingId) {
  const db = openDatabase();
  const chunkPaths = db.prepare(`
    SELECT DISTINCT path FROM audio_chunks
    WHERE meeting_id = ? ORDER BY path
  `).all(meetingId).map((row) => row.path);
  const assetPaths = db.prepare(`
    SELECT path, playback_path FROM audio_assets
    WHERE meeting_id = ? ORDER BY created_at
  `).all(meetingId).flatMap((row) => [row.path, row.playback_path].filter(Boolean));
  return Array.from(new Set([...chunkPaths, ...assetPaths]));
}

/** 查询超过保留期、状态为 complete 的会议音频路径（含播放副本），供启动清理使用。 */
export function listExpiredAudioPaths(retentionDays) {
  return openDatabase().prepare(`
    SELECT path FROM (
      SELECT DISTINCT ac.path AS path FROM audio_chunks ac JOIN meetings m ON m.id = ac.meeting_id
      WHERE m.status = 'complete' AND julianday('now') - julianday(m.updated_at) >= ?
      UNION
      SELECT DISTINCT aa.path AS path FROM audio_assets aa JOIN meetings m ON m.id = aa.meeting_id
      WHERE m.status = 'complete' AND julianday('now') - julianday(m.updated_at) >= ?
      UNION
      SELECT DISTINCT aa.playback_path AS path FROM audio_assets aa JOIN meetings m ON m.id = aa.meeting_id
      WHERE aa.playback_path IS NOT NULL AND m.status = 'complete' AND julianday('now') - julianday(m.updated_at) >= ?
    )
  `).all(retentionDays, retentionDays, retentionDays).map((row) => row.path);
}

/** 物理删除音频文件后，清理对应的块与资产记录，避免数据库指向不存在的文件。 */
export function deleteAudioPathRecord(audioPath) {
  openDatabase().prepare("DELETE FROM audio_chunks WHERE path = ?").run(audioPath);
  openDatabase().prepare("DELETE FROM audio_assets WHERE path = ? OR playback_path = ?").run(audioPath, audioPath);
}

/**
 * 新增或更新音频资产（录音轨或导入文件）。导入流水线分阶段多次调用：
 * 先登记归档路径，之后补写播放副本路径、时长等字段。
 * @returns {object} 带 id 的资产对象
 */
export function saveAudioAsset(asset) {
  const id = asset.id || randomUUID();
  openDatabase().prepare(`
    INSERT INTO audio_assets(
      id, meeting_id, track, source_type, original_name, mime_type,
      path, playback_path, byte_length, duration_ms, created_at, timeline_offset_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      playback_path = excluded.playback_path,
      byte_length = excluded.byte_length,
      duration_ms = excluded.duration_ms,
      timeline_offset_ms = COALESCE(excluded.timeline_offset_ms, audio_assets.timeline_offset_ms)
  `).run(
    id, asset.meetingId, asset.track || "mixed", asset.sourceType || "recording",
    asset.originalName, asset.mimeType || null, asset.path, asset.playbackPath || null,
    asset.byteLength || 0, asset.durationMs ?? null, asset.createdAt || nowIso(),
    Number.isFinite(asset.timelineOffsetMs) ? Math.round(asset.timelineOffsetMs) : null
  );
  return { ...asset, id };
}

/** 列出某会议全部音频资产（recordings:assets 调用，供播放器生成 minuteflow-media:// 地址）。 */
export function listMeetingAudioAssets(meetingId) {
  return openDatabase().prepare(`
    SELECT * FROM audio_assets WHERE meeting_id = ? ORDER BY created_at
  `).all(meetingId).map((row) => ({
    id: row.id,
    meetingId: row.meeting_id,
    track: row.track,
    sourceType: row.source_type,
    originalName: row.original_name,
    mimeType: row.mime_type ?? undefined,
    path: row.path,
    playbackPath: row.playback_path ?? undefined,
    byteLength: row.byte_length,
    durationMs: row.duration_ms ?? undefined,
    timelineOffsetMs: row.timeline_offset_ms ?? undefined,
    createdAt: row.created_at
  }));
}

/** 按 UUID 读取单个音频资产（minuteflow-media 协议处理器调用），不存在返回 null。 */
export function loadAudioAsset(id) {
  return listMeetingAudioAssetsByRows(openDatabase().prepare("SELECT * FROM audio_assets WHERE id = ?").all(id))[0] || null;
}

/**
 * 保存一场会议中一个已命名发言人的声纹。同一会议/标签/模型重复学习时覆盖旧向量，
 * 其他会议的样本继续保留，识别时按姓名聚合以提高抗噪性。
 */
export function saveVoiceprintSample(sample) {
  const vector = Float32Array.from(sample.embedding ?? []);
  if (!sample.name?.trim() || !sample.modelKey || !vector.length) {
    throw new Error("声纹样本不完整。");
  }
  const timestamp = nowIso();
  const bytes = new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
  openDatabase().prepare(`
    INSERT INTO voiceprint_samples(
      id, name, model_key, dimension, embedding, source_meeting_id,
      source_speaker_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_meeting_id, source_speaker_id, model_key) DO UPDATE SET
      name = excluded.name,
      dimension = excluded.dimension,
      embedding = excluded.embedding,
      updated_at = excluded.updated_at
  `).run(
    sample.id || randomUUID(), sample.name.trim(), sample.modelKey, vector.length, bytes,
    sample.sourceMeetingId, sample.sourceSpeakerId, timestamp, timestamp
  );
  return { name: sample.name.trim(), modelKey: sample.modelKey, dimension: vector.length, updatedAt: timestamp };
}

/** 读取匹配用的原始本地声纹样本；只在主进程内部使用，不经 IPC 暴露向量。 */
export function listVoiceprintSamples(modelKey) {
  const rows = modelKey
    ? openDatabase().prepare("SELECT * FROM voiceprint_samples WHERE model_key = ? ORDER BY updated_at DESC").all(modelKey)
    : openDatabase().prepare("SELECT * FROM voiceprint_samples ORDER BY updated_at DESC").all();
  return rows.flatMap((row) => {
    const bytes = row.embedding;
    if (!bytes || bytes.byteLength !== row.dimension * Float32Array.BYTES_PER_ELEMENT) return [];
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return [{
      id: row.id,
      name: row.name,
      modelKey: row.model_key,
      embedding: new Float32Array(copy),
      sourceMeetingId: row.source_meeting_id,
      sourceSpeakerId: row.source_speaker_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }];
  });
}

/** 给渲染层的声纹簿摘要：永不返回向量，只显示姓名、样本数与最近学习时间。 */
export function listVoiceprintPeople() {
  return openDatabase().prepare(`
    SELECT name, COUNT(*) AS sample_count, MAX(updated_at) AS updated_at
    FROM voiceprint_samples GROUP BY name ORDER BY updated_at DESC
  `).all().map((row) => ({
    name: row.name,
    sampleCount: Number(row.sample_count),
    updatedAt: row.updated_at
  }));
}

/** 用户主动“忘记”姓名时删除其全部模型/会议样本。 */
export function deleteVoiceprintPerson(name) {
  return { deleted: Number(openDatabase().prepare("DELETE FROM voiceprint_samples WHERE name = ?").run(name).changes) };
}

/**
 * 声纹簿内改名：只影响后续会议的自动命名，不回写历史会议转写（与“忘记”语义一致）。
 * 目标姓名已有样本时先并入（合并两人）；同一 (会议,发言人,模型) 在两边都有样本时
 * 保留改名方，避免撞 UNIQUE(source_meeting_id, source_speaker_id, model_key)。
 */
export function renameVoiceprintPerson(fromName, toName) {
  const db = openDatabase();
  db.prepare(`
    DELETE FROM voiceprint_samples WHERE name = ? AND EXISTS (
      SELECT 1 FROM voiceprint_samples AS s
      WHERE s.name = ?
        AND s.source_meeting_id = voiceprint_samples.source_meeting_id
        AND s.source_speaker_id = voiceprint_samples.source_speaker_id
        AND s.model_key = voiceprint_samples.model_key
    )
  `).run(toName, fromName);
  const result = db.prepare("UPDATE voiceprint_samples SET name = ?, updated_at = ? WHERE name = ?")
    .run(toName, nowIso(), fromName);
  return {
    renamed: Number(result.changes),
    sampleCount: Number(db.prepare("SELECT COUNT(*) AS count FROM voiceprint_samples WHERE name = ?").all(toName)[0]?.count ?? 0)
  };
}

function listMeetingAudioAssetsByRows(rows) {
  return rows.map((row) => ({
    id: row.id, meetingId: row.meeting_id, track: row.track, sourceType: row.source_type,
    originalName: row.original_name, mimeType: row.mime_type ?? undefined, path: row.path,
    playbackPath: row.playback_path ?? undefined, byteLength: row.byte_length,
    durationMs: row.duration_ms ?? undefined, timelineOffsetMs: row.timeline_offset_ms ?? undefined,
    createdAt: row.created_at
  }));
}

/** jobs 行转任务对象：固定列之外的字段从 payload_json 还原展开。 */
function rowToJob(row) {
  if (!row) return null;
  const payload = safeJson(row.payload_json, {});
  return {
    id: row.id,
    meetingId: row.meeting_id ?? undefined,
    type: row.type,
    status: row.status,
    progress: row.progress,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...payload
  };
}

/**
 * 新增或更新后台任务（导入队列每推进一个阶段就写一次，写库副作用）。
 * 白名单字段进独立列，其余（sourcePath、stage、各 *Complete 标记等）序列化进 payload_json。
 * @returns {object} 落库后的任务对象
 */
export function saveJob(job) {
  const timestamp = nowIso();
  const id = job.id || randomUUID();
  const payload = { ...job };
  // 这些字段有独立列，从 payload 中剔除避免重复存储。
  for (const key of ["id", "meetingId", "type", "status", "progress", "error", "createdAt", "updatedAt"]) delete payload[key];
  openDatabase().prepare(`
    INSERT INTO jobs(id, meeting_id, type, status, progress, payload_json, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      meeting_id = excluded.meeting_id,
      status = excluded.status,
      progress = excluded.progress,
      payload_json = excluded.payload_json,
      error = excluded.error,
      updated_at = excluded.updated_at
  `).run(
    id, job.meetingId || null, job.type || "import", job.status || "queued",
    Number(job.progress) || 0, JSON.stringify(payload), job.error || null,
    job.createdAt || timestamp, timestamp
  );
  return loadJob(id);
}

/** 按任务 ID 读取任务对象，不存在返回 null。 */
export function loadJob(id) {
  return rowToJob(openDatabase().prepare("SELECT * FROM jobs WHERE id = ?").get(id));
}

/** 删除任务记录（仅队列展示用途；关联会议与归档音频由各自的删除/保留策略管理）。 */
export function deleteJob(id) {
  openDatabase().prepare("DELETE FROM jobs WHERE id = ?").run(id);
}

/** 按类型列出任务（默认 import），创建时间倒序，导入中心列表调用。 */
export function listJobs(type = "import") {
  return openDatabase().prepare(`
    SELECT * FROM jobs WHERE type = ? ORDER BY created_at DESC
  `).all(type).map(rowToJob);
}

/** 应用启动时调用：把上次异常退出时仍"进行中"的导入任务复位为 queued，等待队列重新领取重试。 */
export function markRunningJobsInterrupted() {
  openDatabase().prepare(`
    UPDATE jobs SET status = 'queued', error = NULL, updated_at = ?
    WHERE type = 'import' AND status IN ('copying','preparing','transcribing','diarizing','summarizing')
  `).run(nowIso());
}

/** 列出全部模型档案（stt/llm/diarization），按 kind 与名称排序；models:list 与导入流水线调用。 */
export function listModelProfiles() {
  return openDatabase().prepare("SELECT * FROM model_profiles ORDER BY kind, name").all()
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      transport: row.transport,
      baseUrl: row.base_url ?? "",
      model: row.model ?? "",
      secretId: row.secret_id ?? undefined,
      options: safeJson(row.options_json, {}),
      enabled: Boolean(row.enabled),
      isDefault: Boolean(row.is_default)
    }));
}

/** 新增或更新模型档案（models:save 调用；密钥本身存于 secrets.mjs，这里只存 secretId 引用）。
 *  智谱式多可用语义：保存即启用（enabled 默认 1），同类档案互不影响；
 *  每类恰有一个「默认档」（is_default）供未显式选模的任务兜底——保存该类第一条
 *  档案时自动成为默认，显式传 isDefault=true 则在同一事务里排他切换默认。 */
export function saveModelProfile(profile) {
  const db = openDatabase();
  const timestamp = nowIso();
  const id = profile.id || randomUUID();
  const enabled = profile.enabled === false ? 0 : 1;
  // 同类其他档案里还没有默认档时，本次保存的档案自动成为默认（保证每类始终有一个默认）。
  const hasOtherDefault = Boolean(db.prepare(
    "SELECT 1 AS one FROM model_profiles WHERE kind = ? AND is_default != 0 AND id != ? LIMIT 1"
  ).get(profile.kind, id));
  const isDefault = profile.isDefault === true || !hasOtherDefault;
  db.exec("BEGIN");
  try {
    db.prepare(`
      INSERT INTO model_profiles(
        id, name, kind, transport, base_url, model, secret_id, options_json,
        enabled, is_default, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        transport = excluded.transport,
        base_url = excluded.base_url,
        model = excluded.model,
        secret_id = excluded.secret_id,
        options_json = excluded.options_json,
        enabled = excluded.enabled,
        is_default = excluded.is_default,
        updated_at = excluded.updated_at
    `).run(
      id,
      profile.name,
      profile.kind,
      profile.transport,
      profile.baseUrl || null,
      profile.model || null,
      profile.secretId || null,
      JSON.stringify(profile.options ?? {}),
      enabled,
      isDefault ? 1 : 0,
      timestamp,
      timestamp
    );
    if (isDefault) {
      db.prepare("UPDATE model_profiles SET is_default = 0, updated_at = ? WHERE kind = ? AND id != ? AND is_default != 0")
        .run(timestamp, profile.kind, id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { ...profile, id, enabled: Boolean(enabled), isDefault: Boolean(isDefault) };
}

/** 显式设置某类的默认档（设置目录「设为默认」/任务选择器的「设为默认」调用）。
 *  默认档同类互斥：设为默认时清掉兄弟的默认位；目标不存在时抛错。 */
export function setDefaultModelProfile(kind, id) {
  const db = openDatabase();
  const row = db.prepare("SELECT id FROM model_profiles WHERE kind = ? AND id = ?").get(kind, id);
  if (!row) throw new Error("档案不存在，无法设为默认。");
  const timestamp = nowIso();
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE model_profiles SET is_default = 0, updated_at = ? WHERE kind = ? AND is_default != 0").run(timestamp, kind);
    db.prepare("UPDATE model_profiles SET is_default = 1, updated_at = ? WHERE id = ?").run(timestamp, id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { id, kind, isDefault: true };
}

/** 删除模型档案（models:delete）：同事务删除并处理默认位。
 *  删的是默认档时，同类剩余档案按名称序第一条补位；返回 secretId 供主进程清理凭据。 */
export function deleteModelProfile(id) {
  const db = openDatabase();
  const row = db.prepare("SELECT id, kind, is_default, secret_id FROM model_profiles WHERE id = ?").get(id);
  if (!row) throw new Error("档案不存在，无法删除。");
  const timestamp = nowIso();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM model_profiles WHERE id = ?").run(id);
    let nextDefaultId = null;
    if (row.is_default) {
      const next = db.prepare("SELECT id FROM model_profiles WHERE kind = ? ORDER BY name LIMIT 1").get(row.kind);
      if (next) {
        db.prepare("UPDATE model_profiles SET is_default = 1, updated_at = ? WHERE id = ?").run(timestamp, next.id);
        nextDefaultId = next.id;
      }
    }
    db.exec("COMMIT");
    return { id, kind: row.kind, secretId: row.secret_id ?? null, nextDefaultId };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 启动迁移：从「同类单启用」升级到「全部可用 + 每类默认档」。历史库里同类最多一条
 *  enabled 档案（旧互斥语义的生效档），它升级为该类的默认档；其余停用档案恢复为可用；
 *  某类没有任何启用档案时按名称序取第一条为默认。不删除任何数据，幂等可重跑。 */
export function normalizeExclusiveModelProfiles() {
  const db = openDatabase();
  const kinds = db.prepare("SELECT DISTINCT kind FROM model_profiles").all().map((row) => row.kind);
  const changed = [];
  db.exec("BEGIN");
  try {
    for (const kind of kinds) {
      const rows = db.prepare("SELECT id, enabled, is_default FROM model_profiles WHERE kind = ? ORDER BY name").all(kind);
      const alreadyMigrated = rows.some((row) => row.is_default) && rows.every((row) => row.enabled);
      if (alreadyMigrated) continue;
      const previousActive = rows.find((row) => row.enabled) || rows[0];
      for (const row of rows) {
        const nextDefault = row.id === previousActive.id ? 1 : 0;
        if (!row.enabled || row.is_default !== nextDefault) {
          db.prepare("UPDATE model_profiles SET enabled = 1, is_default = ?, updated_at = ? WHERE id = ?")
            .run(nextDefault, nowIso(), row.id);
          if (!changed.includes(row.id)) changed.push(row.id);
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return changed;
}

/** 应用启动时调用：把仍处于 recording 状态的会议标记为 interrupted（上次进程未正常结束录音的兜底）。 */
export function markInterruptedRecordings() {
  const db = openDatabase();
  db.prepare(`
    UPDATE meetings
    SET status = 'interrupted', updated_at = ?
    WHERE status = 'recording'
  `).run(nowIso());
}

/** 会议库的只读查询（跨会议问答和外部助手共用）；最近删除的会议查不到。 */
export const libraryStore = {
  topics: listTopics,
  catalog: listMeetingCatalog,
  load: (id) => {
    const meeting = loadMeeting(id);
    return meeting && !meeting.deletedAt ? meeting : null;
  },
  pages: listMeetingPages,
  match: matchMeetingTerm
};
