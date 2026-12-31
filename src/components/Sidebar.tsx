/**
 * 会议库侧栏（工作区左栏）：品牌、新建入口、搜索框、主题轨道（支持创建/重命名/删主题及
 * 拖拽会议改主题）、收藏置顶 + 按时间分组的会议列表，以及底部辅助功能。
 *
 * 列表的动效都在表达「还是那一场会议」：
 * - 每行左侧是日期徽章（随主题着色，录音中变成跳动的声波），分组标题吸顶、可折叠；
 * - 收藏、改主题、新会议插入、删除时，行从旧位置弹簧滑到新位置（FLIP）；
 * - 选中底板从上一行形变到新行，悬停底板在行间滑动并带一盏跟随指针的柔光；
 * - 触控板双指横扫：向右收藏、向左移到最近删除，跟手、越界橡皮筋、松手按位移决定；
 * - 悬停露出 ⋯ / 删除 / 收藏；右键 / ⋯ / Shift+F10 打开上下文菜单（含「移到主题」钻入子菜单），⌘/Ctrl+⌫ 移到最近删除。
 * 列表数据来自 Zustand store 的 meetings/topics；拖拽使用自定义 MIME 避免触发文件拖放导入遮罩。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent } from "react";
import {
  CaretDown,
  CaretRight,
  ChatTeardropText,
  CheckSquare,
  DotsThree,
  FileArrowUp,
  FolderSimple,
  FolderSimpleMinus,
  GearSix,
  MagnifyingGlass,
  Microphone,
  Star,
  Trash,
  X,
  Presentation
} from "@phosphor-icons/react";
import type { Meeting, MeetingTopic, PageSearchHit, TopicColor } from "../types";
import { useMeetingStore } from "../store/meetingStore";
import { useLibraryTrail } from "../lib/chat-sessions";
import { formatDuration } from "../lib/format";
import { shortcutLabel } from "../lib/platform";
import { groupLibraryMeetings, splitHighlight, type LibraryGroup } from "../lib/library";
import { COLLAPSED_GROUPS_KEY, parseCollapsedGroups } from "../lib/list-motion";
import { prefersReducedMotion, springToken } from "../lib/motion";
import { formatPageTime } from "../../shared/meeting-pages.mjs";
import { findMeetingSearchSnippet } from "../../shared/meeting-search.mjs";
import { BrandMark } from "./BrandMark";
import { hideHoverPlate, useHoverPlate, useListFlip, useRowSwipe, useSelectionMorph, useStickyHeads } from "../hooks/useLibraryMotion";
import { LibraryMenu, menuAnchorFrom, type MenuAnchor, type MenuEntry } from "./LibraryMenu";
import { LibraryTimeline, TimelineMeetingMeta } from "./LibraryTimeline";
import { LibraryTopicShelf, MEETING_DRAG_MIME } from "./LibraryTopicShelf";
import "./library-sidebar.css";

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
  onDeleteTopic(id: string): Promise<boolean>;
  onAssignMeetingTopic(meetingId: string, topicId: string | null): Promise<void>;
  onNotify(message: string): void;
  /** 一键开会：免填写，直接创建会议并开始录音。 */
  onQuickStart(): void;
  /** 跨会议提问；topicId 为 null 表示全部会议。 */
  onAskLibrary(topicId: string | null, question?: string): void;
  /** 打开着的跨会议问答：正在读和被引用的会议在列表里亮起。 */
  trailSessionId?: string | null;
  /** 打开完整新建表单（模板/模式/参与者）。 */
  onNew(): void;
  onImport(): void;
  /** 行内星标：收藏/取消收藏某个会议。 */
  /** 命中的是画面里的字：打开会议后定位到那一页。 */
  onLocatePage(hit: PageSearchHit): void;
  onToggleFavorite(id: string): void;
  /** 行内删除：软删除移入最近删除（可恢复）。 */
  onDeleteMeeting(id: string): void;
  /** 所有会议里没做完的事。 */
  onTodos(): void;
  onTrash(): void;
  onSettings(): void;
  /** 后台更新已下载就绪，等待重启安装时在设置入口展示微标。 */
  updateReady?: boolean;
  timelinePreview?: boolean;
}

function readCollapsedGroups() {
  try {
    return parseCollapsedGroups(window.localStorage.getItem(COLLAPSED_GROUPS_KEY));
  } catch {
    return new Set<string>();
  }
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
  onAskLibrary,
  trailSessionId = null,
  onNotify,
  onQuickStart,
  onNew,
  onImport,
  onLocatePage,
  onToggleFavorite,
  onDeleteMeeting,
  onTodos,
  onTrash,
  onSettings,
  updateReady = false,
  timelinePreview = false
}: SidebarProps) {
  const search = useMeetingStore((state) => state.search);
  const appliedSearch = useMeetingStore((state) => state.appliedSearch);
  const searchResultIds = useMeetingStore((state) => state.searchResultIds);
  const pageHits = useMeetingStore((state) => state.searchPageHits);
  const setSearch = useMeetingStore((state) => state.setSearch);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const hasSearchInput = search.length > 0;
  const searching = searchResultIds !== null && appliedSearch.length > 0;

  const [draggingMeetingId, setDraggingMeetingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsedGroups);
  const [menu, setMenu] = useState<{ meetingId: string; anchor: MenuAnchor; returnFocus: HTMLElement | null } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hoverPlateRef = useRef<HTMLSpanElement>(null);

  const trail = useLibraryTrail(trailSessionId);
  const topicById = useMemo(() => new Map(topics.map((topic) => [topic.id, topic])), [topics]);
  // 收藏置顶 + 时间分组（搜索时退回纯时间分组），meetings/搜索状态变化时才重算。
  const groups = useMemo(() => groupLibraryMeetings(meetings, searching), [meetings, searching]);
  const flip = useListFlip(listRef, `${selectedTopicId ?? "all"}\u0000${searching ? appliedSearch : ""}`);
  useSelectionMorph(listRef, selectedId);
  useHoverPlate(listRef, hoverPlateRef);
  useStickyHeads(listRef);
  useRowSwipe(listRef, (id, action, item) => {
    if (action === "favorite") onToggleFavorite(id);
    else collapseThenDelete(id, item);
  });

  // 外部选中了折叠分组里的会议（新建、导入、⌘K 跳转）：先把那一组展开，选中项总是看得见。
  useEffect(() => {
    if (!selectedId || searching) return;
    const group = groups.find((item) => item.meetings.some((meeting) => meeting.id === selectedId));
    if (group && collapsed.has(group.key)) toggleGroup(group.key);
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggleGroup(key: LibraryGroup["key"]) {
    const reduced = prefersReducedMotion();
    const duration = reduced ? 0 : springToken("smooth").duration;
    flip.suspend(duration + 40);
    hideHoverPlate(listRef.current);
    const body = listRef.current?.querySelector<HTMLElement>(`.lib-group[data-group="${key}"] .lib-group__body`);
    if (body && !reduced) {
      body.dataset.animating = "true";
      window.setTimeout(() => { delete body.dataset.animating; }, duration);
    }
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        window.localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...next]));
      } catch {
        // 无法持久化时只在本次会话里记住。
      }
      return next;
    });
  }

  /** 先让行收起高度、下面的行补位，再真正删除：删除这个动作有来处也有去处。 */
  function collapseThenDelete(id: string, item?: HTMLElement | null) {
    const element = item ?? listRef.current?.querySelector<HTMLElement>(`.lib-item[data-flip-key="${CSS.escape(id)}"]`);
    if (!element || prefersReducedMotion() || element.dataset.exiting) {
      onDeleteMeeting(id);
      return;
    }
    element.dataset.exiting = "true";
    hideHoverPlate(listRef.current);
    const slide = element.querySelector<HTMLElement>(".lib-item__slide");
    const fromSwipe = element.classList.contains("is-swiping");
    const height = element.offsetHeight;
    flip.suspend(420);
    const fade = fromSwipe || !slide
      ? null
      : slide.animate(
        [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-18px) scale(.97)" }],
        { duration: 170, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" }
      );
    const collapse = () => {
      const spring = springToken("smooth");
      const shrink = element.animate(
        [{ height: `${height}px`, opacity: 1 }, { height: "0px", opacity: 0, marginBlock: "0px" }],
        { duration: Math.min(spring.duration, 380), easing: spring.easing, fill: "forwards" }
      );
      shrink.onfinish = () => {
        onDeleteMeeting(id);
        // 删除失败（行仍在）时把行还原，不留下一条看不见的空位。
        window.setTimeout(() => {
          if (!element.isConnected) return;
          element.getAnimations({ subtree: true }).forEach((animation) => animation.cancel());
          element.classList.remove("is-swiping");
          delete element.dataset.exiting;
          delete element.dataset.swipe;
          delete element.dataset.armed;
          if (slide) slide.style.translate = "";
        }, 1500);
      };
    };
    if (fade) fade.onfinish = collapse;
    else collapse();
  }

  async function assignTopic(meeting: Meeting, topicId: string | null) {
    try {
      await onAssignMeetingTopic(meeting.id, topicId);
      const topic = topicId ? topicById.get(topicId) : undefined;
      onNotify(topic ? `已移入「${topic.name}」` : "已移出主题");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "更改主题失败。");
    }
  }

  function meetingMenuItems(meeting: Meeting): MenuEntry[] {
    const entries: MenuEntry[] = [
      {
        kind: "item",
        id: "favorite",
        label: meeting.favorite ? "取消收藏" : "收藏",
        icon: <Star size={15} weight={meeting.favorite ? "fill" : "regular"} />,
        onSelect: () => onToggleFavorite(meeting.id)
      }
    ];
    if (topics.length) {
      const current = meeting.topicId ?? null;
      entries.push({
        kind: "submenu",
        id: "topic",
        label: "移到主题",
        icon: <FolderSimple size={15} />,
        items: [
          ...topics.map((topic): MenuEntry => ({
            kind: "item",
            id: topic.id,
            label: topic.name,
            icon: <i className={`topic-dot topic-dot--${topic.color}`} />,
            checked: current === topic.id,
            onSelect: () => { if (current !== topic.id) void assignTopic(meeting, topic.id); }
          })),
          ...(current ? [
            { kind: "separator", id: "sep-topic" } as MenuEntry,
            { kind: "item", id: "none", label: "移出主题", icon: <FolderSimpleMinus size={15} />, onSelect: () => void assignTopic(meeting, null) } as MenuEntry
          ] : [])
        ]
      });
    }
    entries.push(
      { kind: "separator", id: "sep-delete" },
      { kind: "item", id: "delete", label: "移到最近删除", icon: <Trash size={15} />, tone: "danger", onSelect: () => collapseThenDelete(meeting.id) }
    );
    return entries;
  }

  function handleMeetingDragStart(event: DragEvent, meeting: Meeting) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(MEETING_DRAG_MIME, meeting.id);
    // 拖拽影像是一颗带主题色的小胶囊，读起来就是「把这场会议拿起来」，而不是整行截图。
    const topic = meeting.topicId ? topicById.get(meeting.topicId) : undefined;
    const ghost = document.createElement("div");
    ghost.className = "lib-drag-ghost";
    if (topic) ghost.dataset.color = topic.color;
    ghost.textContent = meeting.title;
    document.body.appendChild(ghost);
    event.dataTransfer.setDragImage(ghost, 18, 16);
    window.setTimeout(() => ghost.remove(), 0);
    setDraggingMeetingId(meeting.id);
  }

  /** 会议库支持方向键浏览：焦点移动不直接切换会议，Enter/空格仍由按钮原生行为确认。 */
  const handleMeetingListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (!(event.target as HTMLElement).closest(".lib-row, .lib-group__toggle, .lib-row__actions")) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".lib-row")).filter((row) => !row.closest("[inert]"));
    if (!rows.length) return;
    event.preventDefault();
    const focusedRow = document.activeElement?.closest(".lib-item")?.querySelector<HTMLButtonElement>(".lib-row");
    const current = focusedRow ? rows.indexOf(focusedRow) : -1;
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
  const menuMeeting = menu ? allMeetings.find((meeting) => meeting.id === menu.meetingId) ?? null : null;

  function renderMeeting(meeting: Meeting, showDate = false) {
    const textSnippet = searching ? findMeetingSearchSnippet(meeting, appliedSearch) : null;
    // 只有画面里有这个词时，说明在哪一页；点开直接定位到那一页。
    const pageHit = searching && !textSnippet && !meeting.title.includes(appliedSearch) ? pageHits[meeting.id] : undefined;
    const snippet = textSnippet ?? pageHit?.text ?? null;
    const topic = meeting.topicId ? topicById.get(meeting.topicId) : undefined;
    const showTopic = selectedTopicId === null && topic;
    const isDragging = draggingMeetingId === meeting.id;
    const isSelected = selectedId === meeting.id;
    const recording = meeting.status === "recording";
    const date = new Date(meeting.scheduledAt);
    const mark = trail.get(meeting.id);
    const overview = !searching && isSelected
      ? meeting.summary.overview?.trim() || meeting.summary.keyPoints.find((point) => point.trim())
      : undefined;
    const excerpt = overview && (
      <span className={timelinePreview ? "library-timeline-overview" : "lib-row__overview"}>{overview}</span>
    );
    return (
      <div
        key={meeting.id}
        draggable
        onDragStart={(event) => handleMeetingDragStart(event, meeting)}
        onDragEnd={() => setDraggingMeetingId(null)}
        onContextMenu={(event) => {
          event.preventDefault();
          const row = event.currentTarget.querySelector<HTMLElement>(".lib-row");
          setMenu({ meetingId: meeting.id, anchor: menuAnchorFrom(event, event.currentTarget), returnFocus: row });
        }}
        className={[
          "lib-item",
          isSelected ? "is-selected" : "",
          isDragging ? "is-dragging" : "",
          meeting.favorite ? "is-favorite" : "",
          mark ? `is-${mark.state}` : ""
        ].filter(Boolean).join(" ")}
        data-flip-key={meeting.id}
        data-color={topic?.color}
        style={mark ? { "--trail-order": mark.order } as CSSProperties : undefined}
      >
        <div className="lib-item__swipe" aria-hidden="true">
          <span className="lib-item__swipe-fav"><Star size={17} weight="fill" /></span>
          <span className="lib-item__swipe-del"><Trash size={17} weight="fill" /></span>
        </div>
        <div className="lib-item__slide">
          {isSelected && <span className="lib-plate" aria-hidden="true" />}
          <button
            className="lib-row"
            data-meeting-id={meeting.id}
            aria-current={isSelected ? "page" : undefined}
            title={meeting.title}
            onClick={() => {
              onSelect(meeting.id);
              if (pageHit) onLocatePage(pageHit);
            }}
            onKeyDown={(event) => {
              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({ meetingId: meeting.id, anchor: { x: rect.left + 12, y: rect.bottom - 4 }, returnFocus: event.currentTarget });
                return;
              }
              if ((event.metaKey || event.ctrlKey) && (event.key === "Backspace" || event.key === "Delete")) {
                event.preventDefault();
                const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".lib-row") ?? []).filter((row) => !row.closest("[inert]"));
                const index = rows.indexOf(event.currentTarget);
                (rows[index + 1] ?? rows[index - 1])?.focus();
                collapseThenDelete(meeting.id);
              }
            }}
          >
            <span className="lib-row__badge" aria-hidden="true" data-live={recording || undefined}>
              {recording ? (
                <span className="lib-row__wave"><i /><i /><i /><i /></span>
              ) : (
                <>
                  <small>{date.getMonth() + 1}月</small>
                  <strong>{date.getDate()}</strong>
                </>
              )}
            </span>
            <span className="lib-row__body">
              <span className="lib-row__title">
                {searching
                  ? splitHighlight(meeting.title, appliedSearch).map((part, index) =>
                      part.match ? <mark key={`hl-${index}`}>{part.text}</mark> : <span key={`hl-${index}`}>{part.text}</span>)
                  : meeting.title}
              </span>
              {snippet && (
                <span className="lib-row__snippet">
                  {pageHit && <b><Presentation size={12} aria-hidden="true" />画面 {formatPageTime(pageHit.startMs)}</b>}
                  {splitHighlight(snippet, appliedSearch).map((part, index) =>
                    part.match ? <mark key={`sn-${index}`}>{part.text}</mark> : <span key={`sn-${index}`}>{part.text}</span>)}
                </span>
              )}
              {!timelinePreview && excerpt}
              {mark && <span className="sr-only">{mark.state === "reading" ? "正在读这场会议" : "回答引用了这场会议"}</span>}
              <span className="lib-row__meta">
                {timelinePreview ? (
                  <TimelineMeetingMeta meeting={meeting} showDate={showDate || searching} />
                ) : (
                  <>
                    <time dateTime={meeting.scheduledAt}>
                      <span className="sr-only">{date.getMonth() + 1}月{date.getDate()}日 </span>
                      {formatTime(date)}
                    </time>
                    {recording ? <strong>进行中</strong> : <span>{formatDuration(meeting.durationSeconds)}</span>}
                  </>
                )}
                {showTopic && (
                  <span className="lib-row__topic">
                    <i className={`topic-dot topic-dot--${topic.color}`} aria-hidden="true" />
                    {topic.name}
                  </span>
                )}
              </span>
              {timelinePreview && excerpt}
            </span>
          </button>
          <div className="lib-row__actions">
            <button
              type="button"
              className={`lib-row__fav ${meeting.favorite ? "is-on" : ""}`}
              aria-label={meeting.favorite ? `取消收藏 ${meeting.title}` : `收藏 ${meeting.title}`}
              title={meeting.favorite ? "取消收藏" : "收藏"}
              onClick={() => onToggleFavorite(meeting.id)}
            >
              <Star size={14} weight={meeting.favorite ? "fill" : "regular"} />
            </button>
            <button
              type="button"
              className="lib-row__delete"
              aria-label={`移到最近删除 ${meeting.title}`}
              title="移到最近删除，可随时恢复"
              onClick={(event) => {
                // 键盘触发时焦点交给相邻的行，不随被删的行一起消失。
                if (event.detail === 0) {
                  const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".lib-row") ?? []).filter((row) => !row.closest("[inert]"));
                  const own = event.currentTarget.closest(".lib-item")?.querySelector<HTMLElement>(".lib-row");
                  const index = own ? rows.indexOf(own) : -1;
                  (rows[index + 1] ?? rows[index - 1])?.focus();
                }
                collapseThenDelete(meeting.id);
              }}
            >
              <Trash size={14} />
            </button>
            <button
              type="button"
              className="lib-row__more"
              aria-label={`更多操作 ${meeting.title}`}
              title="更多操作"
              aria-haspopup="menu"
              aria-expanded={menu?.meetingId === meeting.id}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({ meetingId: meeting.id, anchor: { x: rect.left - 4, y: rect.bottom + 6 }, returnFocus: event.currentTarget });
              }}
            >
              <DotsThree size={15} weight="bold" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <aside className={`sidebar sidebar--shelf sidebar--flow${timelinePreview ? " sidebar--timeline" : ""}${draggingMeetingId ? " is-dragging-meeting" : ""}`} id="meeting-library" aria-label="会议库">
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

      <LibraryTopicShelf
        topics={topics}
        meetings={allMeetings}
        selectedTopic={activeTopic}
        draggingMeetingId={draggingMeetingId}
        onSelect={onSelectTopic}
        onCreate={onCreateTopic}
        onUpdate={onUpdateTopic}
        onDelete={onDeleteTopic}
        onAssign={onAssignMeetingTopic}
        onAsk={(topicId) => onAskLibrary(topicId)}
        onNotify={onNotify}
      />

      {timelinePreview && !searching && meetings.length > 0 ? (
        <LibraryTimeline
          key={selectedTopicId ?? "all"}
          meetings={meetings}
          selectedId={selectedId}
          renderMeeting={renderMeeting}
          onKeyDown={handleMeetingListKeyDown}
        />
      ) : (
        <div ref={listRef} className="lib-list" data-edge="none" onKeyDown={handleMeetingListKeyDown}>
          <span ref={hoverPlateRef} className="lib-hover-plate" data-state="hidden" aria-hidden="true" />
          {groups.map((group) => {
            const isCollapsed = !searching && collapsed.has(group.key);
            const bodyId = `lib-group-${group.key}`;
            const label = (
              <>
                {group.key === "favorites" && <Star className="lib-group__star" size={11} weight="fill" aria-hidden="true" />}
                <span className="lib-group__label">{group.label}</span>
                <span className="lib-group__count" aria-hidden={!isCollapsed}>{group.meetings.length}</span>
              </>
            );
            return (
              <section key={group.key} className="lib-group" data-group={group.key} aria-labelledby={`${bodyId}-head`}>
                <h2 className="lib-group__head" id={`${bodyId}-head`} data-flip-key={`head:${group.key}`} data-flip-sticky="">
                  {searching ? (
                    <span className="lib-group__toggle">{label}</span>
                  ) : (
                    <button
                      type="button"
                      className="lib-group__toggle"
                      aria-label={`${group.label}，${group.meetings.length} 场`}
                      aria-expanded={!isCollapsed}
                      aria-controls={bodyId}
                      onClick={() => toggleGroup(group.key)}
                    >
                      <CaretRight className="lib-group__chev" size={10} weight="bold" aria-hidden="true" />
                      {label}
                    </button>
                  )}
                </h2>
                <div id={bodyId} className="lib-group__body" data-collapsed={isCollapsed} inert={isCollapsed}>
                  <div className="lib-group__inner">
                    {group.meetings.map((meeting) => renderMeeting(meeting, true))}
                  </div>
                </div>
              </section>
            );
          })}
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
              <span>把会议拖到上方的主题上，或在会议的 ⋯ 菜单里移入</span>
            </div>
          )}
        </div>
      )}

      {searching && (
        <button
          type="button"
          className="library-ask"
          onClick={() => onAskLibrary(selectedTopicId, appliedSearch)}
        >
          <ChatTeardropText size={16} weight="fill" aria-hidden="true" />
          <span>问 AI：{appliedSearch}</span>
          <small>{activeTopic?.name ?? "全部会议"}</small>
        </button>
      )}

      {menu && menuMeeting && (
        <LibraryMenu
          label={`会议「${menuMeeting.title}」`}
          anchor={menu.anchor}
          items={meetingMenuItems(menuMeeting)}
          returnFocus={menu.returnFocus}
          onClose={() => setMenu(null)}
        />
      )}

      <nav className="sidebar-actions" aria-label="辅助功能">
        <button onClick={onImport}>
          <FileArrowUp size={18} />
          导入录音
        </button>
        <button onClick={onTodos}><CheckSquare size={18} />待办</button>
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

/** 行内时间：日期已由左侧徽章给出，这里只在今天/昨天补一个相对语义。 */
function formatTime(date: Date) {
  const now = new Date();
  const startOfDay = (input: Date) => new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime();
  const dayDelta = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (dayDelta === 0) return `今天 ${time}`;
  if (dayDelta === 1) return `昨天 ${time}`;
  return time;
}
