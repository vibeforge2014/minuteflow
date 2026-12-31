/**
 * 跨会议问答面板：围绕当前主题或整个会议库提问。
 * - 默认范围是当前主题，整个会议库要用户自己选；
 * - 首次向某个服务提问前说明会发送什么，同意后按服务地址记住；
 * - 回答下方列出读过的会议，引用一点就到那场会议的原话。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Eraser, X } from "@phosphor-icons/react";
import { libraryConsentKey } from "../../shared/meeting-chat.mjs";
import type { LibraryChatScope, MeetingPreferences, MeetingTopic, ModelProfile } from "../types";
import { api } from "../lib/api";
import { askInSession, libraryChatSessionId, readChatSession, stopChatAnswer, takeRetryPrompt, useChatSession, writeChatSession } from "../lib/chat-sessions";
import { ConfirmDialog, useConfirmDialog } from "./ConfirmDialog";
import { ChatComposer, useChatProfile } from "./chat/ChatComposer";
import { ChatMessages } from "./chat/ChatMessages";

const SUGGESTIONS = {
  topic: ["最近有哪些进展？", "还有哪些行动项没完成？", "哪些决定前后有变化？"],
  all: ["最近一周定了哪些事？", "还有哪些行动项没完成？", "哪些问题还没有结论？"]
};

export interface LibraryChatRequest {
  scope: LibraryChatScope;
  /** 从搜索框带来的问题，打开后直接提问。 */
  question?: string;
  nonce: number;
}

interface LibraryChatPanelProps {
  request: LibraryChatRequest;
  /** 可切换到的主题；没有时只有「全部会议」。 */
  topic: MeetingTopic | null;
  profiles: ModelProfile[];
  preferences: MeetingPreferences;
  /** 录音或导入的双栏布局里占用右栏。 */
  split?: boolean;
  closing?: boolean;
  onScopeChange(scope: LibraryChatScope): void;
  onUpdatePreferences(preferences: MeetingPreferences): Promise<void>;
  onClose(): void;
  onOpenSettings(): void;
  onOpenMeeting(id: string): void;
  onJumpToSource(meetingId: string, ms: number, segmentId?: string, from?: Element): void;
}

export function LibraryChatPanel({
  request, topic, profiles, preferences, split, closing, onScopeChange, onUpdatePreferences, onClose, onOpenSettings, onOpenMeeting, onJumpToSource
}: LibraryChatPanelProps) {
  const { scope } = request;
  const sessionId = libraryChatSessionId(scope);
  const { messages, streamId } = useChatSession(sessionId);
  const busy = streamId !== null;
  const [draft, setDraft] = useState("");
  const { active: activeProfile, select: selectProfile } = useChatProfile(profiles);
  const consent = useConfirmDialog();
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  /** 第一次向某个服务提问前先取得同意；本机服务不需要。 */
  const ensureConsent = async (profile: ModelProfile) => {
    const key = libraryConsentKey(profile);
    const granted = preferences.libraryChatConsent ?? [];
    if (!key || granted.includes(key)) return true;
    const accepted = await consent.confirm({
      title: `把找到的会议内容发给「${profile.name}」？`,
      body: `回答跨会议的问题时，会把找到的会议标题、参会人、纪要、转写和画面里的文字片段发给 ${key.replace(/^profile:.*/, "这个服务")}。不发送录音和图片，也不包括最近删除的会议。换用其他服务时会再次询问。`,
      confirmLabel: "同意并提问"
    });
    if (accepted) await onUpdatePreferences({ ...preferences, libraryChatConsent: [...granted, key] });
    return accepted;
  };

  const send = async (question: string) => {
    const trimmed = question.trim();
    if (!trimmed || readChatSession(sessionId).streamId !== null) return;
    if (!activeProfile) {
      setDraft(trimmed);
      return;
    }
    if (!(await ensureConsent(activeProfile))) {
      setDraft(trimmed);
      return;
    }
    setDraft("");
    const answered = await askInSession({
      sessionId,
      question: trimmed,
      request: ({ history, streamId: id, onDelta }) =>
        api.chat.askLibrary({ question: trimmed, history, scope, profileId: activeProfile.id, streamId: id }, onDelta)
    });
    if (!answered && sessionRef.current === sessionId) setDraft(trimmed);
  };

  // 从搜索框带着问题打开：每次点击只提问一次。
  const handledRequest = useRef(0);
  useEffect(() => {
    if (!request.question || handledRequest.current === request.nonce) return;
    handledRequest.current = request.nonce;
    void send(request.question);
  }, [request.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const retry = () => {
    const prompt = takeRetryPrompt(sessionId);
    if (prompt) void send(prompt);
  };

  return (
    <aside className={`transcript-panel chat-panel chat-panel--library ${split ? "chat-panel--live" : ""} ${closing ? "is-closing" : ""}`} aria-label="跨会议问答">
      <section className="chat-conversation" aria-label="跨会议问答">
        <header className="chat-panel__header">
          <div>
            <h2>问会议库</h2>
          </div>
          <div className="chat-panel__actions">
            {messages.length > 0 && (
              <button className="icon-button" aria-label="清空对话" title="清空这个范围的问答记录" onClick={() => writeChatSession(sessionId, { messages: [] })}>
                <Eraser size={16} />
              </button>
            )}
            <button className="icon-button" aria-label="关闭跨会议问答" onClick={onClose}><X size={16} /></button>
          </div>
        </header>
        <div className="library-chat-scope" role="group" aria-label="提问范围">
          {topic && (
            <button
              type="button"
              aria-pressed={scope.kind === "topic"}
              onClick={() => onScopeChange({ kind: "topic", topicId: topic.id })}
            >
              <i className={`topic-dot topic-dot--${topic.color}`} aria-hidden="true" />
              <span>{topic.name}</span>
            </button>
          )}
          <button type="button" aria-pressed={scope.kind === "all"} onClick={() => onScopeChange({ kind: "all" })}>
            <span>全部会议</span>
          </button>
        </div>
        <ChatMessages
          messages={messages}
          onCite={(source, element) => {
            if (!source.meetingId) return;
            if (source.segmentId) onJumpToSource(source.meetingId, source.ms ?? 0, source.segmentId, element);
            else onOpenMeeting(source.meetingId);
          }}
          onRetry={retry}
          onOpenMeeting={onOpenMeeting}
        />
      </section>

      <ChatComposer
        profiles={profiles}
        activeProfile={activeProfile}
        onSelectProfile={selectProfile}
        onOpenSettings={onOpenSettings}
        draft={draft}
        onDraftChange={setDraft}
        busy={busy}
        placeholder={scope.kind === "topic" ? "关于这个主题，想问什么？" : "关于所有会议，想问什么？"}
        onSend={(question) => void send(question)}
        onStop={() => stopChatAnswer(sessionId)}
        autoFocus
      >
        {messages.length === 0 && profiles.length > 0 && (
          <div className="chat-suggestions" role="group" aria-label="建议问题">
            {SUGGESTIONS[scope.kind].map((question) => (
              <button key={question} onClick={() => void send(question)}>{question}</button>
            ))}
          </div>
        )}
      </ChatComposer>
      {/* 面板有位移动画，弹窗挂到页面顶层才能盖住整个窗口。 */}
      {createPortal(<ConfirmDialog open={consent.open} request={consent.request} onSettle={consent.settle} />, document.body)}
    </aside>
  );
}
