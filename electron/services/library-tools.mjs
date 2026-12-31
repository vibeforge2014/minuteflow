/**
 * 本机只读的会议库查询：查会议、读一场会议、列行动项。
 * 跨会议问答（library-chat.mjs）和外部助手（mcp-server.mjs）用的是同一套，范围都在这里限制。
 *
 * 数据来源经 store 注入：应用里是 SQLite，测试与评测用内存实现。只给文字，没有音频和图片。
 */
import { buildChatLines, buildChatSources, citedSources, questionTerms, scoreTexts, selectChatTranscript, summaryToChatText } from "../../shared/meeting-chat.mjs";
import { buildPageLines, mergeEvidenceLines } from "../../shared/meeting-pages.mjs";
import { buildMeetingSearchIndexRow, normalizeSearchText, parseSearchTerms } from "../../shared/meeting-search.mjs";

/** 一次检索最多返回几场会议。 */
const SEARCH_LIMIT = 8;
const ACTION_ITEM_LIMIT = 60;
/** 行动项超过这么多场会议时，后面的只引用到会议，不再逐场读转写定位段落。 */
const ACTION_EVIDENCE_MEETINGS = 12;
const STATUS_LABELS = { todo: "待办", in_progress: "进行中", done: "已完成" };

/* ---------------- 数据来源 ---------------- */

/** 内存版会议库（测试与评测用）。会议对象与数据库读出的一致，画面放在 meeting.pages。 */
export function createMemoryLibrary(meetings, topics = []) {
  const live = meetings.filter((meeting) => !meeting.deletedAt)
    .sort((left, right) => String(right.scheduledAt).localeCompare(String(left.scheduledAt)));
  const rows = new Map(live.map((meeting) => [meeting.id, buildMeetingSearchIndexRow(meeting)]));
  return {
    topics: () => topics,
    catalog: () => live,
    load: (id) => live.find((meeting) => meeting.id === id) ?? null,
    pages: (id) => live.find((meeting) => meeting.id === id)?.pages ?? [],
    match: (term) => [...rows].flatMap(([id, row]) => (row.searchText.includes(term) ? [{
      id,
      title: row.title.includes(term),
      summary: row.summary.includes(term) || row.meta.includes(term),
      notes: row.notes.includes(term),
      transcript: row.transcript.includes(term)
    }] : []))
  };
}

/* ---------------- 日期 ---------------- */

const pad = (value) => String(value).padStart(2, "0");
const WEEKDAYS = "日一二三四五六";

/** 本地时区的 YYYY-MM-DD。 */
function localDay(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dayWithWeekday(value) {
  const day = localDay(value);
  return day && `${day}（周${WEEKDAYS[new Date(value).getDay()]}）`;
}

/* ---------------- 检索 ---------------- */

/** 标题命中最能说明主题，逐字稿里顺口提到的权重最低。 */
const fieldWeight = (hit) => (hit.title ? 3 : hit.summary ? 2 : hit.notes ? 1.5 : 1);

/**
 * 在给定会议里按相关度排序。
 * 用户输入的整词全部命中的排最前；其余按两字片段部分命中，适应人名听错、说法不同的情况。
 */
function rankMeetings(store, meetings, query, contextQuery = "") {
  const allowed = new Map(meetings.map((meeting) => [meeting.id, meeting]));
  const matches = new Map();
  const match = (term) => {
    if (!matches.has(term)) matches.set(term, store.match(term).filter((hit) => allowed.has(hit.id)));
    return matches.get(term);
  };
  const scores = new Map();
  const add = (term, factor) => {
    const hits = match(term);
    if (!hits.length) return;
    const weight = Math.log(1 + allowed.size / hits.length) * factor;
    for (const hit of hits) scores.set(hit.id, (scores.get(hit.id) ?? 0) + weight * fieldWeight(hit));
  };
  const words = parseSearchTerms(query).slice(0, 8);
  const own = new Set([...words, ...questionTerms(query)].slice(0, 24));
  own.forEach((term) => add(term, 1));
  for (const term of questionTerms(contextQuery).slice(0, 16)) if (!own.has(term)) add(term, 0.4);
  if (words.length) {
    for (const id of scores.keys()) {
      if (words.every((word) => match(word).some((hit) => hit.id === id))) scores.set(id, scores.get(id) + 1_000);
    }
  }
  const ranked = [...scores].sort((left, right) => right[1] - left[1]
    || String(allowed.get(right[0]).scheduledAt).localeCompare(String(allowed.get(left[0]).scheduledAt)));
  // 只沾到一个常见片段的会议不算相关。
  const best = ranked.find(([, score]) => score < 1_000)?.[1] ?? 0;
  return ranked.filter(([, score]) => score >= best * 0.2).map(([id]) => allowed.get(id));
}

/* ---------------- 工具 ---------------- */

const optionalText = (description) => ({ type: "string", description });

/** 只有范围是整个会议库时才提供 topic 参数。 */
export function toolDefinitions(wholeLibrary) {
  const topic = wholeLibrary ? { topic: optionalText("只看这个主题，写主题名称") } : {};
  return [
    {
      name: "search_meetings",
      description: "按关键词、日期或参会人查找会议，返回会议编号、标题、日期和命中的原话。不写 query 时按时间倒序列出会议。",
      parameters: {
        type: "object",
        properties: {
          query: optionalText("关键词，用空格分开，例如「迁移 负责人」；不要写整句话"),
          ...topic,
          participant: optionalText("参会人或发言人的姓名"),
          date_from: optionalText("起始日期 YYYY-MM-DD"),
          date_to: optionalText("截止日期 YYYY-MM-DD")
        }
      }
    },
    {
      name: "read_meeting",
      description: "读一场会议。part 为 minutes 时返回纪要；为 transcript 时返回带编号的原话，可用 query 找相关段落，或用 from_minute、to_minute 指定时段。",
      parameters: {
        type: "object",
        properties: {
          meeting: optionalText("会议编号，例如 M2"),
          part: { type: "string", enum: ["minutes", "transcript"] },
          query: optionalText("只在 transcript 中有效：要找的内容"),
          from_minute: { type: "number", description: "只在 transcript 中有效：从第几分钟开始" },
          to_minute: { type: "number", description: "只在 transcript 中有效：到第几分钟为止" }
        },
        required: ["meeting", "part"]
      }
    },
    {
      name: "list_action_items",
      description: "汇总多场会议纪要里的行动项，按会议时间倒序。",
      parameters: {
        type: "object",
        properties: {
          owner: optionalText("负责人姓名"),
          status: { type: "string", enum: ["open", "done", "all"], description: "open 是未完成，默认 open" },
          ...topic
        }
      }
    }
  ];
}

/** 提示模型改正参数的错误：原样作为工具结果返回，不中断对话。 */
class ToolInputError extends Error {}

/**
 * 一次提问的查询现场：记录会议编号、发给模型的编号和已用字数。
 * @param {Map<string, object>} read 内容已发给模型的会议；换一种方式重答时沿用，如实列出全部
 * @param {(event: { activity?: string, meetings?: object[] }) => void} onEvent 界面据此显示正在做什么
 * @param {Map<string, string>} [labels] 会议编号；外部助手一次连接里反复查询，编号要沿用
 */
export function createWorkspace(store, scope, budgetChars, read, onEvent, labels = new Map()) {
  const wholeLibrary = scope.kind === "all";
  const topics = store.topics();
  const catalog = store.catalog().filter((meeting) => wholeLibrary || meeting.topicId === scope.topicId);
  const topicNames = new Map(topics.map((topic) => [topic.id, topic.name]));
  const loaded = new Map();
  const shown = new Set();
  let remaining = budgetChars;
  let partial = false;

  const labelOf = (meeting) => {
    if (!labels.has(meeting.id)) labels.set(meeting.id, `M${labels.size + 1}`);
    return labels.get(meeting.id);
  };
  const open = (id) => {
    if (!loaded.has(id)) {
      const meeting = store.load(id);
      const prefix = `${labelOf(meeting ?? { id })}-`;
      loaded.set(id, meeting && {
        meeting,
        lines: mergeEvidenceLines(buildChatLines(meeting.transcript, prefix), buildPageLines(store.pages?.(id), { prefix, maxChars: Math.floor(budgetChars * 0.2) }))
      });
    }
    return loaded.get(id);
  };
  const markRead = (meeting, activity) => {
    const isNew = !read.has(meeting.id);
    if (isNew) read.set(meeting.id, { id: meeting.id, title: meeting.title, scheduledAt: meeting.scheduledAt });
    if (isNew || activity) onEvent({ ...(activity ? { activity } : {}), ...(isNew ? { meetings: [...read.values()] } : {}) });
  };
  const inTopic = (name) => {
    if (!name) return catalog;
    const wanted = normalizeSearchText(name).trim();
    const topic = topics.find((item) => normalizeSearchText(item.name) === wanted)
      ?? topics.find((item) => normalizeSearchText(item.name).includes(wanted));
    if (!topic) throw new ToolInputError(`没有名为「${name}」的主题。现有主题：${topics.map((item) => item.name).join("、") || "无"}`);
    return catalog.filter((meeting) => meeting.topicId === topic.id);
  };
  const byPerson = (meetings, name) => {
    if (!name) return meetings;
    const wanted = normalizeSearchText(name).trim();
    // 快速会议的参会人常常只有「我」，发言人改名后姓名只出现在逐字稿里。
    const mentioned = new Set(store.match(wanted).filter((hit) => hit.summary || hit.transcript).map((hit) => hit.id));
    return meetings.filter((meeting) => mentioned.has(meeting.id)
      || meeting.participants?.some((person) => normalizeSearchText(person).includes(wanted)));
  };
  const header = (meeting) => [
    `${labelOf(meeting)}｜${meeting.title}`,
    dayWithWeekday(meeting.scheduledAt),
    wholeLibrary && meeting.topicId ? `主题：${topicNames.get(meeting.topicId) ?? ""}` : "",
    meeting.participants?.length ? `参会：${meeting.participants.slice(0, 8).join("、")}` : ""
  ].filter(Boolean).join("｜");

  /** 命中词最多的几句原话，让模型直接看到依据。 */
  const excerpts = (meeting, query, count = 3) => {
    const entry = open(meeting.id);
    if (!entry?.lines.length) return [];
    const scores = scoreTexts(entry.lines.map((line) => `${line.speaker} ${line.raw}`), questionTerms(query));
    return scores
      .map((score, index) => ({ score, index }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, count)
      .sort((left, right) => left.index - right.index)
      .map(({ index }) => `  ${entry.lines[index].text.slice(0, 240)}`);
  };

  const handlers = {
    search_meetings({ query = "", topic = "", participant = "", date_from: from = "", date_to: to = "" }) {
      onEvent({ activity: query ? `正在查找「${String(query).slice(0, 24)}」` : "正在浏览会议列表" });
      for (const day of [from, to]) {
        if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ToolInputError("日期要写成 YYYY-MM-DD。");
      }
      const filtered = byPerson(inTopic(topic), participant).filter((meeting) => {
        const day = localDay(meeting.scheduledAt);
        return (!from || day >= from) && (!to || day <= to);
      });
      if (!query) {
        const listed = filtered.slice(0, 30);
        return listed.length
          ? `共 ${filtered.length} 场会议${filtered.length > listed.length ? `，列出最近 ${listed.length} 场` : ""}：\n${listed.map(header).join("\n")}`
          : "没有符合条件的会议。";
      }
      const ranked = rankMeetings(store, filtered, query);
      if (!ranked.length) return `没有找到包含「${query}」的会议。可以换个说法、减少关键词，或不写 query 先看会议列表。`;
      const found = ranked.slice(0, SEARCH_LIMIT);
      return [
        `找到 ${ranked.length} 场会议${ranked.length > found.length ? `，列出最相关的 ${found.length} 场` : ""}：`,
        ...found.map((meeting) => {
          const quotes = excerpts(meeting, query);
          const overview = quotes.length ? "" : String(meeting.summary?.overview ?? "").slice(0, 160);
          if (quotes.length || overview) markRead(meeting);
          return [header(meeting), ...(overview ? [`  概览：${overview} [${labelOf(meeting)}]`] : quotes)].join("\n");
        })
      ].join("\n");
    },

    read_meeting({ meeting: label = "", part = "minutes", query = "", from_minute: from, to_minute: to }, maxChars) {
      const id = [...labels].find(([, value]) => value === String(label).trim().toUpperCase())?.[0];
      const entry = id && open(id);
      if (!entry) throw new ToolInputError(`没有编号为「${label}」的会议。请先用 search_meetings 查找。`);
      const { meeting, lines } = entry;
      markRead(meeting, `正在读《${meeting.title}》`);
      const limit = Math.min(remaining, maxChars ?? Math.max(3_000, Math.floor(budgetChars * 0.35)));
      if (part !== "transcript") {
        const minutes = summaryToChatText(meeting.summary, lines, limit);
        if (minutes) return `${header(meeting)}\n${minutes}`;
        if (!lines.length) return `${header(meeting)}\n这场会议没有纪要，也没有转写。`;
      }
      const start = Number.isFinite(from) ? from * 60_000 : 0;
      const end = Number.isFinite(to) ? to * 60_000 : Infinity;
      const range = lines.filter((line) => line.startMs >= start && line.startMs <= end);
      if (!range.length) return `${header(meeting)}\n${lines.length ? "这个时段没有转写。" : "这场会议没有转写。"}`;
      const selection = selectChatTranscript(range, { question: String(query), maxChars: limit });
      if (selection.partial) partial = true;
      const note = part === "transcript" ? "" : "（还没有纪要，以下是转写）\n";
      return `${header(meeting)}\n${note}${selection.partial ? `（${selection.included} / ${selection.total} 段）\n` : ""}${selection.text}`;
    },

    list_action_items({ owner = "", status = "open", topic = "" }) {
      onEvent({ activity: owner ? `正在汇总 ${String(owner).slice(0, 12)} 的行动项` : "正在汇总行动项" });
      const wanted = normalizeSearchText(owner).trim();
      const rows = inTopic(topic).flatMap((meeting) => (meeting.summary?.actionItems ?? []).flatMap((item) => {
        const state = item.done || item.status === "done" ? "done" : item.status === "in_progress" ? "in_progress" : "todo";
        if (!item.title?.trim() || (status !== "all" && (state === "done") !== (status === "done"))) return [];
        return wanted && !normalizeSearchText(item.owner).includes(wanted) ? [] : [{ meeting, item, state }];
      }));
      if (!rows.length) return "没有符合条件的行动项。";
      const listed = rows.slice(0, ACTION_ITEM_LIMIT);
      if (rows.length > listed.length) partial = true;
      const sources = [...new Set(listed.map((row) => row.meeting))];
      const located = new Set(sources.slice(0, ACTION_EVIDENCE_MEETINGS));
      return [
        `共 ${rows.length} 条${rows.length > listed.length ? `，列出最近 ${listed.length} 条` : ""}：`,
        ...sources.map((meeting) => {
          markRead(meeting);
          const lines = located.has(meeting) ? open(meeting.id)?.lines ?? [] : [];
          const items = listed.filter((row) => row.meeting === meeting).map(({ item, state }) => {
            const evidence = lines.find((line) => line.segmentId === item.evidenceSegmentIds?.[0])?.label ?? labelOf(meeting);
            return `  - ${item.title.trim()}（负责人：${item.owner?.trim() || "待确认"}；期限：${item.dueDate?.trim() || "待确认"}；${STATUS_LABELS[state]}） [${evidence}]`;
          });
          return [header(meeting), ...items].join("\n");
        })
      ].join("\n");
    }
  };

  /** 限制总量，并记下哪些编号确实发给了模型。 */
  const deliver = (text) => {
    let output = text;
    if (output.length > remaining) {
      partial = true;
      output = `${output.slice(0, Math.max(0, remaining)).replace(/\n[^\n]*$/, "")}\n（已达到这次提问可读取的上限，其余内容省略）`;
    }
    remaining -= output.length;
    for (const [, label] of output.matchAll(/(?:\[|^)(M\d+(?:-[SP]\d+)?)(?=[\]\s｜])/gm)) shown.add(label);
    return output;
  };

  return {
    catalog,
    wholeLibrary,
    topics,
    definitions: toolDefinitions(wholeLibrary),
    rank: (query, contextQuery) => rankMeetings(store, catalog, query, contextQuery),
    labelOf,
    remaining: () => remaining,
    /** 执行一次工具调用；参数错误作为结果返回，让模型自己改正。 */
    run({ id, name, args }, maxChars) {
      if (remaining < 400) {
        partial = true;
        return { id, name, content: "已达到这次提问可读取的上限，请直接根据已有内容回答。", isError: true };
      }
      try {
        if (!Object.hasOwn(handlers, name)) throw new ToolInputError(`没有名为 ${name} 的工具。`);
        if (!args) throw new ToolInputError("参数不是有效的 JSON，请重新填写。");
        return { id, name, content: deliver(handlers[name](args, maxChars)) };
      } catch (error) {
        if (!(error instanceof ToolInputError)) throw error;
        return { id, name, content: error.message, isError: true };
      }
    },
    meetingsRead: () => [...read.values()],
    isPartial: () => partial,
    /** 回答里真正有据可查的引用。 */
    sourcesIn(text) {
      const index = {};
      for (const [meetingId, label] of labels) {
        const info = catalog.find((meeting) => meeting.id === meetingId);
        const meta = { meetingId, meetingTitle: info.title, meetingDate: info.scheduledAt };
        if (shown.has(label)) index[label] = { label, ...meta };
        const entry = loaded.get(meetingId);
        if (!entry) continue;
        for (const [key, source] of Object.entries(buildChatSources(entry.lines, meta))) if (shown.has(key)) index[key] = source;
      }
      return Object.fromEntries(citedSources(text, index).map((source) => [source.label, source]));
    }
  };
}
