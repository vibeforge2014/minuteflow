/** chat:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { libraryConsentKey } from "../../shared/meeting-chat.mjs";
import { libraryStore, listMeetingPages, listModelProfiles } from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import { askLibrary } from "../services/library-chat.mjs";
import { readSecret } from "../services/secrets.mjs";
import { chatWithMeetingContext } from "../services/providers.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { loadPreferences } from "../app/preferences.mjs";
import { activeChatRequests } from "../app/state.mjs";
import { trustedHandle } from "../app/guards.mjs";

/** 提问那一刻界面上的画面：编号按同一批算，回答里的 P3 才和界面指的是同一页。 */
function readChatPages(context) {
  const wanted = new Set(Array.isArray(context.pageIds) ? context.pageIds.filter((id) => typeof id === "string") : []);
  return wanted.size && typeof context.meetingId === "string"
    ? listMeetingPages(context.meetingId).filter((page) => wanted.has(page.id))
    : [];
}

/** 「刚才说到哪了」问的是哪一段；不合法就当普通问题处理。 */
function readRecent(value) {
  const minutes = Number(value?.minutes);
  const toMs = Number(value?.toMs);
  return minutes >= 1 && minutes <= 60 && toMs >= 0 && Number.isFinite(toMs) ? { minutes, toMs } : undefined;
}

function readQuestion(payload) {
  const question = typeof payload?.question === "string" ? payload.question.trim() : "";
  if (!question) throw new Error("请输入要问的问题。");
  if (question.length > 2000) throw new Error("问题过长（最多 2000 字），请精简后再问。");
  return question;
}

/** 历史只保留最近 8 轮问答，且逐条限长，避免长会话把上下文窗口挤爆。 */
function readHistory(payload) {
  if (!Array.isArray(payload?.history)) return [];
  return payload.history
    .filter((item) => item && (item.role === "user" || item.role === "assistant")
      && typeof item.text === "string" && item.text.trim())
    .slice(-8)
    .map((item) => ({ role: item.role, text: item.text.slice(0, 4000) }));
}

function readChatProfile(payload) {
  const profiles = listModelProfiles();
  const profile = (typeof payload?.profileId === "string"
    ? profiles.find((item) => item.id === payload.profileId && item.kind === "llm")
    : undefined) ?? resolveProfile(profiles, "llm");
  if (!profile || profile.transport === "local-summary") {
    throw new Error("AI 问答需要一个在线大模型服务。请先在「设置 → AI 总结」中添加并启用，再回到这里提问。");
  }
  return profile;
}

/**
 * 运行一次流式回答：增量经 chat:delta 推送，chat:cancel 按 streamId 中止，结果由 invoke 返回。
 * @param {(onDelta: ((delta: object) => void) | null, signal?: AbortSignal) => Promise<{ content: string }>} task
 */
async function runAnswer(event, payload, profile, task) {
  const streamId = typeof payload?.streamId === "string" ? payload.streamId.slice(0, 64) : null;
  const startedAt = Date.now();
  let deltaCount = 0;
  let deltaChars = 0;
  let firstDeltaMs = 0;
  let sendErrors = 0;
  const pushDelta = streamId
    ? (delta) => {
        deltaCount += 1;
        deltaChars += (delta.content?.length ?? 0) + (delta.reasoning?.length ?? 0);
        if (deltaCount === 1) firstDeltaMs = Date.now() - startedAt;
        try { event.sender.send("chat:delta", { id: streamId, ...delta }); } catch (error) { sendErrors += 1; if (sendErrors === 1) console.log(`[chat] send error: ${error?.message ?? error}`); }
      }
    : null;
  const controller = streamId ? new AbortController() : null;
  if (streamId && controller) {
    // 同一 id 重复发送（例如重试复用）时先中止旧请求，避免两条流写进同一个气泡。
    activeChatRequests.get(streamId)?.abort();
    activeChatRequests.set(streamId, controller);
  }
  try {
    const result = await task(pushDelta, controller?.signal);
    // 诊断日志（stdout）：streamId 缺失=preload 没带回调；deltas=1 且 chars 巨大=网关忽略 stream 整包返回；
    // firstDelta 很晚=网关缓冲 SSE。渲染层是否收到取决于 chat:delta 推送是否抛错。
    console.log(`[chat] ${profile.name} id=${streamId ?? "-"} deltas=${deltaCount} chars=${deltaChars} sendErrors=${sendErrors} firstDelta=+${firstDeltaMs}ms answer=${result.content.length}字 总耗时=${Date.now() - startedAt}ms`);
    return result;
  } finally {
    if (streamId && controller && activeChatRequests.get(streamId) === controller) activeChatRequests.delete(streamId);
  }
}

export function registerChatIpc() {
  // chat:send — 右栏「AI 问答」：围绕当前会议的纪要与转写向在线大模型提问（付费功能）。
  // 复用 AI 总结启用的 LLM 档案；只传文本上下文，不上传音频；失败原样抛给气泡展示。
  trustedHandle("chat:send", async (event, payload) => {
    await requireLicense();
    const question = readQuestion(payload);
    const history = readHistory(payload);
    const raw = payload?.context ?? {};
    const context = {
      title: String(raw.title ?? ""),
      participants: Array.isArray(raw.participants) ? raw.participants.map((item) => String(item)) : [],
      goals: Array.isArray(raw.goals) ? raw.goals.map((item) => String(item)) : [],
      notes: Array.isArray(raw.notes) ? raw.notes.map((item) => String(item)) : [],
      summary: raw.summary && typeof raw.summary === "object" ? raw.summary : {},
      // 整场转写交给请求层：带多少由模型的窗口决定，不在这里截断。
      pages: readChatPages(raw),
      recent: readRecent(raw.recent),
      transcript: Array.isArray(raw.transcript) ? raw.transcript.filter((segment) => segment && typeof segment.text === "string") : []
    };
    const profile = readChatProfile(payload);
    const result = await runAnswer(event, payload, profile, (onDelta, signal) =>
      chatWithMeetingContext(profile, readSecret(profile.secretId), { question, history, context }, onDelta, signal));
    // 思考过程一并回传（无则省略）；截断上限防止异常网关塞爆会话内存。
    return {
      answer: result.content,
      reasoning: result.reasoning ? result.reasoning.slice(0, 20_000) : undefined,
      reading: result.reading,
      profileName: profile.name
    };
  });

  // chat:ask-library — 围绕一个主题或整个会议库提问（付费功能）。模型经本机只读工具查会议，
  // 找到的标题、纪要和转写片段会发给所选服务，因此每个服务地址都要先取得同意。
  trustedHandle("chat:ask-library", async (event, payload) => {
    await requireLicense();
    const question = readQuestion(payload);
    const profile = readChatProfile(payload);
    const consentKey = libraryConsentKey(profile);
    if (consentKey && !(await loadPreferences()).libraryChatConsent?.includes(consentKey)) {
      throw new Error("还没有同意把会议内容发给这个服务，请重新提问并确认。");
    }
    const scope = payload.scope.kind === "topic"
      ? { kind: "topic", topicId: payload.scope.topicId }
      : { kind: "all" };
    const result = await runAnswer(event, payload, profile, (onDelta, signal) =>
      askLibrary(profile, readSecret(profile.secretId), { question, history: readHistory(payload), scope, store: libraryStore }, onDelta ?? undefined, signal));
    return {
      answer: result.content,
      sources: result.sources,
      meetings: result.meetings,
      partial: result.partial,
      profileName: profile.name
    };
  });

  // chat:cancel — 停止一次进行中的回答（无付费墙）：中止该 streamId 的请求，
  // 渲染层把「已停止」作为正常结束呈现，不当作错误。
  trustedHandle("chat:cancel", (_event, streamId) => {
    const controller = typeof streamId === "string" ? activeChatRequests.get(streamId) : undefined;
    controller?.abort();
    return { cancelled: Boolean(controller) };
  });
}
