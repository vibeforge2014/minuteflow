/** 回答里的引用标签：把段落编号换成可点的时间戳按钮（纯函数）。 */
import { splitChatCitations, type ChatSource, type ChatSourceIndex } from "../../shared/meeting-chat.mjs";
import { formatChatDate } from "./format";

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function citeButton(source: ChatSource) {
  const label = [source.meetingDate && formatChatDate(source.meetingDate), source.time].filter(Boolean).join(" · ")
    || source.meetingTitle || source.label;
  const describe = [source.meetingTitle, source.time, source.speaker].filter(Boolean).join(" ");
  return `<button type="button" class="chat-cite" data-cite="${escapeHtml(source.label)}"`
    + ` data-preview-who="${escapeHtml([source.speaker, source.meetingTitle].filter(Boolean).join(" · "))}"`
    + (source.pageId ? ` data-preview-page="${escapeHtml(source.pageId)}"` : "")
    + ` data-preview-text="${escapeHtml(source.text ?? "")}"`
    + ` aria-label="${escapeHtml(`${source.pageId ? "查看画面" : "查看原文"}：${describe}`)}">${escapeHtml(label)}</button>`;
}

/** 引用标签前面的那句话：打开画面时用它圈出对应的数字，标签自己的时间不能混进去。 */
export function sentenceBefore(element: Element) {
  const block = element.closest("li, p, td, blockquote");
  if (!block) return "";
  const range = document.createRange();
  range.setStart(block, 0);
  range.setEndBefore(element);
  const before = range.cloneContents();
  before.querySelectorAll("button").forEach((button) => button.remove());
  return (before.textContent ?? "").split(/[。！？\n]/).filter((part) => part.trim()).at(-1)?.trim() ?? "";
}

/** 流式输出中写了一半的编号先不显示，写完整再变成按钮。 */
export function hideOpenCitation(markdown: string) {
  return markdown.replace(/[[［【](?:M\d*-?)?(?:[SP]\d*)?[^\]］】\n]{0,12}$/i, "");
}

/**
 * 只改写 HTML 的文本节点（按标签切开处理），避免把 class/href 里的内容当成引用。
 * 对不上原文的编号不会变成按钮。html 必须已经过 markdownToHtml 净化。
 */
export function linkifyCitations(html: string, sources: ChatSourceIndex = {}) {
  return html.split(/(<[^>]*>)/).map((part) => (part.startsWith("<")
    ? part
    : splitChatCitations(part, sources).map((piece) => (piece.type === "text" ? piece.text : citeButton(piece.source))).join("")
  )).join("");
}
