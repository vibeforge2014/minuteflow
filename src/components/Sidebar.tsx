/**
 * 会议库侧栏（工作区左栏）：品牌、新建入口、搜索框、扁平主题（支持创建/重命名/删主题及
 * 拖拽会议改主题）、收藏置顶 + 按时间分组的会议列表，以及底部辅助功能。
 * 列表数据来自 Zustand store 的 meetings/topics；拖拽使用自定义 MIME 避免触发文件拖放导入遮罩。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CaretDown,
  CaretRight,
  Check,
  FileArrowUp,
  GearSix,
  MagnifyingGlass,
  Microphone,
  PencilSimple,
  Plus,
  SquaresFour,
  Star,
  Trash,
  X
} from "@phosphor-icons/react";
import type { Meeting, MeetingTopic, TopicColor } from "../types";
import { useMeetingStore } from "../store/meetingStore";
import { formatDuration } from "../lib/format";
import { shortcutLabel } from "../lib/platform";
import { groupLibraryMeetings, splitHighlight } from "../lib/library";
import { findMeetingSearchSnippet } from "../../shared/meeting-search.mjs";
import { BrandMark } from "./BrandMark";
import { useEnteringItemIds } from "../hooks/useContentMotion";

const MEETING_DRAG_MIME = "application/x-minuteflow-meeting";

const TOPIC_COLOR_OPTIONS: ReadonlyArray<{ id: TopicColor; label: string }> = [
  { id: "coral", label: "珊瑚橙" },
  { id: "amber", label: "琥珀黄" },
  { id: "sage", label: "青苔绿" },
  { id: "sky", label: "晴空蓝" },
  { id: "violet", label: "丁香紫" },
  { id: "slate", label: "岩灰" }
];

interface SidebarProps {
  /** 当前展示（已按搜索与选中主题过滤）的会议列表。 */
  meetings: Meeting[];
  /** 全部未删除会议（用于统计各主题会议数与拖拽校验）。 */
  allMeetings: Meeting[];
  topics: MeetingTopic[];
  selectedTopicId: string | null;
  selectedId: string | null;
  onSelect(id: string): void;
  onSelectTopic(topicId: string | null): void;
  onCreateTopic(input: { name: string; color?: TopicColor }): Promise<void>;
  onUpdateTopic(id: string, input: { name?: string; color?: TopicColor }): Promise<void>;
  onDeleteTopic(id: string): Promise<void>;
  onAssignMeetingTopic(meetingId: string, topicId: string | null): Promise<void>;
  /** 一键开会：免填写，直接创建会议并开始录音。 */
  onQuickStart(): void;
  /** 打开完整新建表单（模板/模式/参与者）。 */
  onNew(): void;
  onImport(): void;
  /** 行内星标：收藏/取消收藏某个会议。 */
  onToggleFavorite(id: string): void;
  /** 行内删除：软删除移入最近删除（可恢复）。 */
  onDeleteMeeting(id: string): void;
  onTrash(): void;
  onSettings(): void;
  /** 后台更新已下载就绪，等待重启安装时在设置入口展示微标。 */
  updateReady?: boolean;
}

export function Sidebar({
  meetings,
  allMeetings,
  topics,
  selectedTopicId,
  selectedId,
  onSelect,
  onSelectTopic,
  onCreateTopic,
  onUpdateTopic,
  onDeleteTopic,
  onAssignMeetingTopic,
  onQuickStart,
  onNew,
  onImport,
  onToggleFavorite,
  onDeleteMeeting,
  onTrash,
  onSettings,
  updateReady = false
}: SidebarProps) {
  const search = useMeetingStore((state) => state.search);
  const appliedSearch = useMeetingStore((state) => state.appliedSearch);
  const searchResultIds = useMeetingStore((state) => state.searchResultIds);
  const setSearch = useMeetingStore((state) => state.setSearch);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const hasSearchInput = search.length > 0;
  const searching = searchResultIds !== null && appliedSearch.length > 0;

  // —— 主题区交互态：折叠、行内新建、行内编辑、拖拽归类 ——
  const [topicsCollapsed, setTopicsCollapsed] = useState(false);
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [newTopicName, setNewTopicName] = useState("");
  const [newTopicColor, setNewTopicColor] = useState<TopicColor>("coral");
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [editingTopicName, setEditingTopicName] = useState("");
  const [editingTopicColor, setEditingTopicColor] = useState<TopicColor>("coral");
  const [topicBusy, setTopicBusy] = useState(false);

  const [draggingMeetingId, setDraggingMeetingId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null); // "all" | topic.id | null
  const [justDroppedTarget, setJustDroppedTarget] = useState<string | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const dropPulseTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (dropPulseTimer.current !== null) window.clearTimeout(dropPulseTimer.current);
  }, []);

  useEffect(() => {
    if (creatingTopic) {
      requestAnimationFrame(() => createInputRef.current?.focus());
    }
  }, [creatingTopic]);

  useEffect(() => {
    if (editingTopicId) {
      requestAnimationFrame(() => editInputRef.current?.select());
    }
  }, [editingTopicId]);

  const topicById = useMemo(() => new Map(topics.map((topic) => [topic.id, topic])), [topics]);
  const topicCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of allMeetings) {
      if (item.topicId) counts.set(item.topicId, (counts.get(item.topicId) ?? 0) + 1);
    }
    return counts;
  }, [allMeetings]);

  const draggingMeeting = useMemo(
    () => (draggingMeetingId ? allMeetings.find((item) => item.id === draggingMeetingId) ?? null : null),
    [allMeetings, draggingMeetingId]
  );

  // 收藏置顶 + 时间分组（搜索时退回纯时间分组），meetings/搜索状态变化时才重算。
  const groups = useMemo(() => groupLibraryMeetings(meetings, searching), [meetings, searching]);
  const visibleMeetingIds = useMemo(() => groups.flatMap((group) => group.meetings.map((meeting) => meeting.id)), [groups]);
  const enteringMeetingIds = useEnteringItemIds(`library:${selectedTopicId ?? "all"}:${appliedSearch}`, visibleMeetingIds);

  const openTopicCreator = () => {
    setTopicsCollapsed(false);
    setEditingTopicId(null);
    setNewTopicName("");
    setNewTopicColor(TOPIC_COLOR_OPTIONS[topics.length % TOPIC_COLOR_OPTIONS.length].id);
    setCreatingTopic(true);
  };

  const submitNewTopic = async () => {
    const trimmed = newTopicName.trim();
    if (!trimmed || topicBusy) {
      setCreatingTopic(false);
      return;
    }
    setTopicBusy(true);
    try {
      await onCreateTopic({ name: trimmed, color: newTopicColor });
      setNewTopicName("");
      setCreatingTopic(false);
    } finally {
      setTopicBusy(false);
    }
  };

  const startEditingTopic = (topic: MeetingTopic) => {
    setCreatingTopic(false);
    setEditingTopicId(topic.id);
    setEditingTopicName(topic.name);
    setEditingTopicColor(topic.color);
  };

  const submitEditTopic = async () => {
    if (!editingTopicId || topicBusy) return;
    const trimmed = editingTopicName.trim();
    if (!trimmed) {
      setEditingTopicId(null);
      return;
    }
    setTopicBusy(true);
    try {
      await onUpdateTopic(editingTopicId, { name: trimmed, color: editingTopicColor });
      setEditingTopicId(null);
    } finally {
      setTopicBusy(false);
    }
  };

  const isMeetingDragEvent = (event: React.DragEvent) =>
    Boolean(draggingMeetingId) || Array.from(event.dataTransfer.types).includes(MEETING_DRAG_MIME);

  const handleMeetingDragStart = (event: React.DragEvent, meeting: Meeting) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(MEETING_DRAG_MIME, meeting.id);
    event.dataTransfer.setData("text/plain", meeting.id);
    setDraggingMeetingId(meeting.id);
    // 拖拽开始时若主题区处于收起状态，自动展开方便落位。
    if (topicsCollapsed) setTopicsCollapsed(false);
  };

  const handleMeetingDragEnd = () => {
    setDraggingMeetingId(null);
    setDragOverTarget(null);
  };

  const handleTopicDragOver = (event: React.DragEvent, targetKey: string) => {
    if (!isMeetingDragEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (dragOverTarget !== targetKey) setDragOverTarget(targetKey);
  };

  const handleTopicDrop = (event: React.DragEvent, targetTopicId: string | null) => {
    if (!isMeetingDragEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const meetingId = event.dataTransfer.getData(MEETING_DRAG_MIME) || draggingMeetingId;
    const targetKey = targetTopicId ?? "all";
    setDraggingMeetingId(null);
    setDragOverTarget(null);
    if (!meetingId) return;
    void onAssignMeetingTopic(meetingId, targetTopicId).then(() => {
      setJustDroppedTarget(targetKey);
      if (dropPulseTimer.current !== null) window.clearTimeout(dropPulseTimer.current);
      dropPulseTimer.current = window.setTimeout(() => setJustDroppedTarget(null), 580);
    });
  };

  /** 会议库支持方向键浏览：焦点移动不直接切换会议，Enter/空格仍由按钮原生行为确认。 */
  const handleMeetingListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".meeting-row"));
    if (!rows.length) return;
    event.preventDefault();
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? rows.length - 1
        : event.key === "ArrowDown"
          ? Math.min(rows.length - 1, current + 1)
          : Math.max(0, current <= 0 ? 0 : current - 1);
    rows[next]?.focus();
  };

  const activeTopic = selectedTopicId ? topicById.get(selectedTopicId) ?? null : null;

  return (
    <aside className={`sidebar${draggingMeetingId ? " is-dragging-meeting" : ""}`} id="meeting-library" aria-label="会议库">
      <div className="brand">
        <BrandMark className="brand__mark" size={25} />
        <span>MinuteFlow</span>
      </div>

      {/* 主按钮保持零填写一键开会；完整表单收在右侧下拉箭头里。 */}
      <div className="new-meeting-split">
        <button className="new-meeting" onClick={onQuickStart} title="立即创建会议并开始录音，无需填写任何信息">
          <Microphone size={18} weight="bold" />
          新建会议
        </button>
        <button
          className="new-meeting-more"
          onClick={onNew}
          aria-label="使用模板新建会议"
          title="模板、会议模式与参与者"
        >
          <CaretDown size={14} weight="bold" />
        </button>
      </div>

      <div
        className="search-box"
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest("input, button")) return;
          event.preventDefault();
          searchInputRef.current?.focus();
        }}
      >
        <MagnifyingGlass size={17} aria-hidden="true" />
        <input
          ref={searchInputRef}
          id="meeting-search"
          type="search"
          aria-label="搜索会议或内容"
          value={search}
          placeholder="搜索会议或内容"
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            void setSearch(event.currentTarget.value);
          }}
          onChange={(event) => {
            const composing = composingRef.current || Boolean((event.nativeEvent as InputEvent).isComposing);
            void setSearch(event.target.value, { composing });
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search) {
              event.preventDefault();
              event.stopPropagation();
              void setSearch("");
            }
          }}
        />
        {hasSearchInput ? (
          <button
            type="button"
            className="search-clear"
            aria-label="清除搜索"
            onClick={() => {
              void setSearch("");
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} weight="bold" />
          </button>
        ) : (
          <kbd>{shortcutLabel("K")}</kbd>
        )}
      </div>

      {/* 扁平一层主题区：支持新建、重命名、换色、删除，以及拖拽会议直接归入/移出主题。 */}
      <section
        className={`sidebar-topics${draggingMeetingId ? " is-drop-ready" : ""}`}
        aria-label="主题"
      >
        <div className="sidebar-topics__head">
          <button
            type="button"
            className="sidebar-topics__toggle"
            aria-expanded={!topicsCollapsed}
            onClick={() => setTopicsCollapsed((value) => !value)}
          >
            {topicsCollapsed ? <CaretRight size={11} weight="bold" /> : <CaretDown size={11} weight="bold" />}
            <span>主题</span>
          </button>
          <button
            type="button"
            className="sidebar-topics__add"
            aria-label="新建主题"
            title="新建主题"
            onClick={openTopicCreator}
          >
            <Plus size={13} weight="bold" />
          </button>
        </div>

        {!topicsCollapsed && (
          <div
            className="sidebar-topics__list"
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOverTarget(null);
              }
            }}
          >
            <div
              className={[
                "topic-row",
                selectedTopicId === null ? "is-selected" : "",
                dragOverTarget === "all" ? "is-drop-target" : "",
                justDroppedTarget === "all" ? "is-just-dropped" : ""
              ].filter(Boolean).join(" ")}
              onDragOver={(event) => handleTopicDragOver(event, "all")}
              onDrop={(event) => handleTopicDrop(event, null)}
            >
              <button
                type="button"
                className="topic-row__main"
                aria-current={selectedTopicId === null ? "page" : undefined}
                onClick={() => onSelectTopic(null)}
              >
                <SquaresFour size={14} weight={selectedTopicId === null ? "duotone" : "regular"} className="topic-row__all-icon" />
                <span className="topic-row__name">全部会议</span>
                {dragOverTarget === "all" && draggingMeeting?.topicId ? (
                  <span className="topic-row__drop-hint">移出主题</span>
                ) : (
                  <span className="topic-row__count">{allMeetings.length}</span>
                )}
              </button>
            </div>

            {topics.map((topic) => {
              const isEditing = editingTopicId === topic.id;
              const isSelected = selectedTopicId === topic.id;
              const isDropTarget = dragOverTarget === topic.id;
              const isSameTopic = draggingMeeting?.topicId === topic.id;
              const count = topicCounts.get(topic.id) ?? 0;

              if (isEditing) {
                return (
                  <form
                    key={topic.id}
                    className="topic-inline-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void submitEditTopic();
                    }}
                  >
                    <input
                      ref={editInputRef}
                      type="text"
                      maxLength={32}
                      value={editingTopicName}
                      aria-label="编辑主题名称"
                      onChange={(event) => setEditingTopicName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setEditingTopicId(null);
                        }
                      }}
                    />
                    <div className="topic-inline-form__bar">
                      <div className="topic-color-picker" role="radiogroup" aria-label="主题色标">
                        {TOPIC_COLOR_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={editingTopicColor === opt.id}
                            aria-label={opt.label}
                            className={`topic-color-swatch topic-dot--${opt.id}${editingTopicColor === opt.id ? " is-active" : ""}`}
                            onClick={() => setEditingTopicColor(opt.id)}
                          />
                        ))}
                      </div>
                      <div className="topic-inline-form__actions">
                        <button type="button" className="topic-inline-btn" aria-label="取消" onClick={() => setEditingTopicId(null)}>
                          <X size={12} weight="bold" />
                        </button>
                        <button type="submit" className="topic-inline-btn is-confirm" disabled={topicBusy || !editingTopicName.trim()} aria-label="保存主题">
                          <Check size={12} weight="bold" />
                        </button>
                      </div>
                    </div>
                  </form>
                );
              }

              return (
                <div
                  key={topic.id}
                  className={[
                    "topic-row",
                    isSelected ? "is-selected" : "",
                    isDropTarget ? "is-drop-target" : "",
                    justDroppedTarget === topic.id ? "is-just-dropped" : ""
                  ].filter(Boolean).join(" ")}
                  onDragOver={(event) => handleTopicDragOver(event, topic.id)}
                  onDrop={(event) => handleTopicDrop(event, topic.id)}
                >
                  <button
                    type="button"
                    className="topic-row__main"
                    aria-current={isSelected ? "page" : undefined}
                    title={topic.name}
                    onClick={() => onSelectTopic(topic.id)}
                    onDoubleClick={() => startEditingTopic(topic)}
                  >
                    <span className={`topic-dot topic-dot--${topic.color}`} aria-hidden="true" />
                    <span className="topic-row__name">{topic.name}</span>
                    {isDropTarget ? (
                      <span className="topic-row__drop-hint">{isSameTopic ? "已在此主题" : "移入"}</span>
                    ) : (
                      <span className="topic-row__count">{count}</span>
                    )}
                  </button>
                  <div className="topic-row__actions">
                    <button
                      type="button"
                      className="topic-row__action"
                      aria-label={`编辑主题 ${topic.name}`}
                      title="重命名或改色"
                      onClick={() => startEditingTopic(topic)}
                    >
                      <PencilSimple size={12} />
                    </button>
                    <button
                      type="button"
                      className="topic-row__action is-danger"
                      aria-label={`删除主题 ${topic.name}`}
                      title="删除主题（保留会议）"
                      onClick={() => void onDeleteTopic(topic.id)}
                    >
                      <Trash size={12} />
                    </button>
                  </div>
                </div>
              );
            })}

            {creatingTopic && (
              <form
                className="topic-inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitNewTopic();
                }}
              >
                <input
                  ref={createInputRef}
                  type="text"
                  maxLength={32}
                  placeholder="输入主题名称…"
                  aria-label="新建主题名称"
                  value={newTopicName}
                  onChange={(event) => setNewTopicName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setCreatingTopic(false);
                    }
                  }}
                />
                <div className="topic-inline-form__bar">
                  <div className="topic-color-picker" role="radiogroup" aria-label="选择主题色标">
                    {TOPIC_COLOR_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={newTopicColor === opt.id}
                        aria-label={opt.label}
                        className={`topic-color-swatch topic-dot--${opt.id}${newTopicColor === opt.id ? " is-active" : ""}`}
                        onClick={() => setNewTopicColor(opt.id)}
                      />
                    ))}
                  </div>
                  <div className="topic-inline-form__actions">
                    <button type="button" className="topic-inline-btn" aria-label="取消新建主题" onClick={() => setCreatingTopic(false)}>
                      <X size={12} weight="bold" />
                    </button>
                    <button type="submit" className="topic-inline-btn is-confirm" disabled={topicBusy || !newTopicName.trim()} aria-label="创建主题">
                      <Check size={12} weight="bold" />
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        )}
      </section>

      <div className="meeting-groups" onKeyDown={handleMeetingListKeyDown}>
        {groups.map((group) => (
          <section key={group.key} className={`meeting-group ${group.key === "favorites" ? "meeting-group--favorites" : ""}`}>
            <h2>
              {group.key === "favorites" && <Star size={11} weight="fill" />}
              {group.label}
            </h2>
            {group.meetings.map((meeting) => {
              const snippet = searching ? findMeetingSearchSnippet(meeting, appliedSearch) : null;
              const meetingTopic = selectedTopicId === null && meeting.topicId ? topicById.get(meeting.topicId) : null;
              const isDragging = draggingMeetingId === meeting.id;
              return (
                <div
                  key={meeting.id}
                  draggable
                  onDragStart={(event) => handleMeetingDragStart(event, meeting)}
                  onDragEnd={handleMeetingDragEnd}
                  className={[
                    "meeting-row-wrap",
                    enteringMeetingIds.has(meeting.id) ? "content-motion-enter" : "",
                    isDragging ? "is-dragging" : ""
                  ].filter(Boolean).join(" ")}
                >
                  <button
                    className={`meeting-row ${selectedId === meeting.id ? "is-selected" : ""}`}
                    aria-current={selectedId === meeting.id ? "page" : undefined}
                    title={`${meeting.title}（可拖拽至左侧主题归类）`}
                    onClick={() => onSelect(meeting.id)}
                  >
                    <span className="meeting-row__title">
                      {meeting.status === "recording" && <i />}
                      {searching
                        ? splitHighlight(meeting.title, appliedSearch).map((part, index) =>
                            part.match ? <mark key={`hl-${index}`}>{part.text}</mark> : <span key={`hl-${index}`}>{part.text}</span>)
                        : meeting.title}
                    </span>
                    {snippet && (
                      <span className="meeting-row__snippet">
                        {splitHighlight(snippet, appliedSearch).map((part, index) =>
                          part.match ? <mark key={`sn-${index}`}>{part.text}</mark> : <span key={`sn-${index}`}>{part.text}</span>)}
                      </span>
                    )}
                    <span className="meeting-row__meta">
                      {formatDate(meeting.scheduledAt)}
                      {meeting.status === "recording" ? (
                        <strong>进行中</strong>
                      ) : (
                        <span>{formatDuration(meeting.durationSeconds)}</span>
                      )}
                      {meetingTopic && (
                        <span className="meeting-row__topic">
                          <i className={`topic-dot topic-dot--${meetingTopic.color}`} aria-hidden="true" />
                          {meetingTopic.name}
                        </span>
                      )}
                    </span>
                  </button>
                  <button
                    className="meeting-row-delete"
                    aria-label={`移到最近删除 ${meeting.title}`}
                    title="移到最近删除，可随时恢复"
                    onClick={() => onDeleteMeeting(meeting.id)}
                  >
                    <Trash size={14} />
                  </button>
                  <button
                    className={`meeting-row-fav ${meeting.favorite ? "is-favorited" : ""}`}
                    aria-label={meeting.favorite ? `取消收藏 ${meeting.title}` : `收藏 ${meeting.title}`}
                    title={meeting.favorite ? "取消收藏" : "收藏，固定在列表顶部"}
                    onClick={() => onToggleFavorite(meeting.id)}
                  >
                    <Star size={14} weight={meeting.favorite ? "fill" : "regular"} />
                  </button>
                </div>
              );
            })}
          </section>
        ))}
        {searching && !groups.length && (
          <div className="sidebar-empty">
            <p>没有找到与「{appliedSearch}」匹配的会议</p>
            <button onClick={() => {
              void setSearch("");
              searchInputRef.current?.focus();
            }}>清除搜索，查看全部会议</button>
          </div>
        )}
        {!searching && activeTopic && !groups.length && (
          <div className="sidebar-empty sidebar-empty--topic">
            <p>「{activeTopic.name}」暂无会议</p>
            <span>拖动任意会议到此主题，或直接新建会议</span>
          </div>
        )}
      </div>

      <nav className="sidebar-actions" aria-label="辅助功能">
        <button onClick={onImport}>
          <FileArrowUp size={18} />
          导入录音
        </button>
        <button onClick={onTrash}><Trash size={18} />最近删除</button>
        <button
          onClick={onSettings}
          title={updateReady ? "新版本已就绪，点击查看更新内容或重启更新" : undefined}
        >
          <GearSix size={18} />
          设置
          {updateReady && <span className="sidebar-update-dot" aria-label="有新版本待重启更新" />}
        </button>
      </nav>
    </aside>
  );
}

/** 侧栏日期优先给相对语义，减少用户在无意义的 MM-DD 数字里找「今天」。 */
function formatDate(value: string) {
  const date = new Date(value);
  const now = new Date();
  const startOfDay = (input: Date) => new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime();
  const dayDelta = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (dayDelta === 0) return `今天 ${time}`;
  if (dayDelta === 1) return `昨天 ${time}`;
  const prefix = date.getFullYear() === now.getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  return `${prefix} ${time}`;
}
