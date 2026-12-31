/**
 * 按一句话修改纪要：模型返回逐条修改，由 shared/summary-edits.mjs 核对后交给用户接受。
 * 提示词顺序固定为规则 → 原文 → 画面 → 纪要 → 要求，连续改几次时前面的部分能命中服务端缓存。
 */
import { buildChatLines, selectChatTranscript } from "../../shared/meeting-chat.mjs";
import { PAGE_RULES } from "../../shared/meeting-pages.mjs";
import { chatTranscriptBudgetChars } from "../../shared/summary-budget.mjs";
import { describeSummaryItems, normalizeSummaryEdits, numberSummaryItems } from "../../shared/summary-edits.mjs";
import { requestStructuredJson } from "./providers.mjs";
import { SUMMARY_EDIT_SCHEMA } from "./summary-schemas.mjs";

export const MAX_INSTRUCTION_CHARS = 1_000;

const RULES = [
  "你在按用户的一句要求修改一份会议纪要。只输出需要改的条目，没被要求改的条目不要出现在输出里。",
  "1. 每条修改写明 action 和 target。rewrite 改写一条，delete 删除一条，merge 把 mergeWith 里的条目并进 target（同一类才能合并），add 新增一条。",
  "2. target 用纪要里的编号：O 概览，K 关键结论，D 决策，A 行动项，Q 未决问题，R 风险，N 下一步，T1 议题标题，T1.2 议题里的一条。新增时只写类别（如 K、A）或议题编号（如 T1），新开一个议题写 T。把一条挪到另一类，就删除原来那条，再在新的一类里新增。拆成几条，就改写原来那条，再新增其余的。",
  "3. text 写改好后的整句，不写改动说明。关键结论按需用 headline 写短标题，议题要点用 headline 写小标题，新开议题用 headline 写标题；没有就填空字符串。owner、dueDate 只用于行动项，不改就填空字符串。",
  "4. 原文没说过、用户也没说的内容不能写。新增的数字、人名、日期或事实，在 evidence 里写出处编号（如 S12、P3）；用户在要求里直接告诉你的，evidence 写「用户」；只是换说法、删减、合并，evidence 填空字符串。",
  "5. 标着「已锁定」的条目，只有用户明确点到它才能改。",
  "6. 要求做不到、或者纪要已经符合要求，edits 留空，用 note 写一句原因；其他情况 note 填空字符串。",
  "7. 用简体中文，沿用纪要原来的口吻。"
].join("\n");

export function buildSummaryEditPrompt({ transcript, partial = false, pages = "", items, instruction }) {
  return [
    RULES,
    transcript ? `会议原文${partial ? "（只有部分内容，找不到不等于会上没说）" : ""}：\n${transcript}` : "",
    pages ? `${PAGE_RULES}\n\n会上展示的画面：\n${pages}` : "",
    `当前纪要：\n${describeSummaryItems(items)}`,
    `用户的要求：${instruction}`,
    ...(/合成|合并|并为|并成|凑成/.test(instruction) ? ['将多条合为一条必须用 action="merge"，target 只写保留的条目编号，mergeWith 列出其余编号字符串，例如 ["T3.2"]。只 rewrite 会让原条目重复。'] : []),
    ...(/字以内|个字|不超过|字之内/.test(instruction) ? ["逐字符核对用户给的上限，数字逐位、标点和空格都占一字。只留核心事实，省去冗余前缀和重复标题。"] : []),
    ...(pages ? ['新加的数据只要来自画面，evidence 就只填一个画面编号字符串，例如 "P2"。不能带方括号、说明、时间或多个编号。引用发言人说看画面的 S 编号不能证明画面上的数字。'] : []),
    '只输出一个 JSON 对象：{"edits":[{"action":"rewrite","target":"K2","mergeWith":[],"headline":"","text":"改好后的整句","owner":"","dueDate":"","evidence":""}],"note":""}'
  ].filter(Boolean).join("\n\n");
}

/**
 * @param {{ summary: object, transcript: object[], instruction: string, pages?: Array<{ id: string, label: string, startMs: number, rawText: string, text: string }>, signal?: AbortSignal, requestJson?: Function }} input
 *   pages 是画面页的证据行，见 shared/meeting-pages.mjs
 */
export async function editSummaryWithLLM(profile, apiKey, { summary, transcript, instruction, pages = [], signal, requestJson = requestStructuredJson }) {
  const request = String(instruction ?? "").trim().slice(0, MAX_INSTRUCTION_CHARS);
  if (!request) throw new Error("写一句想怎么改。");
  const items = numberSummaryItems(summary);
  if (!items.length) throw new Error("还没有纪要，先生成一份再修改。");
  const lines = buildChatLines(transcript);
  const pagesText = pages.map((page) => page.text).join("\n");
  const otherChars = RULES.length + describeSummaryItems(items).length + pagesText.length + request.length;
  const selection = selectChatTranscript(lines, { question: request, maxChars: chatTranscriptBudgetChars(profile, otherChars) });
  const payload = await requestJson(profile, apiKey, {
    systemPrompt: "你是严谨的会议纪要编辑，只输出可解析的 JSON。",
    userPrompt: buildSummaryEditPrompt({ transcript: selection.text, partial: selection.partial, pages: pagesText, items, instruction: request }),
    temperature: 0.2,
    maxTokens: 6_000,
    effort: "medium",
    schema: SUMMARY_EDIT_SCHEMA,
    signal,
    label: "修改纪要失败"
  });
  const sources = [
    ...lines.map((line) => ({ id: line.segmentId, label: line.label, startMs: line.startMs, rawText: line.raw, speakerName: line.speaker })),
    ...pages
  ];
  return { ...normalizeSummaryEdits(summary, payload, { instruction: request, sources }), partial: selection.partial };
}
