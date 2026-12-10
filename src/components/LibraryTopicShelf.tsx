import { useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { ArrowLeft, FolderSimple, ListBullets, MagnifyingGlass, PencilSimple, Plus, SquaresFour, Trash } from "@phosphor-icons/react";
import type { Meeting, MeetingTopic, TopicColor } from "../types";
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
  onNotify: (message: string) => void;
}

export function LibraryTopicShelf({
  topics, meetings, selectedTopic, draggingMeetingId, onSelect, onCreate, onUpdate, onDelete, onAssign, onNotify
}: LibraryTopicShelfProps) {
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<"create" | "edit" | "move" | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const directoryButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const moveButton = useRef<HTMLButtonElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const directorySearch = useRef<HTMLInputElement>(null);
  const focusSelection = useRef(false);
  const folderCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const meeting of meetings) {
      if (meeting.topicId) counts.set(meeting.topicId, (counts.get(meeting.topicId) ?? 0) + 1);
    }
    return counts;
  }, [meetings]);
  const topicById = useMemo(() => new Map(topics.map((topic) => [topic.id, topic])), [topics]);
  const firstTopics = topics.slice(0, 3);
  const quickTopics = selectedTopic && !firstTopics.some((topic) => topic.id === selectedTopic.id)
    ? [...firstTopics.slice(0, 2), selectedTopic]
    : firstTopics;
  const filter = query.trim().toLocaleLowerCase();
  const directoryTopics = topics.filter((topic) => topic.name.toLocaleLowerCase().includes(filter));

  useLayoutEffect(() => {
    if (directoryOpen && !draggingMeetingId) directorySearch.current?.focus();
  }, [directoryOpen, draggingMeetingId]);

  useLayoutEffect(() => {
    if (!focusSelection.current || directoryOpen) return;
    focusSelection.current = false;
    selectedButton.current?.focus();
  }, [directoryOpen, panel, selectedTopic?.id]);

  function showDirectory(open: boolean) {
    setDirectoryOpen(open);
    setQuery("");
    setPanel(null);
    if (!open) directoryButton.current?.focus();
  }

  function selectTopic(id: string | null) {
    focusSelection.current = directoryOpen;
    setDirectoryOpen(false);
    setPanel(null);
    onSelect(id);
  }

  function showPanel(next: NonNullable<typeof panel>) {
    setDirectoryOpen(false);
    setPanel(panel === next ? null : next);
  }

  function closePanel() {
    const trigger = panel === "create" ? createButton : panel === "edit" ? editButton : moveButton;
    trigger.current?.focus();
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

  function renderFolder(topic: MeetingTopic | null): ReactNode {
    const id = topic?.id ?? null;
    const key = id ?? "all";
    const Icon = topic ? FolderSimple : SquaresFour;
    const selected = (selectedTopic?.id ?? null) === id;
    const target = draggingMeetingId && dropTarget === key;
    const dragMeeting = target ? meetings.find((meeting) => meeting.id === draggingMeetingId) : undefined;
    const name = topic?.name ?? "全部会议";
    return (
      <button
        key={key}
        ref={selected && !directoryOpen ? selectedButton : undefined}
        type="button"
        className={directoryOpen ? "topic-shelf__directory-row" : "topic-shelf__folder"}
        data-color={topic?.color}
        data-drop-target={Boolean(target)}
        aria-pressed={selected}
        title={name}
        disabled={busy}
        onClick={() => selectTopic(id)}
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
        <Icon size={16} weight="duotone" aria-hidden="true" />
        <span className="topic-shelf__folder-name">{name}</span>
        <span className="topic-shelf__count">
          {dragMeeting ? ((dragMeeting.topicId ?? null) === id ? "已归类" : id ? "移入" : "移出") : topic ? folderCount.get(topic.id) ?? 0 : meetings.length}
        </span>
      </button>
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
          focusSelection.current = true;
          setPanel(null);
        } finally {
          setBusy(false);
        }
      }}
    />
  );

  return (
    <section className="topic-shelf" aria-label="主题">
      <div className="topic-shelf__heading">
        <h2>主题</h2>
        {topics.length > 3 && (
          <button
            ref={directoryButton}
            type="button"
            className="topic-shelf__switch"
            aria-label={directoryOpen ? "返回书架" : `打开主题目录，${topics.length} 个主题`}
            disabled={busy}
            onClick={() => showDirectory(!directoryOpen)}
            onDragOver={(event) => {
              if (busy || directoryOpen || !isMeetingDrag(event)) return;
              event.preventDefault();
              showDirectory(true);
            }}
          >
            {directoryOpen ? <ArrowLeft size={13} /> : <ListBullets size={14} />}
            {directoryOpen ? "返回书架" : <>目录 <span>{topics.length}</span></>}
          </button>
        )}
        <button ref={createButton} type="button" className="topic-shelf__new" aria-expanded={panel === "create"} disabled={busy} onClick={() => showPanel("create")}>
          <Plus size={13} weight="bold" /> 新建主题
        </button>
      </div>
      {panel === "create" && editor}
      {directoryOpen ? (
        <nav className="topic-shelf__directory" aria-label="主题目录" onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            showDirectory(false);
          }
        }}>
          <div className="topic-shelf__search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              ref={directorySearch}
              type="search"
              aria-label="搜索主题"
              placeholder="搜索主题"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && directoryTopics.length === 1) {
                  selectTopic(directoryTopics[0].id);
                }
              }}
            />
          </div>
          <div className="topic-shelf__directory-rows">
            {!filter && renderFolder(null)}
            {directoryTopics.map(renderFolder)}
            {directoryTopics.length === 0 && <p className="topic-shelf__empty">没有匹配的主题</p>}
          </div>
        </nav>
      ) : (
        <nav className="topic-shelf__folders" aria-label="按主题筛选">
          {renderFolder(null)}
          {quickTopics.map(renderFolder)}
        </nav>
      )}
      {selectedTopic && (
        <div className="topic-shelf__actions">
          <h3 title={selectedTopic.name}>{selectedTopic.name}</h3>
          <button ref={editButton} type="button" title="重命名或换色" aria-label="编辑主题" aria-expanded={panel === "edit"} disabled={busy} onClick={() => showPanel("edit")}>
            <PencilSimple size={14} />
          </button>
          <button type="button" title="删除主题并保留会议" aria-label="删除主题" disabled={busy} onClick={() => void removeTopic(selectedTopic)}>
            <Trash size={14} />
          </button>
          <button ref={moveButton} type="button" aria-expanded={panel === "move"} disabled={busy} onClick={() => showPanel("move")}>
            <Plus size={13} /> 移入会议
          </button>
        </div>
      )}
      {editing && editor}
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
              if (moved > 0) onNotify(`已将 ${moved} 场会议移入「${selectedTopic.name}」`);
              return failed;
            } finally {
              setBusy(false);
            }
          }}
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
