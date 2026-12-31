/**
 * 外部助手（设置 → 隐私与权限）：让 Claude、Codex 只读会议。
 * 默认关；打开后逐个选主题，没选的主题助手看不到。下面列出最近读过哪几场，随时可关。
 */
import { useCallback, useEffect, useState } from "react";
import { Check, CopySimple } from "@phosphor-icons/react";
import type { AssistantAccess, AssistantStatus } from "../../types";
import { api } from "../../lib/api";
import { useMeetingStore } from "../../store/meetingStore";
import "./assistant-access.css";

const UNFILED = "unfiled";

const readTime = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function AssistantAccessSection() {
  const topics = useMeetingStore((state) => state.topics);
  const meetings = useMeetingStore((state) => state.meetings);
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const refresh = useCallback(() => { void api.assistant.status().then(setStatus).catch(() => {}); }, []);
  useEffect(() => {
    refresh();
    // 助手在别的窗口里读，切回来时更新一下记录。
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1_600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!status?.supported) return null;
  const { access, commands, reads } = status;
  const fail = (error: unknown) => setNotice({ text: error instanceof Error ? error.message.replace(/^\[\w+\]\s*/, "") : "没有成功，请重试。", error: true });

  const save = (next: AssistantAccess) => {
    setNotice(null);
    setStatus({ ...status, access: next });
    void api.assistant.save(next).then(setStatus).catch((error) => { fail(error); refresh(); });
  };
  const install = () => {
    setNotice(null);
    void api.assistant.installClaude().then(() => setNotice({ text: "请在 Claude 里确认安装。" })).catch(fail);
  };
  const copy = (key: string, command: string) => void navigator.clipboard.writeText(command).then(() => setCopied(key)).catch(fail);

  const count = (topicId: string) => meetings.filter((meeting) => (meeting.topicId || UNFILED) === topicId).length;
  const choices = [...topics.map((topic) => ({ id: topic.id, name: topic.name, color: topic.color })), { id: UNFILED, name: "没归主题的会议", color: undefined }];
  const commandRow = (key: string, name: string, command: string) => (
    <div className="settings-card__action assistant-access__connect">
      <span><strong>{name}</strong><code title={command}>{command}</code></span>
      <button type="button" className="button button--small" onClick={() => copy(key, command)}>
        {copied === key ? <Check size={14} weight="bold" /> : <CopySimple size={14} />}{copied === key ? "已复制" : "复制命令"}
      </button>
    </div>
  );

  return (
    <section className="settings-preference-section assistant-access">
      <h2>外部助手</h2>
      <div className="settings-card">
        <div className="settings-card__action">
          <span id="assistant-access-title">
            <strong>让 Claude、Codex 读会议</strong>
            <small>只能读文字，不能修改。读到的内容会发给那个助手的服务商。</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="vocabulary-memory__switch"
            aria-labelledby="assistant-access-title"
            checked={access.enabled}
            onChange={(event) => save({ ...access, enabled: event.target.checked })}
          />
        </div>
        {access.enabled && (
          <>
            <fieldset className="assistant-access__topics">
              <legend>能读哪些会议</legend>
              {choices.map(({ id, name, color }) => {
                const on = access.topicIds.includes(id);
                return (
                  <label key={id} className={on ? "is-on" : ""}>
                    <input type="checkbox" checked={on} onChange={() => save({ ...access, topicIds: on ? access.topicIds.filter((item) => item !== id) : [...access.topicIds, id] })} />
                    {on ? <Check size={12} weight="bold" aria-hidden="true" /> : <i className={color ? `topic-dot topic-dot--${color}` : "topic-dot"} aria-hidden="true" />}
                    {name}<small>{count(id)}</small>
                  </label>
                );
              })}
            </fieldset>
            <div className="settings-card__action assistant-access__connect">
              <span><strong>Claude 桌面版</strong></span>
              <button type="button" className="button button--small" onClick={install}>安装</button>
            </div>
            {commandRow("claude-code", "Claude Code", commands.claudeCode)}
            {commandRow("codex", "Codex", commands.codex)}
          </>
        )}
        {notice && <p className={`assistant-access__notice ${notice.error ? "is-error" : ""}`} role="status">{notice.text}</p>}
      </div>
      {reads.length > 0 && (
        <div className="settings-card assistant-access__reads">
          <h3>最近读过</h3>
          <ul>
            {reads.map((read) => (
              <li key={`${read.client}-${read.meetingId}`}><span>{read.title}</span><small>{read.client}</small><time dateTime={read.at}>{readTime(read.at)}</time></li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
