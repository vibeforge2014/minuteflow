/**
 * 右侧 AI 问答面板：围绕当前会议的转写与纪要与大模型对话。
 * - 会话、发送与打字机节奏在 lib/chat-sessions；消息与引用渲染在 chat/ChatMessages。
 * - 整场转写交给主进程，带多少由模型的窗口决定；装不下时先放与问题相关的段落，
 *   并在回答下方注明「只读了部分内容」。
 * - 引用是段落编号，由本机换成时间；点一下回到原文，没有录音也能定位。
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChatTeardropText, Eraser, X } from "@phosphor-icons/react";
import { askedRecentMinutes, buildChatLines, buildChatSources, RECENT_MINUTES, recentLines, recentQuestionTitle } from "../../shared/meeting-chat.mjs";
import { buildPageLines } from "../../shared/meeting-pages.mjs";
import type { Meeting, ModelProfile } from "../types";
import { api } from "../lib/api";
import { askInSession, stopChatAnswer, takeRetryPrompt, useChatSession, readChatSession, writeChatSession } from "../lib/chat-sessions";
import { useMeetingStore } from "../store/meetingStore";
import { useMeetingPages } from "../store/pagesStore";
import { ChatComposer, useChatProfile } from "./chat/ChatComposer";
import { ChatMessages } from "./chat/ChatMessages";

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

interface ChatPanelProps {
  meeting: Meeting;
  profiles: ModelProfile[];
  /** 退场动画期间为 true：面板沿滑入方向收回，与栅格轨道收缩同步。 */
  closing?: boolean;
  onClose(): void;
  /** 模型胶囊的「去设置/管理服务」直达 AI 总结页。 */
  onOpenSettings?: () => void;
  /** 点击回答里的引用：定位到转写原文，有录音时同时跳转播放。 */
  onJumpToSource(ms: number, sourceId?: string, from?: Element): void;
  liveSummary?: ReactNode;
  /** 录音时间轴上的当前位置（毫秒）；正在录这场会议时才有。 */
  recordingMs?(): number;
}

export function ChatPanel({ meeting, profiles, closing, onClose, onOpenSettings, onJumpToSource, liveSummary, recordingMs }: ChatPanelProps) {
  const { messages, streamId } = useChatSession(meeting.id);
  const pages = useMeetingPages(meeting.id);
  const busy = streamId !== null;
  const recapId = useId();
  const [draft, setDraft] = useState("");
  const [liveChatOpen, setLiveChatOpen] = useState(false);
  const conversationVisible = !liveSummary || (liveChatOpen && messages.length > 0);
  // 录音中没有手动选过问答模型时，用「会上用的模型」。
  const liveProfileId = useMeetingStore((state) => state.preferences.liveProfileId);
  const { active: activeProfile, select: selectProfile } = useChatProfile(profiles, liveSummary ? liveProfileId : undefined);

  // 切换会议时收起 live 态的问答记录（会话本身由外部存储按会议提供）。
  useEffect(() => {
    setLiveChatOpen(false);
  }, [meeting.id]);

  /** 当前会议 id 的镜像：失败时只有仍停留在发问的会议，才把问题放回输入框。 */
  const meetingIdRef = useRef(meeting.id);
  meetingIdRef.current = meeting.id;

  const send = async (question: string) => {
    const trimmed = question.trim();
    // 整次发送都绑定发起时的会议：期间切换会议或收起面板，写入仍落在这场会议的会话里。
    const sessionId = meeting.id;
    if (!trimmed || readChatSession(sessionId).streamId !== null) return;
    const minutes = recordingMs ? askedRecentMinutes(trimmed) : null;
    const recent = minutes ? { minutes, toMs: recordingMs!() } : undefined;
    // 画面排在后面：只写了时间的旧式引用先认发言。
    const spoken = [...buildChatLines(meeting.transcript), ...buildPageLines(pages)];
    // 只问刚才时，引用也只认这段时间里的：更早的内容不该当成刚才说的。
    const lines = recent ? recentLines(spoken, recent) : spoken;
    // live 态纪要为主视图：普通提问不强制展开问答区，由底部「查看 N 条问答」提示；问刚才说了什么是想马上看到。
    if (recent) setLiveChatOpen(true);
    setDraft("");
    const answered = await askInSession({
      sessionId,
      question: trimmed,
      sources: buildChatSources(lines),
      request: async ({ history, streamId: id, onDelta }) => recent && !lines.length ? { answer: `最近 ${minutes} 分钟还没有转写出内容。` } : api.chat.send(trimmed, history, {
        recent,
        meetingId: meeting.id,
        pageIds: pages.map((page) => page.id),
        title: meeting.title,
        participants: meeting.participants,
        goals: meeting.goals,
        notes: meeting.notes,
        summary: meeting.summary,
        transcript: meeting.transcript
      }, onDelta, activeProfile?.id, id)
    });
    // 发送失败不丢字：把问题放回输入框，可直接改后重发或点气泡上的「重试」。
    if (!answered && meetingIdRef.current === sessionId) setDraft(trimmed);
  };

  const retry = () => {
    const prompt = takeRetryPrompt(meeting.id);
    if (prompt) void send(prompt);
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
                // 作答中清空：保留 streamId，让进行中的请求照常收尾（停止按钮仍可用）。
                <button className="icon-button" aria-label="清空对话" title="清空这场会议的问答记录" onClick={() => writeChatSession(meeting.id, { messages: [] })}>
                  <Eraser size={16} />
                </button>
              )}
              <button className="icon-button" aria-label={liveSummary ? "收起问答记录" : "关闭 AI 问答侧栏"} onClick={liveSummary ? () => setLiveChatOpen(false) : onClose}>
                <X size={16} />
              </button>
            </div>
          </header>
          <ChatMessages
            messages={messages}
            visible={conversationVisible}
            onCite={(source, element) => onJumpToSource(source.ms ?? 0, source.segmentId, element)}
            onRetry={retry}
          />
        </section>
      )}

      <ChatComposer
        profiles={profiles}
        activeProfile={activeProfile}
        onSelectProfile={selectProfile}
        onOpenSettings={onOpenSettings}
        draft={draft}
        onDraftChange={setDraft}
        busy={busy}
        placeholder="关于这场会议，想问什么？"
        onSend={(question) => void send(question)}
        onStop={() => stopChatAnswer(meeting.id)}
      >
        {!liveSummary && messages.length === 0 && profiles.length > 0 && (
          <div className="chat-suggestions" role="group" aria-label="建议问题">
            {suggestedQuestions(meeting).map((question) => (
              <button key={question} onClick={() => void send(question)}>{question}</button>
            ))}
          </div>
        )}
        {liveSummary && (
          <div className="chat-live-tools">
            {recordingMs && profiles.length > 0 && meeting.transcript.some((segment) => segment.status === "final") && (
              <div className="chat-recap" role="group" aria-labelledby={recapId}>
                <span id={recapId}>刚才说到哪了</span>
                {/* 会议还没开那么久时，更长的一档没有意义。 */}
                {RECENT_MINUTES.filter((_, index) => index === 0 || recordingMs() > RECENT_MINUTES[index - 1] * 60_000).map((minutes) => (
                  <button key={minutes} type="button" disabled={busy} aria-label={recentQuestionTitle(minutes)} onClick={() => void send(recentQuestionTitle(minutes))}>
                    {minutes} 分钟
                  </button>
                ))}
              </div>
            )}
            {messages.length > 0 && !conversationVisible && (
              <button className="chat-history-entry" onClick={() => setLiveChatOpen(true)} aria-label={`展开问答记录，共 ${messages.length} 条`}>
                <ChatTeardropText size={15} />
                <span>查看 {messages.length} 条问答</span>
                {messages.at(-1)?.pending && <span className="chat-history-entry__dot" aria-label="回答生成中" />}
              </button>
            )}
          </div>
        )}
      </ChatComposer>
    </aside>
  );
}
