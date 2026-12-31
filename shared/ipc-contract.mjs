/**
 * 渲染层 ⇄ 主进程 IPC 契约（单一事实来源）。
 *
 * 每个 invoke 通道在这里声明参数元组的 zod schema。主进程的 trustedHandle
 * 在调用业务处理函数之前先按契约校验参数：形状不符直接拒绝，不让任意对象
 * 进入文件系统、数据库或模型请求。
 *
 * 设计取舍：
 *  - 只约束「边界形状」（类型、必填字段、长度上限），业务语义仍由各 handler
 *    负责；大对象（Meeting、ModelProfile）使用 looseObject 允许演进字段。
 *  - 可选字段统一 nullish：渲染层历史上会传 undefined / null / 省略三种形式。
 *  - 渲染层类型仍由 src/types.ts 的 MeetingAPI 描述；scripts/static-check.mjs
 *    负责核对 preload、契约与主进程 handler 三方的通道集合完全一致。
 */
import { z } from "zod";

const id = z.string().min(1).max(200);
const optionalId = id.nullish().or(z.literal(""));
const shortText = z.string().max(2_000);
const binary = z.custom(
  (value) => value instanceof ArrayBuffer || ArrayBuffer.isView(value),
  { message: "需要二进制数据" }
);
const track = z.enum(["microphone", "system", "mixed"]);
const loose = (shape = {}) => z.looseObject(shape);
const none = z.tuple([]);

/** @type {Record<string, z.ZodTuple>} */
export const IPC_CONTRACT = {
  // —— 会议 ——
  "meetings:list": z.tuple([z.string().max(500).nullish(), z.boolean().nullish()]),
  "meetings:get": z.tuple([id]),
  "meetings:create": z.tuple([loose()]),
  "meetings:save": z.tuple([loose({ id })]),
  "meetings:delete": z.tuple([id]),
  "meetings:restore": z.tuple([id]),
  "meetings:set-topic": z.tuple([id, optionalId]),
  "meetings:open-items": z.tuple([id]),

  // —— 侧栏主题 ——
  "topics:list": none,
  "topics:create": z.tuple([loose({ name: z.string().min(1).max(64), color: z.string().max(32).nullish() })]),
  "topics:update": z.tuple([id, loose({ name: z.string().max(64).nullish(), color: z.string().max(32).nullish() })]),
  "topics:delete": z.tuple([id]),

  // —— 声纹簿 ——
  "vocabulary:learn": z.tuple([loose({
    meetingId: id,
    source: z.enum(["edit", "replace", "replace-all", "speaker"]),
    before: z.string().max(20_000).nullish(),
    after: z.string().max(20_000).nullish(),
    wrong: z.string().max(200).nullish(),
    right: z.string().max(200).nullish()
  })]),
  "vocabulary:list": z.tuple([optionalId]),
  "vocabulary:counts": none,
  "vocabulary:forget": z.tuple([z.array(id).max(200)]),
  "voiceprints:list": none,
  "voiceprints:forget": z.tuple([shortText]),
  "voiceprints:rename": z.tuple([shortText, shortText]),
  "voiceprints:enroll": z.tuple([loose({ meetingId: id, speakerId: id, name: shortText })]),

  // —— 录音 ——
  "recordings:start": z.tuple([id]),
  "recordings:append": z.tuple([loose({
    meetingId: id,
    sessionId: id,
    track,
    sequence: z.number().int().nonnegative(),
    data: binary,
    mimeType: z.string().max(100).nullish()
  })]),
  "recordings:stop": z.tuple([loose({
    meetingId: id,
    sessionId: id,
    durationSeconds: z.number().nonnegative(),
    endMs: z.number().nonnegative().nullish(),
    transcriptionBackfill: loose({ ranges: z.array(loose()) }).nullish(),
    refineTracks: z.array(loose({
      track: z.enum(["microphone", "system"]),
      offsetMs: z.number().nonnegative()
    })).max(2).nullish()
  })]),
  "recordings:refine-status": z.tuple([id]),
  "recordings:abort": z.tuple([loose({ meetingId: id, sessionId: id })]),
  "recordings:open": z.tuple([id]),
  "recordings:assets": z.tuple([id]),
  "recordings:waveform": z.tuple([id]),

  // —— 转写 ——
  "transcription:chunk": z.tuple([loose({
    profileId: optionalId,
    data: binary,
    // 只接受纯文件名：主进程用它拼临时路径，带路径分隔符的值一律拒收。
    fileName: z.string().min(1).max(200).refine((value) => !/[\\/]/.test(value) && value !== "..", "fileName must be a bare file name"),
    language: z.string().max(40).nullish(),
    startMs: z.number(),
    endMs: z.number(),
    track: track.nullish(),
    meetingId: optionalId,
    glossary: z.array(z.string()).nullish(),
    previousText: z.string().nullish()
  })]),
  "transcription:preview-start": z.tuple([loose({ meetingId: id })]),
  "transcription:preview": z.tuple([loose({ meetingId: id, samples: binary })]),
  "transcription:speakers-start": z.tuple([loose({ meetingId: id, track: z.enum(["microphone", "system"]) })]),
  "transcription:name-speaker": z.tuple([loose({ meetingId: id, speakerId: z.string().min(1).max(120), name: z.string().trim().min(1).max(80), remember: z.boolean() })]),
  "transcription:speakers": z.tuple([loose({ meetingId: id, samples: binary, atMs: z.number().min(0), final: z.boolean().optional() })]),
  "transcription:correct": z.tuple([loose({ meetingId: id, profileId: optionalId })]),
  "transcription:retranscribe-segment": z.tuple([loose({ meetingId: id, segmentId: id, sttProfileId: optionalId })]),

  // —— 收录画面 ——
  "pages:list": z.tuple([id]),
  "pages:sources": none,
  "pages:capture": z.tuple([id, z.boolean()]),
  "pages:add": z.tuple([loose({
    meetingId: id,
    source: z.enum(["screen", "shot", "photo"]),
    image: binary,
    startMs: z.number().min(0),
    seenMs: z.number().min(0)
  })]),
  "pages:delete": z.tuple([id]),
  "pages:read-image": z.tuple([id, id]),
  "pages:cancel-reading": z.tuple([id]),
  "pages:test-image-input": z.tuple([id]),
  "pages:search": z.tuple([z.string().max(500)]),

  // —— 纪要 ——
  "summary:generate": z.tuple([loose({
    meetingId: id,
    importJobId: optionalId,
    profileId: optionalId,
    final: z.boolean().nullish(),
    input: loose({ transcript: z.array(z.unknown()) })
  })]),
  "summary:regenerate-section": z.tuple([loose({ meetingId: id })]),
  "summary:refine-key-points": z.tuple([loose({ meetingId: id })]),
  "summary:generate-visual": z.tuple([loose({ meetingId: id })]),
  "summary:rephrase": z.tuple([loose({
    message: z.string().min(1).max(20_000), instruction: z.string().min(1).max(500), people: z.array(z.string().max(120)).max(200).nullish(), profileId: optionalId
  })]),
  "summary:edit": z.tuple([loose({ meetingId: id, instruction: z.string().min(1).max(1_000), summary: loose(), profileId: optionalId })]),
  "summary:revisions": z.tuple([id]),
  "summary:cancel": z.tuple([id]),

  // —— AI 问答 ——
  "chat:send": z.tuple([loose({
    question: z.string().max(20_000),
    history: z.array(z.unknown()).nullish(),
    context: z.unknown(),
    profileId: optionalId,
    streamId: z.string().max(200).nullish()
  })]),
  "chat:ask-library": z.tuple([loose({
    question: z.string().max(20_000),
    history: z.array(z.unknown()).nullish(),
    scope: z.union([z.object({ kind: z.literal("all") }), z.object({ kind: z.literal("topic"), topicId: id })]),
    profileId: optionalId,
    streamId: z.string().max(200).nullish()
  })]),
  "chat:cancel": z.tuple([z.string().max(200)]),

  // —— 模型档案 ——
  "models:list": none,
  "models:save": z.tuple([loose({ kind: z.string() }), z.string().max(10_000).nullish()]),
  "models:set-default": z.tuple([z.string().max(40), z.string().max(200)]),
  "models:delete": z.tuple([id]),
  "models:test": z.tuple([loose(), z.string().max(10_000).nullish()]),
  "models:list-models": z.tuple([loose(), z.string().max(10_000).nullish()]),
  "models:delete-secret": z.tuple([id]),
  "models:scan-local": none,
  "models:choose-local": z.tuple([z.string().max(40).nullish()]),
  "models:scan-diarization": none,
  "models:catalog": none,
  "models:downloaded": none,
  "models:trash-downloaded": z.tuple([z.string().min(1).max(4_096)]),
  "models:download": z.tuple([id]),
  "models:download-url": z.tuple([z.string().min(1).max(4_096)]),

  // —— 笔记 / 导入 / 导出 ——
  "notes:import-markdown": none,
  "imports:choose": none,
  "imports:describe-dropped": z.tuple([z.array(z.string().max(4_096)).max(500)]),
  "imports:enqueue": z.tuple([z.array(loose({ sourcePath: z.string().max(4_096) })).min(1).max(500), loose().nullish()]),
  "imports:list": none,
  "imports:retry": z.tuple([id, optionalId, optionalId]),
  "imports:cancel": z.tuple([id]),
  "imports:skip-diarization": z.tuple([id]),
  "imports:retranscribe": z.tuple([id]),
  "imports:remove": z.tuple([id]),
  "exports:save": z.tuple([loose({ id }), z.string().max(20), loose().nullish()]),

  // —— 偏好 / 授权 / 更新 ——
  "preferences:get": none,
  "preferences:save": z.tuple([loose()]),
  "licensing:get-status": z.tuple([z.boolean().nullish()]),
  "licensing:activate": z.tuple([z.string().min(1).max(500)]),
  "licensing:deactivate": none,
  "licensing:open-checkout": z.tuple([z.string().max(100).nullish()]),
  "licensing:quote-discount": z.tuple([z.string().max(100).nullish()]),
  "licensing:open-recover": none,
  "updates:get-state": none,
  "updates:check": none,
  "updates:open-download": none,
  "updates:download": none,
  "updates:restart-to-update": none,
  "updates:cancel-download": none,

  // —— 系统 / 窗口 ——
  "system:get-permissions": none,
  "system:hardware": none,
  "system:request-microphone": none,
  "system:open-settings": z.tuple([z.string().max(40).nullish()]),
  "system:reveal-application": none,
  "assistant:status": none,
  "assistant:save": z.tuple([z.object({ enabled: z.boolean(), topicIds: z.array(id).max(500) })]),
  "assistant:install-claude": none,
  "system:compose-mail": z.tuple([loose({ subject: z.string().max(300), body: z.string().min(1).max(20_000) })]),
  "system:share-text": z.tuple([z.string().min(1).max(20_000)]),
  "system:relaunch-for-permission-setup": none,
  "window:toggle-mini": z.tuple([z.boolean()]),

  // —— 存储空间 ——
  "storage:usage": none,
  "storage:trash-meeting-audio": z.tuple([id]),
  "storage:purge-deleted": z.tuple([z.array(id).min(1).max(2_000).nullish()]),
  "storage:clear-cache": none,
  "storage:trash-model": z.tuple([z.string().min(1).max(4_096)]),
  "storage:delete-ollama-model": z.tuple([id, z.string().min(1).max(300)])
};

/** 渲染层可调用的全部 invoke 通道名。 */
export const IPC_CHANNELS = Object.freeze(Object.keys(IPC_CONTRACT));

/**
 * 按契约校验一次调用的参数。缺省的尾部可选参数会被补成 undefined 再校验，
 * 多余的参数视为违约。返回原始参数（不做 zod 变换，保持 handler 现有语义）。
 * @param {string} channel
 * @param {unknown[]} args
 */
export function validateIpcArgs(channel, args) {
  const schema = IPC_CONTRACT[channel];
  if (!schema) throw new Error(`未声明的 IPC 通道：${channel}`);
  const arity = schema.def.items.length;
  if (args.length > arity) throw new Error(`参数无效（${channel}）：多余的参数`);
  const padded = [...args, ...Array(arity - args.length).fill(undefined)];
  const result = schema.safeParse(padded);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path?.length ? `[${issue.path.join(".")}]` : "";
    throw new Error(`参数无效（${channel}${where}）：${issue?.message ?? "格式不符"}`);
  }
  return args;
}
