/**
 * 会议导出与导入文件选择（Electron 主进程 / 服务层）。
 * 把会议渲染为 Markdown / 纯文本 / JSON / SRT / VTT / DOCX / PDF / ZIP，
 * 以及打开音视频导入文件选择器。输出排版依赖 formatters.mjs。
 * 主要导出：exportMeeting、chooseImportFiles。
 * 被 main.mjs 的 exports:save 与 imports:choose 通道调用。
 * 副作用：系统保存/打开对话框、写导出文件（PDF 借助隐藏窗口 printToPDF）。
 */
import { BrowserWindow, dialog } from "electron";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Document, HeadingLevel, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import JSZip from "jszip";
import { agendaLines } from "../../shared/agenda.mjs";
import { carriedOverLines } from "../../shared/carried-over.mjs";
import { exportPages } from "../../shared/meeting-pages.mjs";
import { citedPages, exportNameSuffix, formatTime, markdown, printDocumentHtml, structuredExport, subtitle } from "./formatters.mjs";

/** HTML 转义，防止会议内容中的尖括号破坏 PDF 导出页面结构。 */
const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;");

/** 视觉纪要 PNG 的固定画布 HTML；全部模型文本先转义，禁止注入样式或脚本。 */
function visualSummaryHtml(meeting) {
  const visual = meeting.summary?.visualSummary;
  if (!visual) throw new Error("这场会议还没有可导出的视觉纪要。");
  const tone = { coral: "#c95e44", amber: "#c99614", violet: "#8359c6", green: "#559637" };
  const sectionHtml = visual.sections.map((section) => {
    const color = tone[section.tone] ?? tone.coral;
    let body = "";
    if (section.layout === "table" && section.table) {
      body = `<div class="table-wrap"><table><thead><tr>${section.table.columns.map((item) => `<th>${escapeHtml(item)}</th>`).join("")}</tr></thead><tbody>${section.table.rows.map((row) => `<tr>${row.map((item) => `<td>${escapeHtml(item)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    } else if (section.layout === "cards" && section.cards) {
      body = `<div class="cards">${section.cards.map((card) => `<article><div><h3>${escapeHtml(card.title)}</h3>${card.status ? `<span>${escapeHtml(card.status)}</span>` : ""}</div>${card.bullets?.length ? `<ul>${card.bullets.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}${card.takeaway ? `<p>${escapeHtml(card.takeaway)}</p>` : ""}</article>`).join("")}</div>`;
    } else if (section.layout === "callout" && section.callout) {
      body = `<div class="callout">${escapeHtml(section.callout)}</div>`;
    }
    return `<section style="--tone:${color}"><header><strong>${String(section.number).padStart(2, "0")}</strong><h2>${escapeHtml(section.title)}</h2></header>${body}</section>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;background:#fffdfa;color:#292522;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}body{width:1600px;padding:80px 86px 64px}.kicker{color:#b3513b;font-size:17px;font-weight:750;letter-spacing:.12em}.hero h1{margin:18px 0 10px;font-size:54px;line-height:1.18;letter-spacing:-.035em}.hero p{margin:0 0 26px;color:#756d67;font-size:22px;line-height:1.6}.meta{display:flex;gap:28px;color:#99908a;font-size:16px;padding-bottom:32px;border-bottom:2px solid #ebe4df}.sections{display:grid;gap:38px;padding-top:38px}section>header{display:flex;align-items:center;gap:14px;margin-bottom:16px;border-bottom:2px solid color-mix(in srgb,var(--tone) 28%,transparent)}section>header strong{padding:8px 12px;color:white;background:var(--tone);border-radius:9px 9px 0 0;font-size:18px}section h2{margin:0;padding-bottom:8px;font-size:24px}.table-wrap,.cards,.callout{padding:20px;border-radius:18px;background:color-mix(in srgb,var(--tone) 7%,white)}table{width:100%;border-collapse:collapse;background:#ffffffdd;border-radius:12px;overflow:hidden;font-size:17px}th,td{padding:18px 20px;border-bottom:1px solid #eee9e5;text-align:left;vertical-align:top;line-height:1.55}th{background:color-mix(in srgb,var(--tone) 10%,white);color:#71665f}.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.cards article{padding:22px;background:#fffffff0;border:1px solid color-mix(in srgb,var(--tone) 18%,white);border-radius:14px}.cards article>div{display:flex;gap:12px}.cards h3{flex:1;margin:0;font-size:19px}.cards span{font-size:13px;padding:4px 9px;border:1px solid var(--tone);border-radius:999px}.cards ul{margin:16px 0 0;padding-left:22px;color:#665e59;font-size:16px;line-height:1.7}.cards p{margin:18px 0 0;padding:13px;background:color-mix(in srgb,var(--tone) 7%,white);border-radius:9px;font-size:15px;line-height:1.6}.callout{padding:24px 28px;border:1px solid color-mix(in srgb,var(--tone) 20%,white);font-size:20px;font-weight:650;line-height:1.65}.footer{padding-top:42px;color:#b1aaa5;font-size:14px;text-align:center}
  </style></head><body><div class="hero"><div class="kicker">MINUTEFLOW 视觉纪要</div><h1>${escapeHtml(visual.title)}</h1><p>${escapeHtml(visual.subtitle)}</p><div class="meta"><span>${escapeHtml(meeting.scheduledAt)}</span><span>${escapeHtml(meeting.participants.join("、") || "参与者待补充")}</span><span>基于已确认纪要</span></div></div><div class="sections">${sectionHtml}</div><div class="footer">内容由模型整理，版式由 MinuteFlow 在本机生成</div></body></html>`;
}

async function visualSummaryPng(meeting) {
  const window = new BrowserWindow({ show: false, width: 1600, height: 1200, webPreferences: { sandbox: true } });
  try {
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(visualSummaryHtml(meeting))}`);
    const height = Math.min(8_000, Math.max(1_000, await window.webContents.executeJavaScript("Math.ceil(document.documentElement.scrollHeight)")));
    window.setContentSize(1600, height);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return (await window.webContents.capturePage({ x: 0, y: 0, width: 1600, height })).toPNG();
  } finally {
    window.destroy();
  }
}

/** PDF 打印页：结构化排版（表格、列表、关键数据图表、发言占比），见 printDocumentHtml。 */
const printHtml = (meeting, options = {}) => printDocumentHtml(meeting, options);

/**
 * 用 docx 库把会议组装为 Word 文档 Buffer（标题 + 章节 + 转录）。
 * options.scope / includeTimestamps / includeSpeakers 与 Markdown 导出同一套语义：
 * 「纪要文档」只含纪要，「原文转写」只含逐字稿并可按需去掉时间戳或发言人前缀。
 */
async function docxBuffer(meeting, options = {}, readPage = async () => null) {
  const scope = options.scope === "summary" || options.scope === "transcript" ? options.scope : "all";
  const includeTimestamps = options.includeTimestamps !== false;
  const includeSpeakers = options.includeSpeakers !== false;
  const children = [
    new Paragraph({ text: meeting.title, heading: HeadingLevel.TITLE }),
    new Paragraph({ children: [new TextRun(`时间：${meeting.scheduledAt}`)] }),
    new Paragraph({ children: [new TextRun(`参与者：${meeting.participants.join("、") || "未填写"}`)] }),
    new Paragraph({ children: [new TextRun(`时长：${formatTime(meeting.durationSeconds * 1000)}`)] })
  ];
  const section = (title, values, heading = HeadingLevel.HEADING_1) => {
    if (!values?.length) return;
    children.push(new Paragraph({ text: title, heading }));
    for (const value of values) {
      children.push(new Paragraph({ text: value, bullet: { level: 0 } }));
    }
  };
  const table = (columns, rows) => new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [columns, ...rows].map((row, index) => new TableRow({
      tableHeader: index === 0,
      children: row.map((text) => new TableCell({ children: [new Paragraph({ text: String(text ?? "") })] }))
    }))
  });
  if (scope !== "transcript") {
    // 脑图、时间线、图表在 Word 里降级为大纲、表格和文字百分比（与 Markdown 同一份推导）。
    const structured = structuredExport(meeting);
    if (meeting.summary?.overview) {
      children.push(
        new Paragraph({ text: "会议概览", heading: HeadingLevel.HEADING_1 }),
        new Paragraph({ text: meeting.summary.overview })
      );
    }
    if (structured.outline.length) {
      children.push(new Paragraph({ text: "会议结构", heading: HeadingLevel.HEADING_1 }));
      for (const { text, level } of structured.outline) {
        children.push(new Paragraph({ text, bullet: { level } }));
      }
    }
    if (structured.timelineRows.length || structured.speakerShare) {
      children.push(new Paragraph({ text: structured.timelineRows.length ? "议题时间线" : "发言占比", heading: HeadingLevel.HEADING_1 }));
      if (structured.timelineRows.length) children.push(table(["时段", "议题"], structured.timelineRows));
      if (structured.speakerShare) children.push(new Paragraph({ text: `发言占比：${structured.speakerShare}` }));
    }
    section("关键要点", structured.keyPoints);
    if (structured.metricRows.length) {
      children.push(new Paragraph({ text: "关键数据", heading: HeadingLevel.HEADING_1 }));
      children.push(table(structured.metricColumns, structured.metricRows));
      for (const note of structured.progressNotes) {
        children.push(new Paragraph({ text: note, bullet: { level: 0 } }));
      }
    }
    for (const chapter of structured.chapters) {
      children.push(new Paragraph({ text: chapter.title, heading: HeadingLevel.HEADING_1 }));
      if (chapter.table) children.push(table(chapter.table.columns, chapter.table.rows));
      for (const text of chapter.points) children.push(new Paragraph({ text, bullet: { level: 0 } }));
    }
    // 与 Markdown 预览保持同一组章节：少一段就会让「预览看到的」和「Word 里有的」不一致。
    section("议程", agendaLines(meeting.goals, meeting.summary?.agenda));
    section("我的记录", meeting.notes);
    section("已确认决策", structured.decisions);
    section("行动项", structured.actionItems);
    section("上次遗留", carriedOverLines(meeting.summary));
    section("未决问题", structured.openQuestions);
    section("风险", meeting.summary?.risks);
    section("下一步", meeting.summary?.nextSteps);
  }
  if (options.includePages && scope !== "transcript") {
    const attached = citedPages(meeting);
    if (attached.length) children.push(new Paragraph({ text: "引用的画面", heading: HeadingLevel.HEADING_1 }));
    for (const page of attached) {
      const data = await readPage(page);
      if (!data) continue;
      // Word 正文宽约 600 像素，竖拍的照片再按高度收一次。
      const scale = Math.min(600 / page.width, 460 / page.height, 1);
      children.push(
        new Paragraph({ keepNext: true, children: [new ImageRun({ type: "jpg", data, transformation: { width: Math.round(page.width * scale), height: Math.round(page.height * scale) } })] }),
        new Paragraph({ children: [new TextRun({ text: `${page.title}（${formatTime(page.startMs)}）`, size: 18, color: "6B7079" })] })
      );
    }
  }
  if (scope !== "summary") {
    section("完整转录", meeting.transcript.map((item) => {
      const time = includeTimestamps ? `[${formatTime(item.startMs)}] ` : "";
      const speaker = includeSpeakers ? `${item.speakerName}：` : "";
      return `${time}${speaker}${item.text}`;
    }));
  }
  const document = new Document({ sections: [{ children }] });
  return Packer.toBuffer(document);
}

/**
 * 导出会议（exports:save 通道调用）。副作用：保存对话框 + 写目标文件。
 * PDF 用隐藏 BrowserWindow 加载打印页再 printToPDF（原生排版，无需外部依赖）；
 * ZIP 打包含 Markdown/JSON/SRT 及全部音频文件；用户取消对话框时返回 { canceled: true }。
 * @param {object} meeting 完整会议对象
 * @param {string} format md/txt/srt/vtt/json/docx/pdf/zip/audio/visual-png
 * @param {BrowserWindow} parentWindow 对话框的父窗口
 * @param {Array<{path: string, label?: string}|string>} audioFiles 随导出携带的音频（可带轨道名）
 * @param {object[]} storedPages 这场会议收录的画面（库里的行，含 filePath）
 * @returns {Promise<{canceled: boolean, filePath?: string, filePaths?: string[]}>}
 */
/**
 * 会议标题由用户自由输入，直接用作文件名会带进 `../`、路径分隔符或绝对路径：
 * 既让保存对话框默认落在非预期目录，也会生成含 ../ 条目的 ZIP（zip-slip）。
 */
function safeExportName(title) {
  const cleaned = String(title ?? "")
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._]+/, "")
    .trim()
    .slice(0, 120);
  return cleaned || "未命名会议";
}

/**
 * 归一化音频清单：兼容旧的纯路径数组，并按路径去重
 * （块记录与音频资产常指向同一个文件，重复复制既慢又会让备份包变大）。
 */
export function normalizeAudioFiles(files = []) {
  const list = files
    .map((file) => (typeof file === "string" ? { path: file, label: "" } : file))
    .filter((file) => Boolean(file?.path));
  return list.filter((file, index) => list.findIndex((item) => item.path === file.path) === index);
}

/**
 * 多轨录音（麦克风 + 系统声音）里第 2..n 条轨道的落盘路径：
 * 与首个文件同目录、同扩展名，文件名追加轨道名（无标签时用序号）。
 * 目录来自用户刚在保存框里选定的位置，不会写到别处。
 */
export function siblingAudioPath(primaryPath, file, index) {
  const primaryExtension = path.extname(primaryPath);
  const extension = path.extname(file.path) || primaryExtension;
  const base = primaryPath.slice(0, primaryPath.length - primaryExtension.length);
  return `${base}-${file.label || index + 1}${extension}`;
}

export async function exportMeeting(input, format, parentWindow, audioFiles = [], options = {}, storedPages = []) {
  const files = new Map(storedPages.map((page) => [page.id, page.filePath]));
  // 画面以库里的为准，不用渲染层传来的。
  const meeting = { ...input, pages: exportPages(storedPages) };
  if (!meeting.pages.length) delete meeting.pages;
  const readPage = (page) => readFile(files.get(page.id)).catch(() => null);
  const audio = normalizeAudioFiles(audioFiles);
  const primaryAudio = audio[0];
  if (format === "audio" && !primaryAudio) throw new Error("这场会议没有可导出的录音文件。");
  const audioExtension = primaryAudio ? (path.extname(primaryAudio.path).replace(/^\./, "") || "wav") : "wav";
  const extensions = {
    md: "md", txt: "txt", srt: "srt", vtt: "vtt", json: "json",
    docx: "docx", pdf: "pdf", zip: "zip", "visual-png": "png", audio: audioExtension
  };
  const extension = extensions[format] ?? "md";
  const safeName = safeExportName(meeting.title);
  // 同一场会议会导出多种交付物：按范围加后缀，避免「纪要」和「转写」互相覆盖。
  const suffix = ["md", "txt", "docx", "pdf"].includes(format) ? exportNameSuffix(options.scope) : "";
  // 多轨录音的默认文件名也带轨道名，避免与另一条轨道同名覆盖。
  const audioSuffix = format === "audio" && audio.length > 1 && primaryAudio.label ? `-${primaryAudio.label}` : "";
  const result = await dialog.showSaveDialog(parentWindow, {
    title: "导出会议",
    defaultPath: `${safeName}${suffix}${audioSuffix}.${extension}`,
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };

  if (format === "visual-png") {
    await writeFile(result.filePath, await visualSummaryPng(meeting));
  } else if (format === "audio") {
    // 原始音频原样带出：不转码、不重新封装。多轨会议逐条导出，
    // 否则「系统声音」那条轨会被静默丢掉。
    const written = [];
    for (const [index, file] of audio.entries()) {
      const target = index === 0 ? result.filePath : siblingAudioPath(result.filePath, file, index);
      await copyFile(file.path, target);
      written.push(target);
    }
    return { canceled: false, filePath: written[0], filePaths: written };
  } else if (format === "pdf") {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    // 带图片的页面放不进 data 地址（有长度上限），先写到临时目录再打开。
    const workspace = await mkdtemp(path.join(tmpdir(), "minuteflow-export-"));
    try {
      if (options.includePages) for (const page of citedPages(meeting)) await copyFile(files.get(page.id), path.join(workspace, page.file)).catch(() => {});
      const document = path.join(workspace, "document.html");
      await writeFile(document, printHtml(meeting, { ...options, pageHref: (page) => page.file }), "utf8");
      await window.loadFile(document);
      await writeFile(result.filePath, await window.webContents.printToPDF({ printBackground: true, pageSize: "A4" }));
    } finally {
      window.destroy();
      await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  } else if (format === "docx") {
    await writeFile(result.filePath, await docxBuffer(meeting, options, readPage));
  } else if (format === "srt" || format === "vtt") {
    await writeFile(result.filePath, subtitle(meeting, format, options), "utf8");
  } else if (format === "json") {
    await writeFile(result.filePath, `${JSON.stringify(meeting, null, 2)}\n`, "utf8");
  } else if (format === "zip") {
    const zip = new JSZip();
    zip.file(`${safeName}.md`, markdown(meeting));
    zip.file(`${safeName}.json`, JSON.stringify(meeting, null, 2));
    zip.file(`${safeName}.srt`, subtitle(meeting, "srt"));
    for (const file of audio) {
      const contents = await readFile(file.path).catch(() => null);
      if (contents) zip.file(`audio/${path.basename(file.path)}`, contents);
    }
    for (const page of meeting.pages ?? []) {
      const contents = await readPage(page);
      if (contents) zip.file(`画面/${page.file}`, contents);
    }
    await writeFile(result.filePath, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  } else {
    const attached = options.includePages && options.scope !== "transcript" ? citedPages(meeting) : [];
    const folder = `${path.basename(result.filePath, path.extname(result.filePath))}-画面`;
    if (attached.length) {
      const directory = path.join(path.dirname(result.filePath), folder);
      await mkdir(directory, { recursive: true });
      for (const page of attached) await copyFile(files.get(page.id), path.join(directory, page.file)).catch(() => {});
    }
    await writeFile(result.filePath, markdown(meeting, { ...options, pageHref: (page) => `${folder}/${page.file}` }), "utf8");
  }
  return { canceled: false, filePath: result.filePath };
}

/**
 * 打开音视频多选对话框（imports:choose 通道调用）。
 * @returns {Promise<string[]>} 所选文件绝对路径；取消返回空数组
 */
export async function chooseImportFiles(parentWindow) {
  const result = await dialog.showOpenDialog(parentWindow, {
    title: "导入录音或视频",
    properties: ["openFile", "multiSelections"],
    filters: [{
      name: "音频和视频",
      extensions: ["mp3", "m4a", "wav", "flac", "ogg", "webm", "mp4", "mov"]
    }]
  });
  return result.canceled ? [] : result.filePaths;
}
