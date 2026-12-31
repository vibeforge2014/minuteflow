/**
 * 会议全文搜索的共享纯逻辑（Electron 主进程 SQLite 索引、浏览器兜底与侧栏命中摘要共用）。
 *
 * 设计要点：
 * 1. 只索引用户可见文本（标题、参会人/标签/目标、笔记、纪要文本、说话人与逐字稿），
 *    绝不把 JSON 键名、内部 ID、布尔值或枚举状态写入索引，避免搜英文字母出现大面积误命中。
 * 2. 统一做 NFKC + 小写归一化，按空白切分多关键词（AND 语义），每个词做精确子串匹配，
 *    彻底解决 SQLite FTS5 unicode61 不切分中文导致「词在句中搜不到」的问题。
 */
import { pageFullText } from "./meeting-pages.mjs";

/**
 * 把文本归一化为便于跨中英文、全半角与大小写匹配的检索串。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSearchText(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase();
}

/**
 * 把用户输入的搜索词切分为去重后的归一化词项数组。
 * @param {string} query
 * @returns {string[]}
 */
export function parseSearchTerms(query) {
  const raw = normalizeSearchText(query).trim();
  if (!raw) return [];
  const seen = new Set();
  const terms = [];
  for (const part of raw.split(/\s+/)) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    terms.push(part);
  }
  return terms;
}

function pushText(bucket, value) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed) bucket.push(trimmed);
}

function pushTextList(bucket, values) {
  if (!Array.isArray(values)) return;
  for (const value of values) pushText(bucket, value);
}

/**
 * 从结构化 MeetingSummary 中只提取用户可读文本，彻底排除 JSON 键名与内部元数据。
 * @param {Record<string, any> | null | undefined} summary
 * @returns {string}
 */
export function extractSummarySearchText(summary) {
  if (!summary || typeof summary !== "object") return "";
  const lines = [];
  pushText(lines, summary.overview);
  pushText(lines, summary.detectedMeetingType);
  pushTextList(lines, summary.topics);
  pushTextList(lines, summary.keyPointHeadlines);
  pushTextList(lines, summary.keyPoints);
  pushTextList(lines, summary.decisions);
  pushTextList(lines, summary.openQuestions);
  pushTextList(lines, summary.risks);
  pushTextList(lines, summary.nextSteps);

  if (Array.isArray(summary.carriedOver)) pushTextList(lines, summary.carriedOver.map((item) => item?.text));

  if (Array.isArray(summary.actionItems)) {
    for (const item of summary.actionItems) {
      if (!item || typeof item !== "object") continue;
      const parts = [item.title, item.owner, item.dueDate]
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => value.trim());
      if (parts.length) lines.push(parts.join(" "));
    }
  }

  if (Array.isArray(summary.discussionSections)) {
    for (const section of summary.discussionSections) {
      if (!section || typeof section !== "object") continue;
      pushText(lines, section.title);
      if (Array.isArray(section.points)) {
        for (const point of section.points) {
          if (!point || typeof point !== "object") continue;
          const parts = [point.heading, point.text]
            .filter((value) => typeof value === "string" && value.trim())
            .map((value) => value.trim());
          if (parts.length) lines.push(parts.join(" "));
        }
      }
      if (section.table && typeof section.table === "object") {
        pushTextList(lines, section.table.columns);
        if (Array.isArray(section.table.rows)) {
          for (const row of section.table.rows) {
            if (!Array.isArray(row)) continue;
            const cells = row
              .filter((cell) => typeof cell === "string" && cell.trim())
              .map((cell) => cell.trim());
            if (cells.length) lines.push(cells.join(" "));
          }
        }
      }
    }
  }

  const visual = summary.visualSummary;
  if (visual && typeof visual === "object") {
    pushText(lines, visual.title);
    pushText(lines, visual.subtitle);
    if (Array.isArray(visual.sections)) {
      for (const section of visual.sections) {
        if (!section || typeof section !== "object") continue;
        pushText(lines, section.title);
        pushText(lines, section.callout);
        if (section.table && typeof section.table === "object") {
          pushTextList(lines, section.table.columns);
          if (Array.isArray(section.table.rows)) {
            for (const row of section.table.rows) {
              if (!Array.isArray(row)) continue;
              const cells = row
                .filter((cell) => typeof cell === "string" && cell.trim())
                .map((cell) => cell.trim());
              if (cells.length) lines.push(cells.join(" "));
            }
          }
        }
        if (Array.isArray(section.cards)) {
          for (const card of section.cards) {
            if (!card || typeof card !== "object") continue;
            pushText(lines, card.title);
            pushText(lines, card.status);
            pushTextList(lines, card.bullets);
            pushText(lines, card.takeaway);
          }
        }
      }
    }
  }

  return lines.join("\n");
}

/**
 * 提取单场会议各检索字段的原始可读文本。
 * @param {Record<string, any>} meeting
 */
export function extractMeetingSearchFields(meeting) {
  const title = typeof meeting?.title === "string" ? meeting.title.trim() : "";

  const metaLines = [];
  pushTextList(metaLines, meeting?.participants);
  pushTextList(metaLines, meeting?.tags);
  pushTextList(metaLines, meeting?.goals);

  const notes = typeof meeting?.notesMarkdown === "string" && meeting.notesMarkdown.trim()
    ? meeting.notesMarkdown.trim()
    : Array.isArray(meeting?.notes)
      ? meeting.notes.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()).join("\n")
      : "";

  const summary = extractSummarySearchText(meeting?.summary);

  const transcriptLines = [];
  if (Array.isArray(meeting?.transcript)) {
    for (const segment of meeting.transcript) {
      if (!segment || typeof segment !== "object" || segment.status === "failed") continue;
      const parts = [segment.speakerName, segment.text]
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => value.trim());
      if (parts.length) transcriptLines.push(parts.join(" "));
    }
  }

  // 画面上的字与逐字稿同级：都是会上的原始内容。
  const pageLines = [];
  if (Array.isArray(meeting?.pages)) pushTextList(pageLines, meeting.pages.map(pageFullText));

  return {
    title,
    meta: metaLines.join("\n"),
    notes,
    summary,
    transcript: transcriptLines.join("\n"),
    pages: pageLines.join("\n")
  };
}

/**
 * 构造存入 SQLite `meeting_search_docs` 的归一化检索行。
 * @param {Record<string, any>} meeting
 */
export function buildMeetingSearchIndexRow(meeting) {
  const raw = extractMeetingSearchFields(meeting);
  const title = normalizeSearchText(raw.title);
  const meta = normalizeSearchText(raw.meta);
  const notes = normalizeSearchText(raw.notes);
  const summary = normalizeSearchText(raw.summary);
  const transcript = normalizeSearchText([raw.transcript, raw.pages].filter(Boolean).join("\n"));
  const searchText = [title, meta, notes, summary, transcript].filter(Boolean).join("\n");
  return { title, meta, notes, summary, transcript, searchText };
}

/**
 * 计算会议对搜索词的相关度分值；0 表示不命中。
 * 优先级：标题全命中 > 标题部分命中 > 纪要/元信息命中 > 笔记命中 > 仅逐字稿命中。
 * @param {Record<string, any>} meeting
 * @param {string} query
 * @returns {number}
 */
export function scoreMeetingQuery(meeting, query) {
  const terms = parseSearchTerms(query);
  if (!terms.length) return 1;
  const row = buildMeetingSearchIndexRow(meeting);
  if (!terms.every((term) => row.searchText.includes(term))) return 0;
  if (terms.every((term) => row.title.includes(term))) return 40;
  if (terms.some((term) => row.title.includes(term))) return 30;
  if (terms.some((term) => row.summary.includes(term) || row.meta.includes(term))) return 20;
  if (terms.some((term) => row.notes.includes(term))) return 15;
  return 10;
}

/**
 * 判断会议是否匹配搜索词（所有词项均在可读内容中出现）。
 * @param {Record<string, any>} meeting
 * @param {string} query
 * @returns {boolean}
 */
export function matchesMeetingQuery(meeting, query) {
  return scoreMeetingQuery(meeting, query) > 0;
}

/**
 * 按搜索词过滤并按相关度 + 时间倒序排列会议列表（浏览器端兜底与测试共用）。
 * @template {{ scheduledAt?: string }} T
 * @param {T[]} meetings
 * @param {string} query
 * @returns {T[]}
 */
export function filterAndRankMeetings(meetings, query) {
  const terms = parseSearchTerms(query);
  if (!terms.length) return meetings;
  return meetings
    .map((meeting) => ({ meeting, score: scoreMeetingQuery(meeting, query) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(right.meeting.scheduledAt ?? "").localeCompare(String(left.meeting.scheduledAt ?? ""));
    })
    .map((entry) => entry.meeting);
}

function cleanSnippetLine(line) {
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*•·]\s+|\d+[.、)]\s+|>\s+)/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function buildCenteredExcerpt(line, matchIndex, matchLength, maxLength) {
  // 侧栏单行宽度有限（约 15–18 个全角字），若命中位置过靠后，仍需截去前文把命中词拉入可见区。
  const maxBefore = Math.max(4, Math.min(8, Math.floor((maxLength - matchLength) / 3)));
  if (line.length <= maxLength && matchIndex <= maxBefore + 4) return line;
  let start = Math.max(0, matchIndex - maxBefore);
  let end = Math.min(line.length, start + maxLength);
  if (end - start < maxLength && start > 0) {
    start = Math.max(0, Math.min(start, end - maxLength));
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return `${prefix}${line.slice(start, end).trim()}${suffix}`;
}

/**
 * 当命中来自标题之外的内容（纪要/笔记/参会人/逐字稿）时，提取一行简短命中摘要供侧栏展示。
 * 若标题本身已覆盖全部搜索词则返回 null，保持标题命中行极简。
 * @param {Record<string, any>} meeting
 * @param {string} query
 * @param {number} [maxLength]
 * @returns {string | null}
 */
export function findMeetingSearchSnippet(meeting, query, maxLength = 32) {
  const terms = parseSearchTerms(query);
  if (!terms.length) return null;
  const fields = extractMeetingSearchFields(meeting);
  const normalizedTitle = normalizeSearchText(fields.title);
  const missingInTitle = terms.filter((term) => !normalizedTitle.includes(term));
  if (!missingInTitle.length) return null;

  const targetTerms = missingInTitle;
  const sources = [fields.summary, fields.notes, fields.meta, fields.transcript, fields.pages];

  for (const source of sources) {
    if (!source) continue;
    const lines = source.split(/\r?\n/);
    let bestLine = "";
    let bestHits = 0;
    let bestIndex = -1;
    let bestLength = 0;

    for (const rawLine of lines) {
      const line = cleanSnippetLine(rawLine);
      if (!line) continue;
      const normalized = normalizeSearchText(line);
      let hits = 0;
      let firstIndex = -1;
      let firstLength = 0;
      for (const term of targetTerms) {
        const index = normalized.indexOf(term);
        if (index !== -1) {
          hits += 1;
          if (firstIndex === -1 || index < firstIndex) {
            firstIndex = index;
            firstLength = term.length;
          }
        }
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestLine = line;
        bestIndex = firstIndex;
        bestLength = firstLength;
        if (hits === targetTerms.length) break;
      }
    }

    if (bestLine && bestIndex !== -1) {
      return buildCenteredExcerpt(bestLine, bestIndex, bestLength, maxLength);
    }
  }
  return null;
}

/**
 * 画面里命中的那一行；一行都不沾搜索词时返回空串。
 * @param {object} page
 * @param {string[]} terms parseSearchTerms 的结果
 */
export function pageSearchSnippet(page, terms, maxLength = 32) {
  for (const line of pageFullText(page).split("\n")) {
    const normalized = normalizeSearchText(line);
    const term = terms.find((item) => normalized.includes(item));
    if (term) return buildCenteredExcerpt(cleanSnippetLine(line), Math.max(0, normalizeSearchText(cleanSnippetLine(line)).indexOf(term)), term.length, maxLength);
  }
  return "";
}
