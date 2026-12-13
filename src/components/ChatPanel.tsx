/**
 * 右侧 AI 问答面板：围绕当前会议的转写与纪要与大模型对话。
 * - 会话按 meeting.id 存在模块级 Map 里：切换会议/收起面板不丢当次对话（不落盘，刷新即清）。
 * - 空状态在输入框上方提供建议问题，点按即发送。
 * - 请求走主进程 chat:send（需已配置在线总结服务并已激活）；失败在气泡内以错误样式呈现，可重试。
 * - 回答按 Markdown 安全渲染（与个人笔记同一管线）；思维链在传输层仍被拆分
 *   （防止内联 <think> 泄入正文），但不再提供「思考过程」展示入口。
 * - 输入区内可直接勾选本次问答使用的 LLM 档案（在线/本机 Ollama）：
 *   智谱式多可用，勾选随消息发送 profileId，不写库改默认档。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { ChatTeardropText, CheckCircle, Eraser, PaperPlaneRight, SlidersHorizontal, Square, X } from "@phosphor-icons/react";
import type { Meeting, ModelProfile } from "../types";
import { api } from "../lib/api";
import { markdownToHtml } from "../lib/markdown";
import { TYPEWRITER_TICK_MS, typewriterStep } from "../lib/typewriter";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** 模型返回的思维链/思考过程（无则省略），默认折叠展示。 */
  reasoning?: string;
  pending?: boolean;
  failed?: boolean;
  /** 用户主动停止：保留已生成的内容，按正常结束呈现，不是错误。 */
  stopped?: boolean;
}

/**
 * meeting.id → 当次会话（内存态，随窗口关闭清空）。
 *
 * 会话放在组件之外的外部存储里，用 useSyncExternalStore 订阅：回答流式输出期间收起面板
 * （组件卸载）、切换会议后，仍在进行的请求继续写入它所属的会话，重新打开即看到最新进度；
 * 「回答中」与停止目标也按会议各自记录，A 会议作答时 B 会议照常可问。
 */
interface ChatSession {
  messages: ChatMessage[];
  /** 进行中回答的 streamId；非空即该会议正在作答，停止按钮据此中止主进程请求。 */
  streamId: string | null;
  /** 用户点了「停止」：区分主动停止与真实失败。 */
  stopRequested: boolean;
  /** 最近一次失败提问的原文，供「重试」原样重发。 */
  lastFailedPrompt: string;
}

const EMPTY_SESSION: ChatSession = { messages: [], streamId: null, stopRequested: false, lastFailedPrompt: "" };
const chatSessions = new Map<string, ChatSession>();
const chatListeners = new Set<() => void>();

function readSession(meetingId: string) {
  return chatSessions.get(meetingId) ?? EMPTY_SESSION;
}

function writeSession(meetingId: string, patch: Partial<ChatSession>) {
  chatSessions.set(meetingId, { ...readSession(meetingId), ...patch });
  for (const listener of chatListeners) listener();
}

function subscribeSessions(listener: () => void) {
  chatListeners.add(listener);
  return () => { chatListeners.delete(listener); };
}

function newMessageId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** 转写 → "[mm:ss] 发言人：文本" 行；长会议只保留最近片段并注明截断。 */
function transcriptToContextText(meeting: Meeting) {
  if (meeting.transcript.length === 0) return "（本场会议还没有转写内容。）";
  const formatTime = (ms: number) => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  };
  const cap = 400;
  const segments = meeting.transcript.length > cap ? meeting.transcript.slice(-cap) : meeting.transcript;
  const body = segments.map((segment) =>
    `[${formatTime(segment.startMs)}] ${segment.speakerName}：${segment.text}`).join("\n");
  return meeting.transcript.length > cap
    ? `（仅保留最近 ${cap} 段，此前还有 ${meeting.transcript.length - cap} 段。）\n${body}`
    : body;
}

/**
 * 从纪要推导「猜你想问」：指向会议真正需要交付的东西——谁做什么、还没定下什么、
 * 已经确认了什么，而不是泛泛的「总结一下」。
 */
function suggestedQuestions(meeting: Meeting) {
  const questions: string[] = [];
  if (meeting.summary.actionItems.length > 0) questions.push("谁负责哪些事项，分别什么时候交付？");
  if (meeting.summary.openQuestions.length > 0) questions.push("还有哪些未决问题需要跟进？");
  if (meeting.summary.decisions.length > 0) questions.push("这次会议确认了哪些决定？");
  questions.push("这次会议确认了什么？", "下一步要做什么？");
  return Array.from(new Set(questions)).slice(0, 3);
}

/** 回答里的 [mm:ss] / [h:mm:ss] 时间戳 → 可点击回链（点击后跳到原文播放位置）。 */
const CITATION_PATTERN = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

function citationToMs(label: string) {
  const parts = label.split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return null;
  const seconds = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
  return seconds * 1000;
}

/**
 * 只改写 HTML 的文本节点（按标签切开处理），避免把 class/href 里的内容当成时间戳。
 * 注入的标记由本函数生成、只含数字，其余内容仍来自 markdownToHtml 的净化结果。
 */
function linkifyCitations(html: string) {
  return html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) return part;
    return part.replace(CITATION_PATTERN, (match, label: string) => {
      const ms = citationToMs(label);
      if (ms === null) return match;
      return `<button type="button" class="chat-cite" data-ms="${ms}" title="回到原文 ${label}">${label}</button>`;
    });
  }).join("");
}

/**
 * 输入区内的模型切换菜单：列出全部可用于问答的 LLM 档案，
 * 勾选即本会话问答使用（随消息发送 profileId，主进程优先采用），不再写库改默认。
 * 本地基础纪要不能问答，不在列表里；没有任何档案时引导去设置页配置。
 */
/** 上次勾选的问答模型：面板收起再展开仍记住（应用重启回落默认档）。 */
let lastChatProfileId: string | undefined;

function ChatModelSwitch({
  profiles,
  active,
  onSelect,
  onOpenSettings
}: {
  profiles: ModelProfile[];
  active?: ModelProfile;
  onSelect(profileId: string): void;
  onOpenSettings?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // 菜单打开时点外部/Escape 关闭。
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const modelLabel = active ? `问答模型：${active.name}（${active.transport === "ollama" ? "本机" : "在线"}）` : "切换问答模型";

  return (
    <div className="chat-model-switch" ref={menuRef}>
      <button
        className="icon-button chat-model-switch__trigger"
        onClick={() => setMenuOpen((open) => !open)}
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        aria-label={modelLabel}
        title={modelLabel}
      >
        <SlidersHorizontal size={17} />
      </button>
      {menuOpen && (
        <div className="chat-model-switch__menu" role="listbox" aria-label="切换模型">
          {profiles.map((profile) => (
            <button
              key={profile.id}
              type="button"
              role="option"
              aria-selected={profile.id === active?.id}
              className={`chat-model-switch__option ${profile.id === active?.id ? "is-current" : ""}`}
              onClick={() => {
                onSelect(profile.id!);
                setMenuOpen(false);
              }}
            >
              <span>
                {profile.name}
                {profile.isDefault && <em className="chat-model-switch__default">默认</em>}
              </span>
              <small>{profile.model}{profile.transport === "ollama" ? " · 本机 Ollama" : " · 在线"}</small>
              {profile.id === active?.id && <CheckCircle size={15} weight="fill" />}
            </button>
          ))}
          {onOpenSettings && (
            <button type="button" className="chat-model-switch__manage" onClick={() => { setMenuOpen(false); onOpenSettings(); }}>
              在设置中管理服务…
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface ChatPanelProps {
  meeting: Meeting;
  profiles: ModelProfile[];
  /** 退场动画期间为 true：面板沿滑入方向收回，与栅格轨道收缩同步。 */
  closing?: boolean;
  onClose(): void;
  /** 模型胶囊的「去设置/管理服务」直达 AI 总结页。 */
  onOpenSettings?: () => void;
  /** 点击回答里的 [mm:ss] 回链：跳到该时刻（由外层负责打开播放器并定位）。 */
  onSeek?(ms: number): void;
  liveSummary?: ReactNode;
}

export function ChatPanel({ meeting, profiles, closing, onClose, onOpenSettings, onSeek, liveSummary }: ChatPanelProps) {
  const session = useSyncExternalStore(subscribeSessions, () => readSession(meeting.id));
  const messages = session.messages;
  const busy = session.streamId !== null;
  const [draft, setDraft] = useState("");
  const [liveChatOpen, setLiveChatOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const conversationVisible = !liveSummary || (liveChatOpen && messages.length > 0);
  // 问答模型选择（智谱式多可用）：勾选随消息发送 profileId，不写库；模块级变量让面板收起再展开仍记住选择。
  const [chatProfileId, setChatProfileId] = useState<string | undefined>(lastChatProfileId);

  const activeChatProfile = profiles.find((profile) => profile.id === chatProfileId)
    ?? profiles.find((profile) => profile.isDefault)
    ?? profiles[0];

  const selectChatProfile = useCallback((profileId: string) => {
    lastChatProfileId = profileId;
    setChatProfileId(profileId);
  }, []);

  // 切换会议时收起 live 态的问答记录（会话本身由外部存储按会议提供）。
  useEffect(() => {
    setLiveChatOpen(false);
  }, [meeting.id]);

  // 新消息/等待态出现时贴底滚动（跟随最新一问一答）。
  // 流式进行中增量高频到达，平滑滚动会排队抖动，改用瞬时贴底。
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const streaming = Boolean(messages.at(-1)?.pending);
    list.scrollTo({
      top: list.scrollHeight,
      behavior: streaming || window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
    });
  }, [conversationVisible, messages]);

  /** 当前会议 id 的镜像：失败时只有仍停留在发问的会议，才把问题放回输入框。 */
  const meetingIdRef = useRef(meeting.id);
  meetingIdRef.current = meeting.id;

  const send = async (question: string) => {
    const trimmed = question.trim();
    // 整次发送都绑定发起时的会议：期间切换会议或收起面板，写入仍落在这场会议的会话里。
    const sessionId = meeting.id;
    if (!trimmed || readSession(sessionId).streamId !== null) return;
    const commitMessages = (next: ChatMessage[]) => writeSession(sessionId, { messages: next });
    const stopRequested = () => readSession(sessionId).stopRequested;
    // live 态纪要为主视图：发问后不强制展开问答区，避免与纪要两套 header 同时堆叠。
    // 有新回答时用底部「查看 N 条问答」入口提示，用户想看再展开。
    setDraft("");
    const pendingId = newMessageId();
    const previous = readSession(sessionId).messages;
    const history = previous.map(({ role, text }) => ({ role, text }));
    // 渲染层先定 streamId，停止按钮才能在首个增量到达前就生效。
    const streamId = newMessageId();
    writeSession(sessionId, {
      streamId,
      stopRequested: false,
      lastFailedPrompt: trimmed,
      messages: [
        ...previous,
        { id: newMessageId(), role: "user", text: trimmed },
        { id: pendingId, role: "assistant", text: "", pending: true }
      ]
    });
    // 打字机平滑队列（Codex 观感）：传输层增量先入缓冲，按真实模型的生成速度出字——
    // 约 40 字/秒起步、随缓冲增大提速（160 字/秒封顶），130 字回答约 3-4 秒铺完；
    // 出字在标点处断句并小停（句号 ~120ms、逗号 ~40ms），带自然呼吸而不是机械节拍器。
    const buffer = { content: "", reasoning: "" };
    let drainTimer: number | null = null;
    let pauseTicks = 0;
    /**
     * 截断打字机队列：保留已经显示出来的内容，丢弃仍在缓冲里的尾巴。
     * 用户点「停止」时调用——请求可能已经结束，此时 chat:cancel 无从中止，
     * 只能从这里停掉吐字，否则按钮看起来完全没反应。
     */
    const truncateDrain = () => {
      if (drainTimer !== null) {
        window.clearInterval(drainTimer);
        drainTimer = null;
      }
      buffer.content = "";
      buffer.reasoning = "";
    };
    const patchPending = (patch: (message: ChatMessage) => ChatMessage) => {
      commitMessages(readSession(sessionId).messages.map((message) =>
        message.id === pendingId ? patch(message) : message));
    };
    const startDrain = () => {
      if (drainTimer !== null) return;
      drainTimer = window.setInterval(() => {
        if (pauseTicks > 0) { pauseTicks -= 1; return; }
        // 出字节奏与断句小停统一走 typewriter 核心（转写流式揭示共用同一观感）。
        const contentStep = typewriterStep(buffer.content);
        const reasoningStep = typewriterStep(buffer.reasoning);
        if (!contentStep && !reasoningStep) return;
        buffer.content = buffer.content.slice((contentStep?.emit ?? "").length);
        buffer.reasoning = buffer.reasoning.slice((reasoningStep?.emit ?? "").length);
        pauseTicks = Math.max(pauseTicks, contentStep?.pauseTicks ?? 0, reasoningStep?.pauseTicks ?? 0);
        patchPending((message) => {
          const text = message.text + (contentStep?.emit ?? "");
          const reasoning = (message.reasoning ?? "") + (reasoningStep?.emit ?? "");
          return { ...message, text, reasoning: reasoning || undefined };
        });
        if (!buffer.content && !buffer.reasoning && drainTimer !== null) {
          window.clearInterval(drainTimer);
          drainTimer = null;
        }
      }, TYPEWRITER_TICK_MS);
    };
    try {
      const result = await api.chat.send(trimmed, history, {
        title: meeting.title,
        participants: meeting.participants,
        goals: meeting.goals,
        notes: meeting.notes,
        summary: meeting.summary,
        transcriptText: transcriptToContextText(meeting)
      }, (delta) => {
        buffer.reasoning += delta.reasoning ?? "";
        buffer.content += delta.content ?? "";
        startDrain();
      }, activeChatProfile?.id, streamId);
      // 流结束后等平滑队列吐完再落最终结果，避免结尾突兀地整段校正。
      // 这段等待同样可被「停止」打断：请求已结束，只能截断缓冲队列。
      await new Promise<void>((resolve) => {
        const check = () => {
          if (stopRequested()) {
            truncateDrain();
            resolve();
            return;
          }
          if (!buffer.content && !buffer.reasoning && drainTimer === null) resolve();
          else window.setTimeout(check, 30);
        };
        check();
      });
      if (stopRequested()) {
        patchPending((message) => ({ ...message, pending: false, failed: false, stopped: true }));
        return;
      }
      patchPending((message) =>
        ({ ...message, text: result.answer, reasoning: result.reasoning || undefined, pending: false, failed: false }));
    } catch (error) {
      if (drainTimer !== null) window.clearInterval(drainTimer);
      const aborted = stopRequested()
        || (error as { name?: string })?.name === "AbortError"
        || /abort/i.test(String((error as Error)?.message ?? ""));
      if (aborted) {
        // 主动停止是用户的决定，不是失败：保留已生成的内容并标「已停止」，不弹红色错误。
        patchPending((message) => ({ ...message, pending: false, failed: false, stopped: true }));
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      patchPending((message) =>
        ({ ...message, text: reason.replace(/^Error invoking remote method '[^']+':\s*/, ""), pending: false, failed: true }));
      // 发送失败不丢字：把问题放回输入框，用户可直接改后重发或点气泡上的「重试」。
      if (meetingIdRef.current === sessionId) setDraft(trimmed);
    } finally {
      writeSession(sessionId, { streamId: null, stopRequested: false });
    }
  };

  /** 停止当前回答：通知主进程中止请求，界面等 catch 里的 aborted 分支收尾。 */
  const stopAnswer = () => {
    const { streamId } = readSession(meeting.id);
    if (!streamId) return;
    writeSession(meeting.id, { stopRequested: true });
    void api.chat.cancel(streamId).catch(() => {});
  };

  /** 重试上一条失败或被停止的提问：移除对应气泡后原样重发。 */
  const retryLastFailure = () => {
    const prompt = session.lastFailedPrompt;
    if (!prompt || busy) return;
    writeSession(meeting.id, {
      messages: messages.filter((message) => !(message.role === "assistant" && (message.failed || message.stopped)))
    });
    void send(prompt);
  };

  const clearSession = () => {
    // 作答中清空：保留 streamId，让进行中的请求照常收尾（停止按钮仍可用）。
    writeSession(meeting.id, { messages: [] });
  };

  /** 点击回答中的时间戳回链：换算成毫秒交给外层定位播放器。 */
  const handleCitationClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(".chat-cite");
    if (!target) return;
    const ms = Number(target.dataset.ms);
    if (Number.isFinite(ms)) onSeek?.(ms);
  };

  return (
    <aside className={`transcript-panel chat-panel ${liveSummary ? "chat-panel--live" : ""} ${closing ? "is-closing" : ""}`} aria-label={liveSummary ? "纪要与 AI 问答" : "AI 问答"}>
      {liveSummary}
      {conversationVisible && (
        <section className="chat-conversation" aria-label="AI 问答">
          <header className="chat-panel__header">
            <div>
              <h2>AI 问答</h2>
            </div>
            <div className="chat-panel__actions">
              {messages.length > 0 && (
                <button
                  className="icon-button"
                  aria-label="清空对话"
                  title="清空这场会议的问答记录"
                  onClick={clearSession}
                >
                  <Eraser size={16} />
                </button>
              )}
              <button className="icon-button" aria-label={liveSummary ? "收起问答记录" : "关闭 AI 问答侧栏"} onClick={liveSummary ? () => setLiveChatOpen(false) : onClose}>
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="chat-messages" ref={listRef}>
            {messages.map((message) => (
              <div key={message.id} className={`chat-row chat-row--${message.role} content-fade-enter`}>
                {message.role === "assistant" && (
                  <span className="chat-avatar" aria-hidden="true"><ChatTeardropText size={15} weight="fill" /></span>
                )}
                <div className={`chat-bubble chat-bubble--${message.role} ${message.failed ? "is-failed" : ""} ${message.stopped ? "is-stopped" : ""}`}>
                  {message.role === "assistant" ? (
                    message.text ? (
                      // 回答按 Markdown 安全渲染（marked + DOMPurify，见 lib/markdown），流式期间带打字光标。
                      // 渲染后把 [mm:ss] 变成可点击回链，点一下回到原文。
                      <div
                        className={`chat-bubble__content ${message.pending ? "is-streaming" : ""}`}
                        onClick={handleCitationClick}
                        dangerouslySetInnerHTML={{ __html: linkifyCitations(markdownToHtml(message.text)) }}
                      />
                    ) : message.pending ? (
                      <span className="chat-typing" aria-label="正在思考" role="status">
                        <i /><i /><i />
                      </span>
                    ) : null
                  ) : message.text}
                  {message.stopped && !message.pending ? (
                    <div className="chat-stopped-row">
                      <span className="chat-stopped">已停止</span>
                      <button className="chat-retry" onClick={retryLastFailure}>重新提问</button>
                    </div>
                  ) : message.failed && !message.pending && (
                    <button className="chat-retry" onClick={retryLastFailure}>重试</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <footer className="chat-composer">
        {!liveSummary && messages.length === 0 && profiles.length > 0 && (
          <div className="chat-suggestions" role="group" aria-label="建议问题">
            {suggestedQuestions(meeting).map((question) => (
              <button key={question} onClick={() => void send(question)}>{question}</button>
            ))}
          </div>
        )}
        {profiles.length === 0 && onOpenSettings && (
          <button className="text-button chat-composer__setup" onClick={onOpenSettings}>配置问答模型</button>
        )}
        {liveSummary && messages.length > 0 && !conversationVisible && (
          <button className="chat-history-entry" onClick={() => setLiveChatOpen(true)} aria-label={`展开问答记录，共 ${messages.length} 条`}>
            <ChatTeardropText size={15} />
            <span>查看 {messages.length} 条问答</span>
            {messages.at(-1)?.pending && <span className="chat-history-entry__dot" aria-label="回答生成中" />}
          </button>
        )}
        <div className="chat-composer__input-row">
          {profiles.length > 0 && (
            <ChatModelSwitch
              profiles={profiles}
              active={activeChatProfile}
              onSelect={selectChatProfile}
              onOpenSettings={onOpenSettings}
            />
          )}
          <textarea
            value={draft}
            rows={Math.min(4, Math.max(1, Math.ceil(draft.length / 26)))}
            placeholder={busy ? "正在回答…" : "关于这场会议，想问什么？"}
            aria-label="提问输入框"
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send(draft);
              }
            }}
          />
          {busy ? (
            <button
              className="chat-send chat-send--stop"
              aria-label="停止回答"
              title="停止回答（已生成的内容会保留）"
              onClick={stopAnswer}
            >
              <Square size={14} weight="fill" />
            </button>
          ) : (
            <button
              className="chat-send"
              aria-label="发送问题"
              disabled={draft.trim().length === 0}
              onClick={() => void send(draft)}
            >
              <PaperPlaneRight size={16} weight="fill" />
            </button>
          )}
        </div>
      </footer>
    </aside>
  );
}
