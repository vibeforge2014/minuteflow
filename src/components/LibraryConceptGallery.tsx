import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, FileText, FolderSimple, ListBullets, MagnifyingGlass, PencilSimple, Plus, SquaresFour, Star, X } from "@phosphor-icons/react";
import { BrandMark } from "./BrandMark";
import { formatDuration } from "../lib/format";
import { splitHighlight } from "../lib/library";
import "./library-concepts.css";

const topicColors = [
  { value: "coral", label: "珊瑚橙" },
  { value: "amber", label: "琥珀黄" },
  { value: "sage", label: "青苔绿" }
] as const;

type TopicColor = typeof topicColors[number]["value"];
type TopicDraft = { name: string; color: TopicColor };
type Topic = TopicDraft & { id: string };

const initialTopics: Topic[] = [
  { id: "product", name: "产品迭代", color: "coral" },
  { id: "delivery", name: "项目交付", color: "amber" },
  { id: "team", name: "团队协作", color: "sage" }
];

const initialMeetings = [
  { id: "mobile", title: "移动端体验复盘", topic: "product", date: "12月8日", time: "16:00", duration: 3492, overview: "首屏加载已有改进。下一轮补齐登录异常反馈，并用 5% 灰度验证核心流程。" },
  { id: "delivery", title: "客户交付排期会", topic: "delivery", date: "12月8日", time: "10:00", duration: 2210, overview: "确认分两批交付。首批上线前由项目组确认验收清单和回滚条件。" },
  { id: "review", title: "登录流程设计评审", topic: "product", date: "12月7日", time: "15:30", duration: 2538, overview: "采用 A 方案的错误恢复路径，下一步进入可用性测试。" },
  { id: "weekly", title: "产品团队周会", topic: "team", date: "12月7日", time: "10:00", duration: 1477, overview: "本周优先推进登录改版，补充失败原因埋点，并邀请客服参与下周评审。" },
  { id: "acceptance", title: "阶段验收与问题跟进", topic: "delivery", date: "12月4日", time: "14:30", duration: 3180, overview: "完成主体功能验收，三项遗留问题纳入下一批修复，并明确复验时间。" },
  { id: "sync", title: "市场发布节奏对齐", topic: "team", date: "12月3日", time: "11:00", duration: 2165, overview: "发布资料随灰度分批准备，支持与市场团队共享同一套常见问题口径。" },
  { id: "planning", title: "Q1 产品规划讨论", topic: "product", date: "12月2日", time: "09:30", duration: 4702, overview: "优先保障现有客户的转写和检索体验，新增集成放到第二阶段评估。" }
] satisfies { id: string; title: string; topic: string; date: string; time: string; duration: number; overview: string }[];

type SampleMeeting = typeof initialMeetings[number];

const archivedTopics = [
  { name: "客户访谈", title: "重度用户访谈复盘", overview: "归纳了三类高频痛点，下一轮访谈验证用户如何回找会议原文。" },
  { name: "桌面录音体验", title: "录音恢复体验评审", overview: "确定按故障来源展示恢复操作，保留原录音的回放入口。" },
  { name: "版本发布", title: "桌面版发布准备会", overview: "确认发布前检查包体与升级路径，上线后跟踪更新失败率。" },
  { name: "现场支持", title: "现场支持月度交流", overview: "整理常见录音设备故障，更新客服排查手册。" },
  { name: "渠道运营", title: "渠道运营周报讨论", overview: "关注首次激活成功率，下一周核对来源渠道数据。" },
  { name: "模型接入", title: "转写方案验证记录", overview: "用同一批录音对比识别结果，优先验证专有名词和中英混读。" },
  { name: "移动端迭代", title: "移动端下一版排期", overview: "先完成后台录音稳定性，待通过回归后安排灰度。" },
  { name: "参与者与声纹管理", title: "发言人识别流程评审", overview: "确认未知发言人由用户手动命名，更新声纹前展示匹配依据。" },
  { name: "财务例会", title: "预算执行进度核对", overview: "补齐尚未入账的采购凭证，下周重新核对执行数。" },
  { name: "内部培训", title: "新人培训材料评审", overview: "缩短功能演示，保留完整的录音、转写与纪要练习。" },
  { name: "国际化", title: "中英混合转写试用", overview: "单独检查会议中的缩写、人名和团队名称。" },
  { name: "信息安全与本地数据治理", title: "本地文件保留策略讨论", overview: "确认用户可以从会议详情直接查看已归档的音频文件。" },
  { name: "无障碍体验", title: "键盘浏览回归评审", overview: "复核搜索、文件夹切换和移入会议的键盘焦点顺序。" },
  { name: "基础设施", title: "模型下载链路复盘", overview: "统一下载失败重试表现，增加断点续传用例。" },
  { name: "年度规划", title: "下一年度规划讨论", overview: "汇总各团队的工作量估计，按用户影响和交付风险排序。" }
];

const shelfTopics: Topic[] = [
  ...initialTopics,
  ...archivedTopics.map(({ name }, index) => ({
    id: `archive-${index}`,
    name,
    color: topicColors[index % topicColors.length].value
  }))
];

const shelfMeetings: SampleMeeting[] = [
  ...initialMeetings,
  ...archivedTopics.map(({ title, overview }, index) => ({
    id: `archived-meeting-${index}`,
    topic: `archive-${index}`,
    title,
    overview,
    date: `11月${28 - index}日`,
    time: "14:00",
    duration: 1130 + index * 137
  }))
];

const concepts = [
  { id: "focus", title: "聚焦卡片", description: "当前会议展开，点开前先扫一眼纪要。" },
  { id: "shelf", title: "主题书架", description: "按项目找会议，主题和数量一眼可见。" },
  { id: "wall", title: "双列卡片墙", description: "两列并排浏览，靠标题和色标快速辨认。" }
] as const;

type Concept = typeof concepts[number];

export function LibraryConceptGallery() {
  return (
    <main className="concepts-page">
      <header className="concepts-page__header">
        <h1>会议库方案</h1>
        <a href="./desktop.html?preview=desktop&library=timeline&platform=darwin">
          日期索引方案 <ArrowUpRight size={14} />
        </a>
      </header>
      <div className="concepts-grid">
        {concepts.map((concept) => <ConceptPreview key={concept.id} concept={concept} />)}
      </div>
    </main>
  );
}

function ConceptPreview({ concept }: { concept: Concept }) {
  const isShelf = concept.id === "shelf";
  const [meetings, setMeetings] = useState(isShelf ? shelfMeetings : initialMeetings);
  const [topics, setTopics] = useState(isShelf ? shelfTopics : initialTopics);
  const [selectedId, setSelectedId] = useState(initialMeetings[0].id);
  const [query, setQuery] = useState("");
  const [topicId, setTopicId] = useState<string | null>(null);
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(() => new Set(["review", "planning"]));
  const search = query.trim();
  const topicsById = new Map(topics.map((topic) => [topic.id, topic]));
  const activeTopic = topicId ? topicsById.get(topicId) : undefined;
  const visible = meetings.filter((meeting) =>
    (!topicId || topicId === meeting.topic) &&
    (!favoriteOnly || favorites.has(meeting.id)) &&
    [meeting.title, meeting.overview, topicsById.get(meeting.topic)?.name ?? ""].some((value) =>
      value.toLowerCase().includes(search.toLowerCase())
    )
  );
  const current = visible.find((meeting) => meeting.id === selectedId) ?? visible[0];
  const isFocus = concept.id === "focus";
  const isWall = concept.id === "wall";
  const rows = isFocus ? visible.filter((meeting) => meeting.id !== current?.id) : visible;

  function saveTopic(draft: TopicDraft, id?: string) {
    if (id) {
      setTopics((items) => items.map((item) => item.id === id ? { id, ...draft } : item));
      return;
    }
    const newTopic = { id: crypto.randomUUID(), ...draft };
    setTopics((items) => [...items, newTopic]);
    setTopicId(newTopic.id);
    setQuery("");
    setFavoriteOnly(false);
  }

  function moveMeetings(ids: ReadonlySet<string>, targetId: string) {
    setMeetings((items) => items.map((item) => ids.has(item.id) ? { ...item, topic: targetId } : item));
    setSelectedId(ids.values().next().value ?? selectedId);
    setQuery("");
    setFavoriteOnly(false);
  }

  function toggleFavorite(id: string) {
    setFavorites((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function meetingCard(meeting: SampleMeeting, featured = false) {
    const active = current?.id === meeting.id;
    const favorite = favorites.has(meeting.id);
    const showExcerpt = featured || (isShelf && active);
    return (
      <div
        key={meeting.id}
        className={`concept-meeting${featured ? " concept-meeting--featured" : ""}`}
        data-active={active}
        data-color={topicsById.get(meeting.topic)?.color}
      >
        <button type="button" className="concept-meeting__select" aria-pressed={active} onClick={() => setSelectedId(meeting.id)} title={meeting.title}>
          {featured && (
            <span className="concept-featured__top">
              <span><FileText size={14} weight="duotone" /> 当前会议</span>
              <span className="concept-featured__paper" aria-hidden="true"><FileText size={40} weight="thin" /></span>
            </span>
          )}
          {!featured && isWall && (
            <span className="concept-meeting__tile-icon" aria-hidden="true">
              <FileText size={18} weight="duotone" />
            </span>
          )}
          {!featured && isShelf && <FileText className="concept-meeting__row-icon" size={16} weight="duotone" aria-hidden="true" />}
          <span className="concept-meeting__details">
            <strong className="concept-meeting__title">
              {splitHighlight(meeting.title, search).map((part, index) =>
                part.match ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>
              )}
            </strong>
            <span className="concept-meeting__meta">
              {meeting.date}{isWall ? "" : ` ${meeting.time}`}
              <span>{formatDuration(meeting.duration)}</span>
            </span>
            {showExcerpt && <span className="concept-meeting__excerpt">{meeting.overview}</span>}
          </span>
        </button>
        <button
          type="button"
          className="concept-meeting__star"
          aria-label={`收藏 ${meeting.title}`}
          aria-pressed={favorite}
          title={favorite ? "取消收藏" : "收藏"}
          onClick={() => toggleFavorite(meeting.id)}
        >
          <Star size={14} weight={favorite ? "fill" : "regular"} />
        </button>
      </div>
    );
  }

  return (
    <section className="concept" aria-labelledby={`concept-${concept.id}`}>
      <header className="concept__label">
        <h2 id={`concept-${concept.id}`}>{concept.title}</h2>
        <p>{concept.description}</p>
      </header>
      <div className={`concept-frame concept-frame--${concept.id}`}>
        <div className="concept-frame__brand"><BrandMark size={21} /> <span>MinuteFlow</span></div>
        <div className="concept-search">
          <MagnifyingGlass size={15} aria-hidden="true" />
          <input type="search" aria-label={`${concept.title}搜索会议`} placeholder="搜索会议" value={query} onChange={(event) => setQuery(event.target.value)} />
          {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}><X size={13} /></button>}
        </div>
        <div className="concept-frame__content">
          {isShelf && (
            <ConceptTopicShelf
              topics={topics}
              meetings={meetings}
              activeTopic={activeTopic}
              onSelect={setTopicId}
              onSave={saveTopic}
              onMove={moveMeetings}
            />
          )}
          {isFocus && current && meetingCard(current, true)}
          {rows.length > 0 && (
            <>
              {isFocus && <h3 className="concept-list-label">{favoriteOnly ? "其他收藏" : search ? "其他搜索结果" : "最近会议"}</h3>}
              <div className="concept-meetings">{rows.map((meeting) => meetingCard(meeting))}</div>
            </>
          )}
          {visible.length === 0 && (
            <p className="concept-empty">
              {search ? "没有匹配的会议" : favoriteOnly ? "暂无收藏会议" : "这个主题还没有会议"}
            </p>
          )}
        </div>
        {isWall && current && (
          <div className="concept-wall-peek" key={current.id}>
            <FileText size={15} weight="duotone" aria-hidden="true" />
            <div><strong>{current.title}</strong><p>{current.overview}</p></div>
          </div>
        )}
        <footer className="concept-frame__footer">
          <button type="button" aria-pressed={favoriteOnly} onClick={() => setFavoriteOnly((value) => !value)}>
            <Star size={15} weight={favoriteOnly ? "fill" : "regular"} /> 收藏
          </button>
          <span>{visible.length} 场会议</span>
        </footer>
      </div>
    </section>
  );
}

interface ConceptTopicShelfProps {
  topics: Topic[];
  meetings: SampleMeeting[];
  activeTopic?: Topic;
  onSelect: (id: string | null) => void;
  onSave: (draft: TopicDraft, id?: string) => void;
  onMove: (ids: ReadonlySet<string>, targetId: string) => void;
}

function ConceptTopicShelf({ topics, meetings, activeTopic, onSelect, onSave, onMove }: ConceptTopicShelfProps) {
  const [panel, setPanel] = useState<"create" | "edit" | "move" | null>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directoryQuery, setDirectoryQuery] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const moveButton = useRef<HTMLButtonElement>(null);
  const directoryButton = useRef<HTMLButtonElement>(null);
  const directorySearch = useRef<HTMLInputElement>(null);
  const allMeetingsButton = useRef<HTMLButtonElement>(null);
  const chosenFolder = useRef<HTMLButtonElement>(null);
  const focusFolder = useRef(false);
  const firstTopics = topics.slice(0, 3);
  const quickTopics = activeTopic && !firstTopics.some((item) => item.id === activeTopic.id)
    ? [...firstTopics.slice(0, 2), activeTopic]
    : firstTopics;
  const directoryMatches = topics.filter(({ name }) => name.toLowerCase().includes(directoryQuery.trim().toLowerCase()));
  const topicCounts = new Map<string, number>();
  for (const meeting of meetings) {
    topicCounts.set(meeting.topic, (topicCounts.get(meeting.topic) ?? 0) + 1);
  }

  const editing = panel === "edit" ? activeTopic : undefined;
  const editor = (panel === "create" || editing) && (
    <ConceptTopicEditor
      key={editing?.id ?? "new"}
      topic={editing}
      topics={topics}
      onCancel={closePanel}
      onSave={(draft) => {
        focusFolder.current = true;
        onSave(draft, editing?.id);
        setDirectoryOpen(false);
        setPanel(null);
      }}
    />
  );

  useLayoutEffect(() => {
    if (!focusFolder.current) return;
    focusFolder.current = false;
    (chosenFolder.current ?? allMeetingsButton.current)?.focus();
  }, [activeTopic?.id, directoryOpen, topics]);

  useLayoutEffect(() => {
    if (directoryOpen) directorySearch.current?.focus();
  }, [directoryOpen]);

  function closePanel() {
    if (panel === "create") addButton.current?.focus();
    if (panel === "edit") renameButton.current?.focus();
    if (panel === "move") moveButton.current?.focus();
    setPanel(null);
  }

  function selectFolder(id: string | null, fromDirectory = false) {
    focusFolder.current = fromDirectory;
    setDirectoryOpen(false);
    onSelect(id);
    setPanel(null);
  }

  function toggleDirectory() {
    if (directoryOpen) directoryButton.current?.focus();
    setDirectoryOpen(!directoryOpen);
    setDirectoryQuery("");
    setPanel(null);
  }

  function folderButton(topic: Topic) {
    const selected = activeTopic?.id === topic.id;
    return (
      <button
        key={topic.id}
        type="button"
        className={directoryOpen ? "concept-directory__row" : "concept-folder"}
        data-color={topic.color}
        aria-pressed={selected}
        ref={selected && !directoryOpen ? chosenFolder : undefined}
        title={topic.name}
        onClick={() => selectFolder(topic.id, directoryOpen)}
      >
        <FolderSimple size={16} weight="duotone" />
        <strong>{topic.name}</strong>
        <span>{topicCounts.get(topic.id) ?? 0}</span>
      </button>
    );
  }

  return (
    <section className="concept-shelf" aria-label="主题">
      <div className="concept-shelf__heading">
        <h3>主题</h3>
        {topics.length > quickTopics.length && (
          <button
            ref={directoryButton}
            type="button"
            className="concept-shelf__directory-switch"
            aria-label={directoryOpen ? "返回书架" : `打开主题目录，${topics.length} 个主题`}
            onClick={toggleDirectory}
          >
            {directoryOpen ? <ArrowLeft size={13} /> : <ListBullets size={14} />}
            {directoryOpen ? "返回书架" : <>目录 <span>{topics.length}</span></>}
          </button>
        )}
        <button
          type="button"
          className="concept-shelf__new"
          ref={addButton}
          aria-expanded={panel === "create"}
          onClick={() => {
            setDirectoryOpen(false);
            setPanel((value) => value === "create" ? null : "create");
          }}
        >
          <Plus size={14} weight="bold" /> 新建主题
        </button>
      </div>
      {panel === "create" && editor}
      {directoryOpen ? (
        <nav
          className="concept-directory"
          aria-label="主题目录"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) toggleDirectory();
          }}
        >
          <div className="concept-directory__search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              ref={directorySearch}
              type="search"
              aria-label="搜索主题"
              placeholder="搜索主题"
              value={directoryQuery}
              onChange={(event) => setDirectoryQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && directoryMatches.length === 1) {
                  selectFolder(directoryMatches[0].id, true);
                }
              }}
            />
          </div>
          <div className="concept-directory__rows">
            {!directoryQuery.trim() && (
              <button type="button" className="concept-directory__row" aria-pressed={!activeTopic} onClick={() => selectFolder(null, true)}>
                <SquaresFour size={16} weight="duotone" />
                <strong>全部会议</strong><span>{meetings.length}</span>
              </button>
            )}
            {directoryMatches.map(folderButton)}
            {!directoryMatches.length && <p className="concept-empty">没有匹配的主题</p>}
          </div>
        </nav>
      ) : (
        <nav className="concept-folders" aria-label="按主题筛选">
          <button ref={allMeetingsButton} type="button" className="concept-folder" aria-pressed={!activeTopic} onClick={() => selectFolder(null)}>
            <SquaresFour size={16} weight="duotone" />
            <strong>全部会议</strong><span>{meetings.length}</span>
          </button>
          {quickTopics.map(folderButton)}
        </nav>
      )}
      {activeTopic && (
        <div className="concept-shelf__toolbar">
          <h4 title={activeTopic.name}>{activeTopic.name}</h4>
          <button
            ref={renameButton}
            type="button"
            aria-label="编辑主题"
            aria-expanded={Boolean(editing)}
            title="重命名或更改颜色"
            onClick={() => {
              setDirectoryOpen(false);
              setPanel((value) => value === "edit" ? null : "edit");
            }}
          >
            <PencilSimple size={14} />
          </button>
          <button
            ref={moveButton}
            type="button"
            aria-expanded={panel === "move"}
            onClick={() => {
              setDirectoryOpen(false);
              setPanel((value) => value === "move" ? null : "move");
            }}
          >
            <Plus size={13} /> 移入会议
          </button>
        </div>
      )}
      {editing && editor}
      {panel === "move" && activeTopic && (
        <ConceptMeetingPicker
          topics={topics}
          meetings={meetings.filter((meeting) => meeting.topic !== activeTopic.id)}
          onCancel={closePanel}
          onSave={(ids) => {
            onMove(ids, activeTopic.id);
            closePanel();
          }}
        />
      )}
    </section>
  );
}

function ConceptTopicEditor({ topic, topics, onSave, onCancel }: {
  topic?: Topic;
  topics: Topic[];
  onSave: (draft: TopicDraft) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(topic?.name ?? "");
  const [color, setColor] = useState(topic?.color ?? topicColors[topics.length % topicColors.length].value);
  const nameRef = useRef<HTMLInputElement>(null);
  const trimmedName = name.trim();
  const duplicate = topics.some((item) => item.id !== topic?.id && item.name.toLowerCase() === trimmedName.toLowerCase());

  useLayoutEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  return (
    <form
      className="concept-shelf__panel"
      aria-label={topic ? "编辑主题" : "新建主题"}
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmedName && !duplicate) onSave({ name: trimmedName, color });
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel();
      }}
    >
      <input
        ref={nameRef}
        type="text"
        placeholder="输入主题名称"
        aria-label="主题名称"
        aria-invalid={duplicate || undefined}
        maxLength={32}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      {duplicate && <span className="concept-shelf__error" role="status">已存在同名主题</span>}
      <div className="concept-shelf__form-bar">
        <div className="concept-shelf__colors" role="group" aria-label="主题颜色">
          {topicColors.map((option) => (
            <button
              key={option.value}
              type="button"
              data-color={option.value}
              aria-label={option.label}
              aria-pressed={color === option.value}
              onClick={() => setColor(option.value)}
            />
          ))}
        </div>
        <button type="button" className="concept-shelf__cancel" onClick={onCancel}>取消</button>
        <button className="concept-shelf__confirm" type="submit" disabled={!trimmedName || duplicate}>{topic ? "保存" : "创建"}</button>
      </div>
    </form>
  );
}

function ConceptMeetingPicker({ meetings, topics, onSave, onCancel }: {
  meetings: SampleMeeting[];
  topics: Topic[];
  onSave: (ids: ReadonlySet<string>) => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    list.current?.querySelector("input")?.focus();
  }, []);

  return (
    <form
      className="concept-shelf__panel"
      aria-label="选择要移入的会议"
      onSubmit={(event) => {
        event.preventDefault();
        if (picked.size > 0) onSave(picked);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel();
      }}
    >
      <div className="concept-shelf__picker" ref={list}>
        {meetings.map((meeting) => (
          <label key={meeting.id}>
            <input
              type="checkbox"
              checked={picked.has(meeting.id)}
              onChange={(event) => {
                const next = new Set(picked);
                if (event.target.checked) next.add(meeting.id);
                else next.delete(meeting.id);
                setPicked(next);
              }}
            />
            <span>{meeting.title}<small>{topics.find((topic) => topic.id === meeting.topic)?.name}</small></span>
          </label>
        ))}
        {!meetings.length && <span className="concept-empty">没有可移入的会议</span>}
      </div>
      <div className="concept-shelf__form-bar">
        <button type="button" className="concept-shelf__cancel" onClick={onCancel}>取消</button>
        <button className="concept-shelf__confirm" type="submit" disabled={picked.size === 0}>
          {picked.size ? `移入 ${picked.size} 场` : "移入"}
        </button>
      </div>
    </form>
  );
}
