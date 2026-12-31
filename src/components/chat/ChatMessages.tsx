/**
 * 问答消息列表：安全渲染 Markdown，把段落编号换成可点的时间戳，
 * 并如实说明读了多少内容、读过哪些会议。
 */
import { memo, useEffect, useRef, type MouseEvent } from "react";
import { ChatTeardropText } from "@phosphor-icons/react";
import { citedSources, type ChatSource } from "../../../shared/meeting-chat.mjs";
import { hideOpenCitation, linkifyCitations } from "../../lib/chat-citations";
import type { ChatMessage } from "../../lib/chat-sessions";
import { formatChatDate } from "../../lib/format";
import { markdownToHtml } from "../../lib/markdown";
import { prefersReducedMotion } from "../../lib/motion";

export type CiteHandler = (source: ChatSource, element: HTMLElement) => void;

const ChatAnswer = memo(function ChatAnswer({ message, onCite }: { message: ChatMessage; onCite: CiteHandler }) {
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(".chat-cite");
    const source = target && message.sources?.[(target.dataset.cite ?? "").toUpperCase()];
    if (target && source) onCite(source, target);
  };
  return (
    <div
      className={`chat-bubble__content ${message.pending ? "is-streaming" : ""}`}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: linkifyCitations(markdownToHtml(message.pending ? hideOpenCitation(message.text) : message.text), message.sources) }}
    />
  );
});

/** 跨会议回答读过的会议：引用到的排在前面，点一下打开。 */
function ReadMeetings({ message, onOpenMeeting }: { message: ChatMessage; onOpenMeeting?(id: string): void }) {
  if (!message.meetings?.length || message.pending || message.failed) return null;
  const cited = new Set(citedSources(message.text, message.sources ?? {}).map((source) => source.meetingId));
  const meetings = [...message.meetings].sort((left, right) => Number(cited.has(right.id)) - Number(cited.has(left.id)));
  return (
    <div className="chat-read">
      <span className="chat-read__label">读了 {meetings.length} 场会议</span>
      <ul>
        {meetings.map((meeting) => (
          <li key={meeting.id}>
            <button type="button" className={cited.has(meeting.id) ? "is-cited" : ""} onClick={() => onOpenMeeting?.(meeting.id)}>
              <span>{meeting.title}</span>
              <small>{formatChatDate(meeting.scheduledAt)}{cited.has(meeting.id) ? " · 已引用" : ""}</small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ChatMessages({ messages, visible = true, onCite, onRetry, onOpenMeeting }: {
  messages: ChatMessage[];
  /** 列表从收起变为展开时重新贴底。 */
  visible?: boolean;
  onCite: CiteHandler;
  onRetry(): void;
  onOpenMeeting?(id: string): void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  // 新消息/等待态出现时贴底滚动。流式增量高频到达，平滑滚动会排队抖动，改用瞬时贴底。
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const streaming = Boolean(messages.at(-1)?.pending);
    list.scrollTo({ top: list.scrollHeight, behavior: streaming || prefersReducedMotion() ? "auto" : "smooth" });
  }, [visible, messages]);

  return (
    <div className="chat-messages" ref={listRef}>
      {messages.map((message, index) => (
        <div key={message.id} className={`chat-row chat-row--${message.role} content-fade-enter`}>
          {message.role === "assistant" && (
            <span className="chat-avatar" aria-hidden="true"><ChatTeardropText size={15} weight="fill" /></span>
          )}
          <div className={`chat-bubble chat-bubble--${message.role} ${message.failed ? "is-failed" : ""} ${message.stopped ? "is-stopped" : ""}`}>
            {message.role === "user" ? message.text : (
              <>
                {message.text && <ChatAnswer message={message} onCite={onCite} />}
                {message.pending && !message.text && (
                  <span className="chat-typing-row" role="status">
                    <span className="chat-typing" aria-hidden="true"><i /><i /><i /></span>
                    <span className={message.activity ? "chat-activity" : "sr-only"}>{message.activity ?? "正在思考"}</span>
                  </span>
                )}
                {!message.pending && !message.failed && message.reading?.partial && (
                  <p className="chat-partial">只读了部分内容：{message.reading.included} / {message.reading.total} 段</p>
                )}
                {!message.pending && message.partial && <p className="chat-partial">内容较多，只读了部分内容</p>}
                <ReadMeetings message={message} onOpenMeeting={onOpenMeeting} />
              </>
            )}
            {message.stopped && !message.pending ? (
              <div className="chat-stopped-row">
                <span className="chat-stopped">已停止</span>
                {index === messages.length - 1 && <button className="chat-retry" onClick={onRetry}>重新提问</button>}
              </div>
            ) : message.failed && !message.pending && index === messages.length - 1 && (
              <button className="chat-retry" onClick={onRetry}>重试</button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
