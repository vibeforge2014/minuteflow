/**
 * 会议内容的文字格式化（渲染层导出预览与主进程导出共用同一实现）。
 *
 * 之所以放在 shared/：导出前的预览必须和最终写盘的文件说同一句话——
 * 如果预览自己再拼一遍 Markdown，参数一多就一定会和导出结果漂移。
 *
 * 主要导出：formatTime、markdown、subtitle、exportNameSuffix、structuredExport。
 */
import { orderedMinutes, showMinutesStructure } from "./minutes-order.mjs";
import { agendaLines } from "./agenda.mjs";
import { carriedOverLines } from "./carried-over.mjs";
import { citedPageIds, pageEvidenceFor, pageIdFromEvidence } from "./meeting-pages.mjs";
import {
  METRIC_KIND_LABELS,
  decisionEvidenceFor,
  questionEvidenceFor,
  deriveMetricViews,
  deriveMindMap,
  deriveSpeakerShare,
  deriveTopicTimeline,
  formatClock,
  formatMetricNumber,
  normalizeSummaryMetrics
} from "./minutes-structure.mjs";

/** 毫秒 → HH:mm:ss（会议时长与转录时间戳共用）。 */
export const formatTime = (ms) => {
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

/** 推导失败只丢这一块，导出其余内容照常进行。 */
function attempt(build, fallback) {
  try {
    return build();
  } catch {
    return fallback;
  }
}

/**
 * 纪要结构化元素的导出降级（Markdown 与 Word 共用）：
 * - 议题脑图 → 两级缩进大纲；
 * - 议题时间线 → 「时段 | 议题」表格，发言占比 → 一行百分比；
 * - 关键数据图表 → 「对象 | 指标 | 数值 | 类型 | 原文时间」表格，完成度图 → 文字百分比；
 * - 关键结论、决策、行动项和未决问题 → 附原文或画面时间。
 * @param {object} meeting
 */
export function structuredExport(meeting) {
  const summary = meeting?.summary ?? {};
  const transcript = Array.isArray(meeting?.transcript) ? meeting.transcript : [];
  const segments = new Map(transcript
    .filter((segment) => segment?.id && segment.status !== "provisional" && Number.isFinite(segment.startMs))
    .map((segment) => [segment.id, segment]));
  const pages = new Map((Array.isArray(meeting?.pages) ? meeting.pages : []).map((page) => [page.id, page]));
  const timeOf = (segmentId) => {
    const page = pages.get(pageIdFromEvidence(segmentId) ?? "");
    if (page) return `画面 ${formatClock(page.startMs)}`;
    const segment = segmentId ? segments.get(segmentId) : undefined;
    return segment ? formatClock(segment.startMs) : "";
  };

  const map = attempt(() => deriveMindMap(summary, meeting?.title), null);
  const outline = map
    ? map.branches.flatMap((branch) => [
        { text: typeof branch.count === "number" ? `${branch.label}（${branch.count}）` : branch.label, level: 0 },
        ...branch.children.filter((leaf) => !leaf.more).map((leaf) => ({ text: leaf.label, level: 1 }))
      ])
    : [];
  const timeline = attempt(() => deriveTopicTimeline(summary, transcript), null);
  const timelineRows = (timeline?.topics ?? [])
    .slice()
    .sort((a, b) => a.startMs - b.startMs)
    .map((topic) => [`${formatClock(topic.startMs)}–${formatClock(topic.endMs)}`, topic.label]);
  const share = attempt(() => deriveSpeakerShare(transcript), null);
  const speakerShare = share ? share.speakers.map((speaker) => `${speaker.name} ${Math.round(speaker.share * 100)}%`).join(" · ") : "";

  const metrics = attempt(() => normalizeSummaryMetrics(summary.metrics), []);
  const metricRows = metrics.map((metric) => [
    metric.entity || "—",
    metric.metric || "—",
    metric.unverified ? `${metric.raw}（待核实）` : metric.raw,
    METRIC_KIND_LABELS[metric.kind] ?? "",
    timeOf(metric.evidenceSegmentId) || "—"
  ]);
  const views = attempt(() => deriveMetricViews(metrics), null);
  const progressNotes = (views?.progress ?? []).flatMap((group) => group.rows.map((row) => {
    const name = group.metric && group.metric !== row.label ? `${row.label} ${group.metric}` : row.label;
    return row.lowerIsBetter
      ? `${name}达成度 ${Math.round(row.ratio * 100)}%（实际 ${row.current.raw}，目标 ≤ ${row.target.raw}，越低越好）`
      : `${name}完成度 ${Math.round(row.ratio * 100)}%（${row.current.raw} / ${row.target.raw}）`;
  }));

  const withSource = (text, time) => time ? `${text}（${time}）` : text;
  const citedItems = (items, lookup) => (Array.isArray(items) ? items : []).map((item) =>
    withSource(item, timeOf(lookup(summary, item)) || timeOf(pageEvidenceFor(summary, item))));
  const decisions = citedItems(summary.decisions, decisionEvidenceFor);
  const openQuestions = citedItems(summary.openQuestions, questionEvidenceFor);
  const keyPoints = (Array.isArray(summary.keyPoints) ? summary.keyPoints : []).map((item, index) => {
    const title = summary.keyPointHeadlines?.[index];
    const ms = summary.keyPointTimes?.[index];
    const time = timeOf(pageEvidenceFor(summary, item)) || (Number.isFinite(ms) ? formatClock(ms) : "");
    return withSource(title ? `${title}：${item}` : item, time);
  });
  const actionItems = (Array.isArray(summary.actionItems) ? summary.actionItems : []).map((item) => {
    const refs = Array.isArray(item?.evidenceSegmentIds) ? item.evidenceSegmentIds : [];
    const times = [...new Set(refs.map(timeOf).filter(Boolean))];
    return withSource(`${item?.title ?? ""}｜负责人：${item?.owner || "待确认"}｜截止：${item?.dueDate || "待确认"}`, times.join("、"));
  });

  const chapters = (Array.isArray(summary.discussionSections) ? summary.discussionSections : []).flatMap((section) => {
    if (!section || typeof section !== "object") return [];
    const points = (Array.isArray(section.points) ? section.points : []).flatMap((point) => {
      if (!point?.text) return [];
      return [withSource(point.heading ? `${point.heading}：${point.text}` : point.text, timeOf(point.evidenceSegmentId))];
    });
    const table = Array.isArray(section.table?.columns) && Array.isArray(section.table?.rows)
      ? { columns: section.table.columns, rows: section.table.rows.filter(Array.isArray) } : undefined;
    return points.length || table ? [{ title: String(section.title ?? ""), ...(section.format === "prose" ? { prose: true } : {}), points, table }] : [];
  });
  return { chapters, outline, timelineRows, speakerShare, metricRows, metricColumns: ["对象", "指标", "数值", "类型", "原文时间"], progressNotes, decisions, openQuestions, keyPoints, actionItems };
}

/** 正文、引用、表格与手写补充在各种导出格式中保持同一顺序。 */
export function exportBlocks(meeting) {
  const summary = meeting.summary ?? {};
  const data = structuredExport(meeting);
  const blocks = new Map();
  const list = (key, title, items) => {
    if (items?.length) blocks.set(key, { key, title, items });
  };
  if (summary.overview) {
    blocks.set("overview", { title: Array.isArray(summary.readingOrder) ? "" : "会议概览", paragraphs: [summary.overview] });
  }
  if (showMinutesStructure(summary)) {
    if (data.outline.length) blocks.set("outline", { title: "会议结构", outline: data.outline });
    if (data.timelineRows.length || data.speakerShare) blocks.set("timeline", {
      title: data.timelineRows.length ? "议题时间线" : "发言占比",
      table: data.timelineRows.length ? { columns: ["时段", "议题"], rows: data.timelineRows } : undefined,
      paragraphs: data.speakerShare ? [data.timelineRows.length ? "发言占比：" + data.speakerShare : data.speakerShare] : []
    });
  }
  list("keyPoints", "关键要点", data.keyPoints);
  if (data.metricRows.length) blocks.set("metrics", {
    title: "关键数据", table: { columns: data.metricColumns, rows: data.metricRows }, items: data.progressNotes
  });
  data.chapters.forEach((chapter, i) => blocks.set("section:" + i, {
    title: chapter.title, table: chapter.table, [chapter.prose ? "paragraphs" : "items"]: chapter.points
  }));
  list("actionItems", "行动项", data.actionItems);
  list("carriedOver", "上次遗留", carriedOverLines(summary));
  list("decisions", "已确认决策", data.decisions);
  list("openQuestions", "未决问题", data.openQuestions);
  list("risks", "风险", summary.risks);
  list("nextSteps", "下一步", summary.nextSteps);
  list("agenda", "议程", agendaLines(meeting.goals, summary.agenda));
  list("notes", "我的记录", meeting.notes);
  return orderedMinutes(summary, blocks);
}

/** 导出范围：all=纪要+转写，summary=只导出纪要，transcript=只导出逐字稿。 */
const normalizeScope = (scope) => (scope === "summary" || scope === "transcript" ? scope : "all");

export const scopeLabel = (scope) => {
  const normalized = normalizeScope(scope);
  if (normalized === "summary") return "纪要";
  if (normalized === "transcript") return "转写";
  return "";
};

/**
 * 文件名后缀：按交付物区分，避免同一场会议的「纪要」和「转写」导出成同名文件互相覆盖。
 * @param {string} scope all / summary / transcript
 */
export function exportNameSuffix(scope) {
  const label = scopeLabel(scope);
  return label ? `-${label}` : "";
}

/** 纪要引用过、可以附在文末的画面（meeting.pages 由 exportPages 整理）。 */
export function citedPages(meeting) {
  const cited = citedPageIds(meeting?.summary);
  return (Array.isArray(meeting?.pages) ? meeting.pages : []).filter((page) => cited.has(page.id));
}

/**
 * 把会议渲染为 Markdown 文档。
 * options.scope 控制包含哪些部分；options.includeTimestamps / includeSpeakers
 * 只作用于逐字稿部分，纪要中的原文引用单独保留。
 * @param {object} meeting 完整会议对象
 * @param {{scope?: string, includeTimestamps?: boolean, includeSpeakers?: boolean, includePages?: boolean, pageHref?: (page: object) => string}} [options]
 *   includePages：文末附上纪要引用过的画面；pageHref 决定图片地址，默认是同级「画面」文件夹
 * @returns {string} Markdown 文本
 */
export function markdown(meeting, options = {}) {
  const scope = normalizeScope(options.scope);
  const includeTimestamps = options.includeTimestamps !== false;
  const includeSpeakers = options.includeSpeakers !== false;
  const summary = meeting.summary ?? {};
  const list = (items) => (items?.length ? items.map((item) => `- ${item}`).join("\n") : "- 暂无");
  // 表格单元格可能来自模型输出，不保证都是字符串：数字/null 直接 replaceAll
  // 会抛 TypeError，整份纪要导出因此崩掉。统一转字符串后再转义管道符与换行，
  // 否则单元格里的 | 会把列数撑乱、换行会把表格截断。
  const tableRow = (cells) => `| ${(cells ?? []).map((cell) => String(cell ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
  const blocks = [
    `# ${meeting.title}`,
    [
      `- 时间：${meeting.scheduledAt}`,
      `- 参与者：${meeting.participants.join("、") || "未填写"}`,
      `- 时长：${formatTime(meeting.durationSeconds * 1000)}`
    ].join("\n")
  ];

  if (scope !== "transcript") {
    for (const block of exportBlocks(meeting)) {
      const parts = block.title ? [`## ${block.title}`] : [];
      if (block.table) {
        const { columns, rows } = block.table;
        parts.push([tableRow(columns), tableRow(columns.map(() => "---")), ...rows.map(tableRow)].join("\n"));
      }
      if (block.paragraphs) parts.push(...block.paragraphs);
      if (block.outline) parts[0] += "\n" + block.outline.map(({ text, level }) => `${"  ".repeat(level)}- ${text}`).join("\n");
      if (block.items?.length) {
        const items = block.key === "actionItems"
          ? block.items.map((value, index) => `- [${summary.actionItems[index]?.done ? "x" : " "}] ${value}`).join("\n")
          : list(block.items);
        if (block.key) parts[0] += "\n" + items;
        else parts.push(items);
      }
      blocks.push(parts.join("\n\n"));
    }
  }

  const attached = options.includePages && scope !== "transcript" ? citedPages(meeting) : [];
  if (attached.length) {
    const href = options.pageHref ?? ((page) => `画面/${page.file}`);
    blocks.push("## 引用的画面", ...attached.map((page) => `![${String(page.title).replace(/[[\]\n]/g, " ")}（${formatClock(page.startMs)}）](<${href(page)}>)`));
  }

  if (scope !== "summary") {
    const lines = meeting.transcript.map((item) => {
      const time = includeTimestamps ? `[${formatTime(item.startMs)}] ` : "";
      const speaker = includeSpeakers ? `**${item.speakerName}**：` : "";
      return `- ${time}${speaker}${item.text}`;
    });
    blocks.push(["## 完整转录", lines.join("\n") || "- 暂无"].join("\n"));
  }

  return `${blocks.join("\n\n")}\n`;
}

/* ---------------- PDF 打印页 ---------------- */

const escapeHtml = (value) => String(value ?? "")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");

/** 只认导出里实际出现的强调：转录行的「**发言人**：」。其余文字一律转义原样输出。 */
const inlineHtml = (value) => escapeHtml(value).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

/** 按未转义的竖线切单元格，与 markdown() 里 tableRow 的「\|」转义对称。 */
function splitTableRow(line) {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let current = "";
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "\\" && body[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (body[index] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += body[index];
    }
  }
  cells.push(current.trim());
  return cells;
}

const pct = (ratio) => `${Math.round(Math.max(0, Math.min(1, ratio)) * 1000) / 10}%`;
const withUnit = (value, unit) => `${formatMetricNumber(value)}${unit && !["%", "‰"].includes(unit) ? " " : ""}${unit ?? ""}`;

/** 「关键数据」的打印版图表：进度条与条形图，只用已通过解析/落地校验的数字。 */
function metricChartsHtml(meeting) {
  let views;
  try {
    views = deriveMetricViews(normalizeSummaryMetrics(meeting.summary?.metrics));
  } catch {
    return "";
  }
  const parts = [];
  for (const group of views.progress) {
    const rows = group.rows.map((row) => {
      // 图表标题已是指标名，行内只写对象。
      const name = row.label;
      const caption = row.lowerIsBetter
        ? `${row.current.raw}，目标 ≤ ${row.target.raw}`
        : `${row.current.raw} / ${row.target.raw}`;
      return `<div class="bar-row"><span class="bar-label">${escapeHtml(name)}</span><span class="bar-track"><span class="bar-fill" style="width:${pct(row.ratio)}"></span></span><span class="bar-value">${Math.round(row.ratio * 100)}%</span><span class="bar-note">${escapeHtml(caption)}</span></div>`;
    }).join("");
    parts.push(`<figure class="chart"><figcaption>${escapeHtml(group.metric || "完成度")}</figcaption>${rows}</figure>`);
  }
  for (const group of views.bars) {
    const rows = group.items.map((item) => `<div class="bar-row"><span class="bar-label">${escapeHtml(item.entity || item.metric)}</span><span class="bar-track"><span class="bar-fill" style="width:${pct(group.max ? (item.value ?? 0) / group.max : 0)}"></span></span><span class="bar-value">${escapeHtml(withUnit(item.value, item.unit))}</span></div>`).join("");
    const title = `${group.metric}${group.unit ? `（${group.unit}）` : ""}`;
    parts.push(`<figure class="chart"><figcaption>${escapeHtml(title)}</figcaption>${rows}</figure>`);
  }
  return parts.join("");
}

const SHARE_COLORS = ["#c95e44", "#7a5bd3", "#2d7fc0", "#4f8a3a", "#b98512", "#9aa0a6"];

function speakerShareHtml(meeting) {
  let share;
  try {
    share = deriveSpeakerShare(meeting.transcript);
  } catch {
    return "";
  }
  if (!share) return "";
  const segments = share.speakers.map((speaker, index) => `<span style="width:${pct(speaker.share)};background:${SHARE_COLORS[index % SHARE_COLORS.length]}"></span>`).join("");
  const legend = share.speakers.map((speaker, index) => `<span><i style="background:${SHARE_COLORS[index % SHARE_COLORS.length]}"></i>${escapeHtml(speaker.name)} ${Math.round(speaker.share * 100)}%</span>`).join("");
  return `<figure class="share" aria-label="发言占比"><div class="share-bar">${segments}</div><div class="share-legend">${legend}</div></figure>`;
}

/**
 * 把 markdown() 的文本渲染成 A4 打印页：标题、表格、（嵌套/勾选）列表、段落按结构排版，
 * 「关键数据」前插入图表，发言占比画成堆叠条。所有会议文字先转义，不解释任何其他 Markdown 语法，
 * 模型输出里的尖括号、星号、竖线都原样显示，不会变成标签或撑乱表格。
 * @param {object} meeting
 * @param {{scope?: string, includeTimestamps?: boolean, includeSpeakers?: boolean}} [options]
 */
export function printDocumentHtml(meeting, options = {}) {
  const lines = markdown(meeting, options).split("\n");
  const charts = metricChartsHtml(meeting);
  const share = speakerShareHtml(meeting);
  const html = [];
  let listDepth = 0;
  const closeLists = (depth = 0) => {
    while (listDepth > depth) {
      html.push("</li></ul>");
      listDepth -= 1;
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const list = line.match(/^(\s*)- (\[[ x]\] )?(.*)$/);
    if (list) {
      const depth = Math.floor(list[1].length / 2) + 1;
      if (depth > listDepth) {
        while (listDepth < depth) {
          html.push("<ul>");
          listDepth += 1;
          if (listDepth < depth) html.push("<li>");
        }
      } else {
        closeLists(depth);
        html.push("</li>");
      }
      const box = list[2] ? `<span class="check${list[2].includes("x") ? " is-done" : ""}" aria-hidden="true"></span>` : "";
      html.push(`<li${list[2] ? ' class="task"' : ""}>${box}${inlineHtml(list[3])}`);
      continue;
    }
    closeLists();
    if (!line.trim()) continue;
    const heading = line.match(/^(#{1,3}) (.*)$/);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${inlineHtml(heading[2])}</h${level}>`);
      if (level === 2 && heading[2] === "关键数据" && charts) html.push(charts);
      if (level === 2 && heading[2] === "发言占比" && share) html.push(share);
      continue;
    }
    if (line.startsWith("|") && lines[index + 1]?.startsWith("|") && /^\|\s*-{3}/.test(lines[index + 1])) {
      const head = splitTableRow(line);
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].startsWith("|")) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
      }
      index -= 1;
      html.push(`<table><thead><tr>${head.map((cell) => `<th>${inlineHtml(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const image = line.match(/^!\[(.*)\]\(<(.*)>\)$/);
    if (image) {
      html.push(`<figure class="page"><img src="${escapeHtml(image[2])}" alt=""><figcaption>${escapeHtml(image[1])}</figcaption></figure>`);
      continue;
    }
    if (line.startsWith("发言占比：") && share) {
      html.push(share);
      continue;
    }
    html.push(`<p>${inlineHtml(line)}</p>`);
  }
  closeLists();
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(meeting.title)}</title><style>
  @page { size: A4; margin: 18mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #1b1d22; line-height: 1.7; font-size: 13px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .content { max-width: 760px; margin: auto; }
  h1 { font-size: 26px; margin: 0 0 14px; line-height: 1.3; }
  h2 { font-size: 17px; margin: 24px 0 10px; border-bottom: 1px solid #e8e9ed; padding-bottom: 5px; break-after: avoid; }
  h3 { font-size: 14px; margin: 16px 0 6px; break-after: avoid; }
  p { margin: 6px 0; white-space: pre-wrap; }
  ul { margin: 4px 0; padding-left: 20px; }
  li { margin: 2px 0; }
  li.task { list-style: none; margin-left: -18px; }
  .check { display: inline-block; width: 11px; height: 11px; margin-right: 7px; border: 1.2px solid #9aa0a6; border-radius: 3px; vertical-align: -1px; }
  .check.is-done { background: #c95e44; border-color: #c95e44; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0; font-size: 12px; break-inside: auto; }
  tr { break-inside: avoid; }
  th, td { padding: 6px 9px; border-bottom: 1px solid #ebecef; text-align: left; vertical-align: top; }
  thead th { color: #5f646d; font-weight: 600; background: #f6f6f8; }
  .page { margin: 12px 0 18px; break-inside: avoid; }
  .page img { display: block; max-width: 100%; max-height: 105mm; border: 1px solid #e8e9ed; border-radius: 6px; }
  .page figcaption { margin-top: 5px; color: #6b7079; font-size: 11px; }
  .chart, .share { margin: 10px 0 14px; break-inside: avoid; }
  .chart figcaption { font-weight: 600; margin-bottom: 6px; }
  .bar-row { display: grid; grid-template-columns: 9em 1fr 5.5em; gap: 4px 10px; align-items: center; margin: 4px 0; }
  .bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { height: 8px; border-radius: 4px; background: #eeeff2; overflow: hidden; }
  .bar-fill { display: block; height: 100%; border-radius: 4px; background: #c95e44; }
  .bar-value { font-variant-numeric: tabular-nums; text-align: right; font-weight: 600; }
  .bar-note { grid-column: 2 / 4; color: #6b7079; font-size: 11px; margin-top: -2px; }
  .share-bar { display: flex; height: 10px; border-radius: 5px; overflow: hidden; background: #eeeff2; }
  .share-bar span { display: block; height: 100%; }
  .share-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: #4a4f57; font-size: 12px; }
  .share-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
  </style></head><body><div class="content">${html.join("")}</div></body></html>`;
}

/**
 * 把转录生成字幕文本。
 * @param {object} meeting 会议对象
 * @param {"srt"|"vtt"} type SRT 用逗号毫秒并带序号，VTT 用点毫秒并带 WEBVTT 头
 * @param {{includeSpeakers?: boolean}} [options] 是否在字幕正文前加「发言人：」
 * @returns {string} 字幕文件内容
 */
export function subtitle(meeting, type, options = {}) {
  const includeSpeakers = options.includeSpeakers !== false;
  const timestamp = (ms, separator) => {
    const totalMs = Math.max(0, ms);
    const hours = Math.floor(totalMs / 3_600_000);
    const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
    const seconds = Math.floor((totalMs % 60_000) / 1000);
    const millis = totalMs % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}${separator}${String(millis).padStart(3, "0")}`;
  };
  const body = (item) => `${includeSpeakers ? `${item.speakerName}：` : ""}${item.text}`;
  if (type === "vtt") {
    return `WEBVTT\n\n${meeting.transcript.map((item) => `${timestamp(item.startMs, ".")} --> ${timestamp(item.endMs, ".")}\n${body(item)}`).join("\n\n")}\n`;
  }
  return `${meeting.transcript.map((item, index) => `${index + 1}\n${timestamp(item.startMs, ",")} --> ${timestamp(item.endMs, ",")}\n${body(item)}`).join("\n\n")}\n`;
}
