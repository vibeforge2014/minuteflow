/**
 * 会议库侧栏（工作区左栏）：品牌、新建入口、搜索框、收藏置顶 + 按时间分组的会议列表，
 * 以及底部辅助功能（导入录音/会议模板/最近删除/设置）。
 * 列表数据来自 Zustand store 的 meetings，搜索词也存于 store 以便 ⌘K 全局聚焦；
 * 搜索时标题会高亮命中片段，行内星标可直接收藏/取消收藏（收藏项固定在顶部「收藏」组）。
 */
import { useMemo, useRef } from "react";
import {
  CaretDown,
  FileArrowUp,
  GearSix,
  MagnifyingGlass,
  Microphone,
  Star,
  Trash,
  X
} from "@phosphor-icons/react";
import type { Meeting } from "../types";
import { useMeetingStore } from "../store/meetingStore";
import { formatDuration } from "../lib/format";
import { shortcutLabel } from "../lib/platform";
import { groupLibraryMeetings, splitHighlight } from "../lib/library";
import { findMeetingSearchSnippet } from "../../shared/meeting-search.mjs";
import { BrandMark } from "./BrandMark";
import { useEnteringItemIds } from "../hooks/useContentMotion";

interface SidebarProps {
  meetings: Meeting[];
  selectedId: string | null;
  onSelect(id: string): void;
  /** 一键开会：免填写，直接创建会议并开始录音。 */
  onQuickStart(): void;
  /** 打开完整新建表单（模板/模式/参与者）。 */
  onNew(): void;
  onImport(): void;
  /** 进行中的导入任务数（导入按钮角标）。 */
  importCount?: number;
  /** 处理失败的导入任务数：用红色角标提示“有任务需要处理”，而不是静默消失。 */
  importIssueCount?: number;
  /** 行内星标：收藏/取消收藏某个会议。 */
  onToggleFavorite(id: string): void;
  /** 行内删除：软删除移入最近删除（可恢复）。 */
  onDeleteMeeting(id: string): void;
  onTrash(): void;
  onSettings(): void;
  /** 后台更新已下载就绪，等待重启安装时在设置入口展示微标。 */
  updateReady?: boolean;
}

export function Sidebar({ meetings, selectedId, onSelect, onQuickStart, onNew, onImport, importCount = 0, importIssueCount = 0, onToggleFavorite, onDeleteMeeting, onTrash, onSettings, updateReady = false }: SidebarProps) {
  const search = useMeetingStore((state) => state.search);
  const appliedSearch = useMeetingStore((state) => state.appliedSearch);
  const searchResultIds = useMeetingStore((state) => state.searchResultIds);
  const setSearch = useMeetingStore((state) => state.setSearch);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const hasSearchInput = search.length > 0;
  const searching = searchResultIds !== null && appliedSearch.length > 0;
  // 收藏置顶 + 时间分组（搜索时退回纯时间分组），meetings/搜索状态变化时才重算。
  const groups = useMemo(() => groupLibraryMeetings(meetings, searching), [meetings, searching]);
  const visibleMeetingIds = useMemo(() => groups.flatMap((group) => group.meetings.map((meeting) => meeting.id)), [groups]);
  const enteringMeetingIds = useEnteringItemIds(`library:${appliedSearch}`, visibleMeetingIds);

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

  return (
    <aside className="sidebar" id="meeting-library" aria-label="会议库">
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

      <div className="meeting-groups" onKeyDown={handleMeetingListKeyDown}>
        {groups.map((group) => (
          <section key={group.key} className={`meeting-group ${group.key === "favorites" ? "meeting-group--favorites" : ""}`}>
            <h2>
              {group.key === "favorites" && <Star size={11} weight="fill" />}
              {group.label}
            </h2>
            {group.meetings.map((meeting) => {
              const snippet = searching ? findMeetingSearchSnippet(meeting, appliedSearch) : null;
              return (
              <div key={meeting.id} className={`meeting-row-wrap ${enteringMeetingIds.has(meeting.id) ? "content-motion-enter" : ""}`}>
                <button
                  className={`meeting-row ${selectedId === meeting.id ? "is-selected" : ""}`}
                  aria-current={selectedId === meeting.id ? "page" : undefined}
                  title={meeting.title}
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
      </div>

      <nav className="sidebar-actions" aria-label="辅助功能">
        <button onClick={onImport}>
          <FileArrowUp size={18} />
          导入录音
          {importCount > 0 && <span className="sidebar-task-count" title={`${importCount} 项正在后台处理`}>{importCount}</span>}
          {importIssueCount > 0 && (
            <span className="sidebar-task-count is-issue" title={`${importIssueCount} 项导入失败，点击查看并重试`}>
              {importIssueCount}
            </span>
          )}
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
