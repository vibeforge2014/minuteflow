/**
 * 问答输入区：输入框、发送 / 停止，以及问答模型的切换。
 * 单场问答与跨会议问答共用；模型选择只对问答生效，不写库改默认档。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle, PaperPlaneRight, SlidersHorizontal, Square } from "@phosphor-icons/react";
import type { ModelProfile } from "../../types";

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

/** 问答模型选择：随消息发送 profileId；模块级变量让面板收起再展开仍记住选择。 */
export function useChatProfile(profiles: ModelProfile[], preferredId?: string) {
  const [profileId, setProfileId] = useState<string | undefined>(lastChatProfileId);
  const active = profiles.find((profile) => profile.id === profileId)
    ?? profiles.find((profile) => profile.id === preferredId)
    ?? profiles.find((profile) => profile.isDefault)
    ?? profiles[0];
  const select = useCallback((id: string) => {
    lastChatProfileId = id;
    setProfileId(id);
  }, []);
  return { active, select };
}

export function ChatComposer({ profiles, activeProfile, onSelectProfile, onOpenSettings, draft, onDraftChange, busy, placeholder, onSend, onStop, autoFocus, children }: {
  profiles: ModelProfile[];
  activeProfile?: ModelProfile;
  onSelectProfile(id: string): void;
  onOpenSettings?(): void;
  draft: string;
  onDraftChange(value: string): void;
  busy: boolean;
  placeholder: string;
  onSend(question: string): void;
  onStop(): void;
  autoFocus?: boolean;
  /** 输入框上方的建议问题、问答入口等。 */
  children?: ReactNode;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  return (
    <footer className="chat-composer">
      {children}
      {profiles.length === 0 && onOpenSettings && (
        <button className="text-button chat-composer__setup" onClick={onOpenSettings}>配置问答模型</button>
      )}
      <div className="chat-composer__input-row">
        {profiles.length > 0 && (
          <ChatModelSwitch profiles={profiles} active={activeProfile} onSelect={onSelectProfile} onOpenSettings={onOpenSettings} />
        )}
        <textarea
          ref={inputRef}
          value={draft}
          rows={Math.min(4, Math.max(1, Math.ceil(draft.length / 26)))}
          placeholder={busy ? "正在回答…" : placeholder}
          aria-label="提问输入框"
          disabled={busy}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onSend(draft);
            }
          }}
        />
        {busy ? (
          <button className="chat-send chat-send--stop" aria-label="停止回答" title="停止回答（已生成的内容会保留）" onClick={onStop}>
            <Square size={14} weight="fill" />
          </button>
        ) : (
          <button className="chat-send" aria-label="发送问题" disabled={draft.trim().length === 0} onClick={() => onSend(draft)}>
            <PaperPlaneRight size={16} weight="fill" />
          </button>
        )}
      </div>
    </footer>
  );
}
