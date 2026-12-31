/**
 * 会议库的主题轨道：「全部 + 各主题」排成最多两行的胶囊，选中态是同一块弹簧滑块，
 * 在胶囊之间滑动并随主题换色（对象连续性），而不是各自亮灭。
 *
 * - 两行放不下时，右侧的展开按钮把轨道就地长高成主题墙（高度弹簧形变），主题超过 8 个时墙顶出现筛选框；
 *   收起时若选中的主题落在两行之外，它会从原位置滑到「全部」旁边（FLIP），选中项始终可见。
 * - 会议拖到胶囊上即改主题：拖拽开始时整条轨道「醒来」，悬停的胶囊放大接住，放下后胶囊吞咽一下、计数滚动。
 * - 重命名 / 换色、移入会议、删除主题收在选中胶囊的 ⋯ 和右键菜单里；新建主题是轨道尾部的 +。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowSquareIn, CaretDown, ChatTeardropText, DotsThree, MagnifyingGlass, PencilSimple, Plus, SquaresFour, Trash } from "@phosphor-icons/react";
import type { Meeting, MeetingTopic, TopicColor } from "../types";
import { useListFlip } from "../hooks/useLibraryMotion";
import { prefersReducedMotion, springToken } from "../lib/motion";
import { LibraryMenu, menuAnchorFrom, type MenuAnchor, type MenuEntry } from "./LibraryMenu";
import "./library-topic-shelf.css";

export const MEETING_DRAG_MIME = "application/x-minuteflow-meeting";

const colors: ReadonlyArray<{ id: TopicColor; label: string }> = [
  { id: "coral", label: "珊瑚橙" },
  { id: "amber", label: "琥珀黄" },
  { id: "sage", label: "青苔绿" },
  { id: "sky", label: "晴空蓝" },
  { id: "violet", label: "丁香紫" },
  { id: "slate", label: "岩灰" }
];

const FILTER_THRESHOLD = 8;
/** 收起时最多露出的行数。 */
const COLLAPSED_ROWS = 2;

type TopicDraft = { name: string; color: TopicColor };

interface LibraryTopicShelfProps {
  topics: MeetingTopic[];
  meetings: Meeting[];
  selectedTopic: MeetingTopic | null;
  draggingMeetingId: string | null;
  onSelect: (id: string | null) => void;
  onCreate: (draft: TopicDraft) => Promise<void>;
  onUpdate: (id: string, draft: TopicDraft) => Promise<void>;
  onDelete: (id: string) => Promise<boolean>;
  onAssign: (meetingId: string, topicId: string | null) => Promise<void>;
  onAsk: (topicId: string) => void;
  onNotify: (message: string) => void;
}

export function LibraryTopicShelf({
  topics, meetings, selectedTopic, draggingMeetingId, onSelect, onCreate, onUpdate, onDelete, onAssign, onAsk, onNotify
}: LibraryTopicShelfProps) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [promoted, setPromoted] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<"create" | "edit" | "move" | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [absorbing, setAbsorbing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ topic: MeetingTopic; anchor: MenuAnchor; returnFocus: HTMLElement | null } | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const railHeightBefore = useRef<number | null>(null);
  const previousCounts = useRef(new Map<string, number>());
  const flip = useListFlip(railRef, "topics");

  const folderCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const meeting of meetings) {
      if (meeting.topicId) counts.set(meeting.topicId, (counts.get(meeting.topicId) ?? 0) + 1);
    }
    return counts;
  }, [meetings]);
  const topicById = useMemo(() => new Map(topics.map((topic) => [topic.id, topic])), [topics]);
  const filter = expanded ? query.trim().toLocaleLowerCase() : "";
  const promotedTopic = !expanded && promoted ? topics.find((topic) => topic.id === promoted) : undefined;
  const orderedTopics = promotedTopic ? [promotedTopic, ...topics.filter((topic) => topic !== promotedTopic)] : topics;
  const visibleTopics = filter ? topics.filter((topic) => topic.name.toLocaleLowerCase().includes(filter)) : orderedTopics;
  const selectedKey = selectedTopic?.id ?? "all";
  const showFilter = expanded && topics.length > FILTER_THRESHOLD;

  // 滑块：量出选中胶囊在轨道内的位置与尺寸；首次出现直接落位再淡入。
  useLayoutEffect(() => {
    const rail = railRef.current;
    const thumb = thumbRef.current;
    if (!rail || !thumb) return;
    const place = () => {
      const chip = rail.querySelector<HTMLElement>(`[data-chip="${CSS.escape(selectedKey)}"]`);
      const track = rail.querySelector<HTMLElement>(".topic-rail__track");
      const rowHeight = rail.querySelector<HTMLElement>(".rail-chip")?.offsetHeight ?? 28;
      const limit = rowHeight * COLLAPSED_ROWS + 4 * (COLLAPSED_ROWS - 1);
      if (track) setOverflowing(track.scrollHeight > limit + 1);
      // 选中的主题被挤到两行之外：把它提到「全部」旁边（FLIP 会让它从原位置滑过来）。
      if (!expanded && chip && selectedTopic && chip.offsetTop >= limit) setPromoted(selectedTopic.id);
      if (!chip) {
        thumb.dataset.state = "hidden";
        return;
      }
      const shown = thumb.dataset.state === "shown";
      if (!shown) thumb.dataset.state = "placing";
      thumb.style.transform = `translate3d(${chip.offsetLeft}px, ${chip.offsetTop}px, 0)`;
      thumb.style.width = `${chip.offsetWidth}px`;
      thumb.style.height = `${chip.offsetHeight}px`;
      thumb.dataset.color = chip.dataset.color;
      if (!shown) requestAnimationFrame(() => {
        if (thumb.dataset.state === "placing") thumb.dataset.state = "shown";
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(rail);
    rail.querySelectorAll("[data-chip]").forEach((chip) => observer.observe(chip));
    return () => observer.disconnect();
  });

  // 展开 / 收起：轨道高度弹簧形变，下方会议列表跟着平滑让位。
  useLayoutEffect(() => {
    const rail = railRef.current;
    const from = railHeightBefore.current;
    railHeightBefore.current = null;
    if (!rail || from === null || prefersReducedMotion()) return;
    const to = rail.offsetHeight;
    if (Math.abs(to - from) < 1) return;
    const spring = springToken("smooth");
    rail.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: spring.duration, easing: spring.easing });
  }, [expanded]);

  useLayoutEffect(() => {
    if (showFilter) filterInput.current?.focus();
  }, [showFilter]);

  useEffect(() => {
    for (const topic of topics) previousCounts.current.set(topic.id, folderCount.get(topic.id) ?? 0);
    previousCounts.current.set("all", meetings.length);
  });

  function toggleExpanded(next = !expanded) {
    if (next === expanded) return;
    railHeightBefore.current = railRef.current?.offsetHeight ?? null;
    flip.prime();
    setExpanded(next);
    setPromoted(null);
    setQuery("");
    setPanel(null);
  }

  function selectTopic(id: string | null) {
    setPanel(null);
    onSelect(id);
  }

  function showPanel(next: NonNullable<typeof panel>) {
    setPanel((current) => current === next ? null : next);
  }

  function closePanel() {
    if (panel === "create") createButton.current?.focus();
    else railRef.current?.querySelector<HTMLElement>(`[data-chip="${CSS.escape(selectedKey)}"] .rail-chip__main`)?.focus();
    setPanel(null);
  }

  function isMeetingDrag(event: DragEvent) {
    return Boolean(draggingMeetingId) || event.dataTransfer.types.includes(MEETING_DRAG_MIME);
  }

  async function assignDroppedMeeting(event: DragEvent, topicId: string | null) {
    if (!isMeetingDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    const id = event.dataTransfer.getData(MEETING_DRAG_MIME);
    const meeting = meetings.find((item) => item.id === id);
    if (!meeting || (meeting.topicId ?? null) === topicId) return;
    setBusy(true);
    try {
      await onAssign(id, topicId);
      const key = topicId ?? "all";
      setAbsorbing(key);
      window.setTimeout(() => setAbsorbing((current) => current === key ? null : current), 700);
      const topic = topicId ? topicById.get(topicId) : undefined;
      onNotify(topic ? `已移入「${topic.name}」` : "已移出主题");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "更改主题失败。");
    } finally {
      setBusy(false);
    }
  }

  async function removeTopic(topic: MeetingTopic) {
    setBusy(true);
    try {
      if (await onDelete(topic.id)) {
        setPanel(null);
        onNotify("主题已删除，会议已保留。");
      }
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "删除主题失败。");
    } finally {
      setBusy(false);
    }
  }

  function openTopicMenu(topic: MeetingTopic, anchor: MenuAnchor, returnFocus: HTMLElement | null) {
    if (busy) return;
    setMenu({ topic, anchor, returnFocus });
  }

  function topicMenuItems(topic: MeetingTopic): MenuEntry[] {
    const focusTopic = () => {
      if (selectedTopic?.id !== topic.id) onSelect(topic.id);
    };
    return [
      ...(folderCount.get(topic.id) ? [
        { kind: "item", id: "ask", label: "问这个主题", icon: <ChatTeardropText size={15} />, onSelect: () => { focusTopic(); onAsk(topic.id); } } as MenuEntry,
        { kind: "separator", id: "sep-ask" } as MenuEntry
      ] : []),
      { kind: "item", id: "edit", label: "重命名与颜色", icon: <PencilSimple size={15} />, onSelect: () => { focusTopic(); setPanel("edit"); } },
      { kind: "item", id: "move", label: "移入会议…", icon: <ArrowSquareIn size={15} />, onSelect: () => { focusTopic(); setPanel("move"); } },
      { kind: "separator", id: "sep" },
      { kind: "item", id: "delete", label: "删除主题", icon: <Trash size={15} />, tone: "danger", onSelect: () => void removeTopic(topic) }
    ];
  }

  function handleChipKeyDown(event: KeyboardEvent<HTMLButtonElement>, topic: MeetingTopic | null) {
    if (topic && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openTopicMenu(topic, { x: rect.left + 8, y: rect.bottom + 4 }, event.currentTarget);
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const chips = Array.from(railRef.current?.querySelectorAll<HTMLButtonElement>(".rail-chip__main") ?? []);
    const index = chips.indexOf(event.currentTarget);
    if (index < 0 || !chips.length) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0
      : event.key === "End" ? chips.length - 1
        : event.key === "ArrowRight" ? Math.min(chips.length - 1, index + 1) : Math.max(0, index - 1);
    if (!expanded && next > 0 && chips[next].offsetTop >= (chips[0].offsetHeight + 4) * COLLAPSED_ROWS) {
      toggleExpanded(true);
      requestAnimationFrame(() => chips[next]?.focus());
      return;
    }
    chips[next]?.focus();
  }

  function renderChip(topic: MeetingTopic | null, index: number) {
    const id = topic?.id ?? null;
    const key = id ?? "all";
    const selected = selectedKey === key;
    const target = Boolean(draggingMeetingId) && dropTarget === key;
    const dragMeeting = target ? meetings.find((meeting) => meeting.id === draggingMeetingId) : undefined;
    const name = topic?.name ?? "全部";
    const count = topic ? folderCount.get(topic.id) ?? 0 : meetings.length;
    const before = previousCounts.current.get(key);
    const roll = before === undefined || before === count ? undefined : count > before ? "up" : "down";
    const badge = dragMeeting ? ((dragMeeting.topicId ?? null) === id ? "已在此" : id ? "移入" : "移出") : count;
    return (
      <div
        key={key}
        className="rail-chip"
        data-chip={key}
        data-flip-key={key}
        data-color={topic?.color ?? "all"}
        data-selected={selected}
        data-drop-target={target}
        data-absorbing={absorbing === key}
        style={{ "--i": index } as CSSProperties}
      >
        <button
          type="button"
          className="rail-chip__main"
          aria-pressed={selected}
          aria-label={`${topic ? topic.name : "全部会议"}，${count} 场`}
          title={topic?.name}
          disabled={busy}
          onClick={() => selectTopic(id)}
          onKeyDown={(event) => handleChipKeyDown(event, topic)}
          onContextMenu={topic ? (event: MouseEvent<HTMLButtonElement>) => {
            event.preventDefault();
            openTopicMenu(topic, menuAnchorFrom(event, event.currentTarget), event.currentTarget);
          } : undefined}
          onDragOver={(event) => {
            if (busy || !isMeetingDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "move";
            setDropTarget(key);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropTarget((current) => current === key ? null : current);
            }
          }}
          onDrop={(event) => { if (!busy) void assignDroppedMeeting(event, id); }}
        >
          {topic ? <i className="rail-chip__dot" aria-hidden="true" /> : <SquaresFour size={13} weight="bold" aria-hidden="true" />}
          <span className="rail-chip__name">{name}</span>
          <span className="rail-chip__count" aria-hidden="true">
            <span key={String(badge)} data-roll={dragMeeting ? "swap" : roll}>{badge}</span>
          </span>
        </button>
        {topic && selected && (
          <button
            type="button"
            className="rail-chip__more"
            aria-label={`主题操作：${topic.name}`}
            aria-haspopup="menu"
            aria-expanded={menu?.topic.id === topic.id}
            disabled={busy}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              openTopicMenu(topic, { x: rect.left - 4, y: rect.bottom + 6 }, event.currentTarget);
            }}
          >
            <DotsThree size={15} weight="bold" />
          </button>
        )}
      </div>
    );
  }

  const editing = panel === "edit" ? selectedTopic : null;
  const editor = (panel === "create" || editing) && (
    <TopicEditor
      key={editing?.id ?? "new"}
      topic={editing}
      topics={topics}
      onCancel={closePanel}
      onSave={async (draft) => {
        setBusy(true);
        try {
          if (editing) await onUpdate(editing.id, draft);
          else await onCreate(draft);
          setPanel(null);
        } finally {
          setBusy(false);
        }
      }}
    />
  );

  return (
    <section className="topic-shelf topic-rail" data-expanded={expanded} aria-label="主题">
      <div className="topic-rail__bar">
        <div ref={railRef} className="topic-rail__scroller">
          {showFilter && (
            <div className="topic-rail__filter">
              <MagnifyingGlass size={13} aria-hidden="true" />
              <input
                ref={filterInput}
                type="search"
                aria-label="筛选主题"
                placeholder="筛选主题"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                    event.stopPropagation();
                    if (query) setQuery("");
                    else toggleExpanded(false);
                  }
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && visibleTopics.length === 1) {
                    selectTopic(visibleTopics[0].id);
                    toggleExpanded(false);
                  }
                }}
              />
            </div>
          )}
          <nav className="topic-rail__track" aria-label="按主题筛选">
            <span ref={thumbRef} className="topic-rail__thumb" data-state="hidden" aria-hidden="true" />
            {!filter && renderChip(null, 0)}
            {visibleTopics.map((topic, index) => renderChip(topic, index + 1))}
            {filter && visibleTopics.length === 0 && <p className="topic-shelf__empty">没有匹配的主题</p>}
          </nav>
        </div>
        <div className="topic-rail__tools">
        <button
          ref={createButton}
          type="button"
          className="topic-rail__tool topic-rail__new"
          aria-label="新建主题"
          title="新建主题"
          aria-expanded={panel === "create"}
          disabled={busy}
          onClick={() => showPanel("create")}
        >
          <Plus size={14} weight="bold" />
        </button>
        {(overflowing || expanded) && (
          <button
            type="button"
            className="topic-rail__tool topic-rail__expand"
            aria-label={expanded ? "收起主题" : `展开全部 ${topics.length} 个主题`}
            title={expanded ? "收起" : "全部主题"}
            aria-expanded={expanded}
            disabled={busy}
            onClick={() => toggleExpanded()}
            onDragOver={(event) => {
              if (busy || expanded || !isMeetingDrag(event)) return;
              event.preventDefault();
              toggleExpanded(true);
            }}
          >
            <CaretDown size={13} weight="bold" />
          </button>
        )}
        </div>
      </div>
      {editor}
      {panel === "move" && selectedTopic && (
        <TopicMeetingPicker
          key={selectedTopic.id}
          meetings={meetings.filter((meeting) => meeting.topicId !== selectedTopic.id)}
          topicById={topicById}
          onCancel={closePanel}
          onMove={async (ids) => {
            setBusy(true);
            try {
              const failed = new Set<string>();
              for (const id of ids) {
                try {
                  await onAssign(id, selectedTopic.id);
                } catch {
                  failed.add(id);
                }
              }
              const moved = ids.size - failed.size;
              if (moved > 0) {
                setAbsorbing(selectedTopic.id);
                window.setTimeout(() => setAbsorbing(null), 700);
                onNotify(`已将 ${moved} 场会议移入「${selectedTopic.name}」`);
              }
              return failed;
            } finally {
              setBusy(false);
            }
          }}
        />
      )}
      {menu && (
        <LibraryMenu
          label={`主题「${menu.topic.name}」`}
          anchor={menu.anchor}
          items={topicMenuItems(menu.topic)}
          returnFocus={menu.returnFocus}
          onClose={() => setMenu(null)}
        />
      )}
    </section>
  );
}

function TopicEditor({ topic, topics, onSave, onCancel }: {
  topic: MeetingTopic | null;
  topics: MeetingTopic[];
  onSave: (draft: TopicDraft) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(topic?.name ?? "");
  const [color, setColor] = useState(topic?.color ?? colors[topics.length % colors.length].id);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const duplicate = trimmed !== topic?.name && topics.some((item) => item.id !== topic?.id && item.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase());

  useLayoutEffect(() => {
    nameInput.current?.focus();
    if (topic) nameInput.current?.select();
  }, [topic]);

  return (
    <form className="topic-shelf__form" aria-label={topic ? "编辑主题" : "新建主题"} onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !saving) {
        event.stopPropagation();
        onCancel();
      }
    }} onSubmit={async (event) => {
      event.preventDefault();
      if (saving || duplicate || !trimmed) return;
      setSaving(true);
      setError("");
      try {
        await onSave({ name: trimmed, color });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "保存主题失败。");
      } finally {
        setSaving(false);
      }
    }}>
      <input
        ref={nameInput}
        aria-label="主题名称"
        aria-invalid={duplicate || undefined}
        placeholder="输入主题名称"
        maxLength={32}
        value={name}
        disabled={saving}
        onChange={(event) => setName(event.target.value)}
      />
      {(duplicate || error) && <span className="topic-shelf__error" role="status">{duplicate ? "已存在同名主题" : error}</span>}
      <div className="topic-shelf__form-actions">
        <div className="topic-shelf__colors" role="group" aria-label="主题颜色">
          {colors.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`topic-dot--${option.id}`}
              aria-label={option.label}
              aria-pressed={option.id === color}
              disabled={saving}
              onClick={() => setColor(option.id)}
            />
          ))}
        </div>
        <button type="button" disabled={saving} onClick={onCancel}>取消</button>
        <button type="submit" className="topic-shelf__confirm" disabled={!trimmed || duplicate || saving}>{topic ? "保存" : "创建"}</button>
      </div>
    </form>
  );
}

function TopicMeetingPicker({ meetings, topicById, onCancel, onMove }: {
  meetings: Meeting[];
  topicById: Map<string, MeetingTopic>;
  onCancel: () => void;
  onMove: (ids: ReadonlySet<string>) => Promise<Set<string>>;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [moving, setMoving] = useState(false);
  const [failedCount, setFailedCount] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const term = query.trim().toLocaleLowerCase();
  const results = meetings.filter((meeting) => meeting.title.toLocaleLowerCase().includes(term));

  useLayoutEffect(() => { search.current?.focus(); }, []);

  return (
    <form className="topic-shelf__form" aria-label="选择要移入的会议" onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !moving) {
        event.stopPropagation();
        onCancel();
      }
    }} onSubmit={async (event) => {
      event.preventDefault();
      if (!picked.size || moving) return;
      setMoving(true);
      try {
        const failed = await onMove(picked);
        if (failed.size) {
          setPicked(failed);
          setFailedCount(failed.size);
        } else {
          onCancel();
        }
      } finally {
        setMoving(false);
      }
    }}>
      <input ref={search} type="search" aria-label="搜索要移入的会议" placeholder="搜索要移入的会议" value={query} disabled={moving} onChange={(event) => setQuery(event.target.value)} />
      <div className="topic-shelf__picker">
        {results.map((meeting) => (
          <label key={meeting.id} title={meeting.title}>
            <input type="checkbox" checked={picked.has(meeting.id)} disabled={moving} onChange={(event) => {
              setPicked((current) => {
                const next = new Set(current);
                if (event.target.checked) next.add(meeting.id);
                else next.delete(meeting.id);
                return next;
              });
            }} />
            <span>{meeting.title}<small>{meeting.topicId ? topicById.get(meeting.topicId)?.name : "未归类"}</small></span>
          </label>
        ))}
        {!results.length && <p className="topic-shelf__empty">{term ? "没有匹配的会议" : "没有可移入的会议"}</p>}
      </div>
      {failedCount > 0 && <span className="topic-shelf__error" role="status">{failedCount} 场会议移入失败，可重试。</span>}
      <div className="topic-shelf__form-actions">
        <button type="button" onClick={onCancel} disabled={moving}>取消</button>
        <button type="submit" className="topic-shelf__confirm" disabled={!picked.size || moving}>
          {moving ? "正在移入…" : picked.size ? `移入 ${picked.size} 场` : "移入"}
        </button>
      </div>
    </form>
  );
}
