/**
 * 问答会话：单场问答（按会议 id）与跨会议问答（按范围）共用的内存存储和发送流程。
 *
 * 会话放在组件之外，用 useSyncExternalStore 订阅：回答流式输出期间收起面板（组件卸载）、
 * 切换会议后，进行中的请求继续写入它所属的会话，重新打开即看到最新进度；
 * 「回答中」与停止目标也按会话各自记录，A 会议作答时 B 会议照常可问。
 * 不落盘，窗口关闭即清空。
 */
import { useMemo, useSyncExternalStore } from "react";
import { citedSources, spellOutCitations, type ChatSourceIndex } from "../../shared/meeting-chat.mjs";
import type { ChatDelta, ChatReading, LibraryChatMeeting, LibraryChatScope } from "../types";
import { api } from "./api";
import { TYPEWRITER_TICK_MS, typewriterStep } from "./typewriter";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** 模型返回的思维链（只为避免混进正文而拆出，不展示）。 */
  reasoning?: string;
  pending?: boolean;
  failed?: boolean;
  /** 用户主动停止：保留已生成的内容，按正常结束呈现，不是错误。 */
  stopped?: boolean;
  /** 段落编号 → 原文，提问时的快照：之后转写再变，引用仍指向当时那一段。 */
  sources?: ChatSourceIndex;
  /** 这次读了多少段转写。 */
  reading?: ChatReading;
  /** 跨会议问答读过的会议。 */
  meetings?: LibraryChatMeeting[];
  /** 跨会议问答找到的内容超出模型窗口，只读了一部分。 */
  partial?: boolean;
  /** 跨会议问答正在做什么（来自真实的工具调用）。 */
  activity?: string;
}

export interface ChatSession {
  messages: ChatMessage[];
  /** 进行中回答的 streamId；非空即正在作答，停止按钮据此中止主进程请求。 */
  streamId: string | null;
  /** 用户点了「停止」：区分主动停止与真实失败。 */
  stopRequested: boolean;
  /** 最近一次提问的原文，供「重试」原样重发。 */
  lastPrompt: string;
}

const EMPTY_SESSION: ChatSession = { messages: [], streamId: null, stopRequested: false, lastPrompt: "" };
const sessions = new Map<string, ChatSession>();
const listeners = new Set<() => void>();

export function readChatSession(id: string) {
  return sessions.get(id) ?? EMPTY_SESSION;
}

export function writeChatSession(id: string, patch: Partial<ChatSession>) {
  sessions.set(id, { ...readChatSession(id), ...patch });
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useChatSession(id: string) {
  return useSyncExternalStore(subscribe, () => readChatSession(id));
}

/** 跨会议问答按范围各存一份会话。 */
export function libraryChatSessionId(scope: LibraryChatScope) {
  return scope.kind === "all" ? "library:all" : `library:topic:${scope.topicId}`;
}

/**
 * 会议库里该亮起哪些会议：作答中是模型真正读到的，按读到的先后排列；
 * 答完只留下被引用的。没有打开跨会议问答时为空。
 */
export function useLibraryTrail(sessionId: string | null): Map<string, { state: "reading" | "cited"; order: number }> {
  const last = useChatSession(sessionId ?? "").messages.at(-1);
  const { pending, failed, meetings, sources, text } = last ?? {};
  return useMemo(() => {
    if (pending) return new Map((meetings ?? []).map((meeting, order) => [meeting.id, { state: "reading" as const, order }]));
    if (failed || !text) return new Map();
    const cited = new Set(citedSources(text, sources ?? {}).map((source) => source.meetingId));
    return new Map([...cited].flatMap((id, order) => (id ? [[id, { state: "cited" as const, order }] as const] : [])));
    // 正文逐字铺开时不必重算：作答中只看读到的会议。
  }, [pending, failed, meetings, sources, pending ? "" : text]);
}

function newId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export type ChatTurn = { role: "user" | "assistant"; text: string };

/**
 * 带给模型的历史：失败和没有内容的回答不算数，对应的提问也一并去掉。
 * 跨会议的编号只在一次回答内有效，带过去时写成会议名和时间。
 */
export function chatHistory(messages: ChatMessage[]): ChatTurn[] {
  return messages.flatMap((message, index): ChatTurn[] => {
    if (message.role === "assistant") {
      if (message.failed || !message.text) return [];
      const crossMeeting = Object.values(message.sources ?? {}).some((source) => source.meetingId);
      return [{ role: message.role, text: crossMeeting ? spellOutCitations(message.text, message.sources ?? {}) : message.text }];
    }
    const answer = messages[index + 1];
    return !answer || answer.failed || !answer.text ? [] : [{ role: message.role, text: message.text }];
  });
}

export interface ChatAnswer {
  answer: string;
  reasoning?: string;
  reading?: ChatReading;
  sources?: ChatSourceIndex;
  meetings?: LibraryChatMeeting[];
  partial?: boolean;
}

/**
 * 发送一次提问并把回答写进会话。
 * @param request 真正的请求；增量经 onDelta 送回，界面按打字机节奏铺开
 * @returns 失败时为 false，调用方把问题放回输入框
 */
export async function askInSession({ sessionId, question, sources, request }: {
  sessionId: string;
  question: string;
  sources?: ChatSourceIndex;
  request(input: {
    history: ChatTurn[];
    streamId: string;
    onDelta(delta: ChatDelta): void;
  }): Promise<ChatAnswer>;
}): Promise<boolean> {
  const previous = readChatSession(sessionId).messages;
  const pendingId = newId();
  // 渲染层先定 streamId，停止按钮才能在首个增量到达前就生效。
  const streamId = newId();
  writeChatSession(sessionId, {
    streamId,
    stopRequested: false,
    lastPrompt: question,
    messages: [
      ...previous,
      { id: newId(), role: "user", text: question },
      { id: pendingId, role: "assistant", text: "", pending: true, sources }
    ]
  });
  const stopRequested = () => readChatSession(sessionId).stopRequested;
  const patchPending = (patch: (message: ChatMessage) => ChatMessage) => writeChatSession(sessionId, {
    messages: readChatSession(sessionId).messages.map((message) => (message.id === pendingId ? patch(message) : message))
  });

  // 打字机平滑队列：传输层增量先入缓冲，约 40 字/秒起步、随缓冲增大提速（160 字/秒封顶），
  // 标点处断句小停，带自然呼吸而不是机械节拍器。
  let buffer = "";
  let drainTimer: number | null = null;
  let pauseTicks = 0;
  const stopDrain = () => {
    if (drainTimer !== null) window.clearInterval(drainTimer);
    drainTimer = null;
    buffer = "";
  };
  const startDrain = () => {
    if (drainTimer !== null || !buffer) return;
    drainTimer = window.setInterval(() => {
      if (pauseTicks > 0) { pauseTicks -= 1; return; }
      const step = typewriterStep(buffer);
      if (!step) return;
      buffer = buffer.slice(step.emit.length);
      pauseTicks = Math.max(pauseTicks, step.pauseTicks);
      patchPending((message) => ({ ...message, text: message.text + step.emit, activity: undefined }));
      if (!buffer && drainTimer !== null) {
        window.clearInterval(drainTimer);
        drainTimer = null;
      }
    }, TYPEWRITER_TICK_MS);
  };

  try {
    const result = await request({
      history: chatHistory(previous),
      streamId,
      onDelta(delta) {
        if (delta.activity || delta.meetings || delta.sources || delta.reset) {
          // 模型在查资料前说的话（「我先找一下……」）不是回答，查完重新开始写。
          if (delta.reset) stopDrain();
          patchPending((message) => ({
            ...message,
            ...(delta.reset ? { text: "" } : {}),
            ...(delta.activity ? { activity: delta.activity } : {}),
            ...(delta.meetings ? { meetings: delta.meetings } : {}),
            ...(delta.sources ? { sources: { ...message.sources, ...delta.sources } } : {})
          }));
        }
        buffer += delta.content ?? "";
        startDrain();
      }
    });
    // 流结束后等平滑队列吐完再落最终结果。请求此时已经结束，「停止」只能截断缓冲队列。
    await new Promise<void>((resolve) => {
      const check = () => {
        if (stopRequested()) stopDrain();
        if (!buffer && drainTimer === null) resolve();
        else window.setTimeout(check, 30);
      };
      check();
    });
    const stopped = stopRequested();
    patchPending((message) => ({
      ...message,
      ...(stopped ? { stopped: true } : { text: result.answer, reasoning: result.reasoning || undefined }),
      reading: result.reading,
      partial: result.partial,
      sources: result.sources ?? message.sources,
      meetings: result.meetings ?? message.meetings,
      activity: undefined,
      pending: false,
      failed: false
    }));
    return true;
  } catch (error) {
    stopDrain();
    const aborted = stopRequested()
      || (error as { name?: string })?.name === "AbortError"
      || /abort/i.test(String((error as Error)?.message ?? ""));
    if (aborted) {
      // 主动停止是用户的决定，不是失败：保留已生成的内容并标「已停止」。
      patchPending((message) => ({ ...message, activity: undefined, pending: false, failed: false, stopped: true }));
      return true;
    }
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/^Error invoking remote method '[^']+':\s*/, "");
    patchPending((message) => ({ ...message, text: reason, activity: undefined, pending: false, failed: true }));
    return false;
  } finally {
    writeChatSession(sessionId, { streamId: null, stopRequested: false });
  }
}

/** 停止当前回答：通知主进程中止请求，界面由 askInSession 收尾。 */
export function stopChatAnswer(sessionId: string) {
  const { streamId } = readChatSession(sessionId);
  if (!streamId) return;
  writeChatSession(sessionId, { stopRequested: true });
  void api.chat.cancel(streamId).catch(() => {});
}

/** 取出要重问的问题，并移除失败或被停止的那一轮。 */
export function takeRetryPrompt(sessionId: string) {
  const { lastPrompt, messages, streamId } = readChatSession(sessionId);
  if (!lastPrompt || streamId) return null;
  const last = messages.at(-1);
  if (last?.role === "assistant" && (last.failed || last.stopped)) {
    writeChatSession(sessionId, { messages: messages.slice(0, -2) });
  }
  return lastPrompt;
}
