/**
 * 会后终稿的「上次遗留」：拿上一场会议未完成的行动项和未决问题，到这一场的转写里找下文。
 *
 * 与纪要正文分开请求，互不影响：这一步失败只是没有这一节，纪要照常保存。
 * 最怕的是误报「已完成」——读的人会以为不用再管了。所以模型给的状态还要过一遍本机检查：
 * 没有本场原文证据的一律算「这次没提到」；证据里说的是还没做、正在做的，不算已完成。
 */
import { summaryInputBudgetChars } from "../../shared/summary-budget.mjs";
import { openItemsOf } from "../../shared/carried-over.mjs";
import { buildChatLines, selectChatTranscript } from "../../shared/meeting-chat.mjs";
import { requestStructuredJson } from "./providers.mjs";
import { CARRIED_OVER_SCHEMA } from "./summary-schemas.mjs";

/** 与纪要正文并行，不能让一个附加小节把整份纪要拖住太久。 */
const TIMEOUT_MS = 120_000;

const clean = (value) => (typeof value === "string" ? value.trim() : "");

const FINISH = "完成|做完|写完|改完|弄完|办完|跑完|测完|搞定|弄好|做好|改好|写好|交付|提交|交了|发了|发出|上线|发布|修好|修复|解决|通过|签了|签完|定下|敲定|确定|确认|定了|结论|结果|到位|结束|落地|给到|拿到";
/** 「还没上线」「没做完」「尚未确认」：明说没做成。 */
const NOT_FINISHED = new RegExp(`(?:还没有?|没有?(?!问题)|尚未|仍未|未能|并未|未(?!来))[^，。；！？、,.;!?]{0,8}?(?:${FINISH}|完|好|定)`);
/** 「另一半还没动」：做完一部分不等于做完。 */
const PART_UNTOUCHED = /(?:还没有?|尚未|仍未|没)(?:动|开始|开工|弄|做|写|测|改|排)/;
/** 还在过程中，或只是说打算什么时候做、打包票。 */
const UNDERWAY = /还没|尚未|还在|正在|进行中|还差|就差|还剩|快要|快好|差不多|下周|下个?月|明天|后天|准备|打算|计划|争取|预计|尽快|继续|待定|再看看|应该(?:没问题|能|可以)|(?:肯定|一定|前|内)能|才算|之前(?:给|出|完成|提交|搞定|交)/;
const FINISHED = new RegExp(`(?:已经|已|都|全部|昨天|上周|前天)[^，。；！？]{0,10}(?:${FINISH}|完|好)|(?:${FINISH}|完|好)了|交了|发了|定了|签了`);

/** 证据原话是否不足以说明「已完成」。宁可少报完成，也不误报。 */
export function contradictsCompletion(text) {
  const value = String(text ?? "");
  if (NOT_FINISHED.test(value) || PART_UNTOUCHED.test(value)) return true;
  const clauses = value.split(/[，。；！？,;!?\n]+/).filter(Boolean);
  return clauses.some((clause) => UNDERWAY.test(clause))
    && !clauses.some((clause) => FINISHED.test(clause) && !UNDERWAY.test(clause));
}

/** 模型返回 → 界面条目：逐条核对证据，缺漏的条目按「这次没提到」补齐。 */
export function resolveCarriedOver(items, payload, lines) {
  const byLabel = new Map(lines.flatMap((line) => [[line.label, line], [line.segmentId, line]]));
  const answers = new Map();
  for (const entry of Array.isArray(payload?.items) ? payload.items : []) {
    const index = Number(entry?.index);
    if (Number.isInteger(index) && !answers.has(index)) answers.set(index, entry);
  }
  return items.map((item, position) => {
    const answer = answers.get(position + 1);
    const line = byLabel.get(clean(answer?.evidenceSegmentId).replace(/^\[|\]$/g, ""));
    if (!line || !["done", "in_progress"].includes(answer?.status)) return { ...item, status: "not_mentioned" };
    const status = answer.status === "done" && contradictsCompletion(line.raw) ? "in_progress" : answer.status;
    return { ...item, status, evidenceSegmentId: line.segmentId };
  });
}

function buildPrompt({ meeting, previousMeeting, items, excerpt }) {
  return [
    "下面是同一主题上一场会议留下的事项，和这一场会议的转写。请逐条判断：这一场会议里，这件事有没有下文？",
    [
      "判断标准：",
      "- done：这一场有人明确说这件事已经做完；如果是问题，则已经有了明确答案或结论。",
      "- in_progress：这一场谈到了这件事，但还没做完、改了时间、换了人、或仍没有结论。",
      "- not_mentioned：这一场没有谈到这件事，或拿不准说的是不是同一件事。",
      "- 有人说「下周完成」「快好了」「差一点」「应该没问题」，都不是 done。",
      "- 做完了类似的另一件事，或只做完其中一部分，都不是 done。",
      "- 前后说法不一致时，以最后一次为准。",
      "- 拿不准时选更保守的一档，不要推测。"
    ].join("\n"),
    "evidenceSegmentId 填能直接支持判断的那一行的 S 编号；not_mentioned 填空字符串。每条事项都要返回，index 用事项前的数字。",
    `上一场会议：${previousMeeting.title || "未命名会议"}（${clean(previousMeeting.scheduledAt).slice(0, 10)}）`,
    `留下的事项：\n${items.map((item, index) => {
      const details = [item.owner && `负责人：${item.owner}`, item.dueDate && `期限：${item.dueDate}`].filter(Boolean).join("；");
      return `${index + 1}. [${item.kind === "action" ? "行动项" : "未决问题"}] ${item.text}${details ? `（${details}）` : ""}`;
    }).join("\n")}`,
    `这一场会议：${meeting.title || "未命名会议"}`,
    `转写${excerpt.partial ? "（节选）" : ""}：\n${excerpt.text}`,
    '只输出一个 JSON 对象：{"items":[{"index":1,"evidenceSegmentId":"S12","status":"in_progress"}]}'
  ].join("\n\n");
}

/**
 * 核对上一场留下的事项。
 * @param {object} profile
 * @param {string} apiKey
 * @param {object} meeting 本场会议（title / transcript / previousSummary）
 * @param {object|null} previousMeeting 同主题上一场有纪要的会议；没有时返回空列表，清掉旧内容
 * @returns {Promise<{ carriedOver: object[], carriedOverFrom?: object, requested: boolean }>}
 */
export async function checkCarriedOver(profile, apiKey, meeting, previousMeeting, { signal, requestJson = requestStructuredJson } = {}) {
  if (!previousMeeting) return { carriedOver: [], requested: false };
  const carriedOverFrom = { id: previousMeeting.id, title: previousMeeting.title, scheduledAt: previousMeeting.scheduledAt };
  const earlier = meeting.previousSummary;
  // 用户已经标过完成的留在原位，不再去问；它在上一场里可能已经是「已完成」。
  const resolved = earlier?.carriedOverFrom?.id === previousMeeting.id
    ? (earlier.carriedOver ?? []).filter((item) => item.resolved)
    : [];
  const resolvedIds = new Set(resolved.map((item) => item.id));
  const items = openItemsOf(previousMeeting).filter((item) => !resolvedIds.has(item.id));
  const lines = buildChatLines(meeting.transcript);
  if (!items.length || !lines.length) {
    return {
      carriedOver: [...items.map((item) => ({ ...item, status: "not_mentioned" })), ...resolved],
      carriedOverFrom,
      requested: false
    };
  }
  const excerpt = selectChatTranscript(lines, {
    question: items.map((item) => `${item.text} ${item.owner ?? ""}`).join(" "),
    maxChars: summaryInputBudgetChars(profile)
  });
  const payload = await requestJson(profile, apiKey, {
    systemPrompt: "你是严谨的会议事项核对人，只输出可解析的 JSON。",
    userPrompt: buildPrompt({ meeting, previousMeeting, items, excerpt }),
    temperature: 0.1,
    maxTokens: 4_096,
    effort: "medium",
    schema: CARRIED_OVER_SCHEMA,
    ...(profile.transport === "ollama" ? {} : { timeoutMs: TIMEOUT_MS }),
    signal,
    label: "核对上次遗留失败"
  });
  return { carriedOver: [...resolveCarriedOver(items, payload, lines), ...resolved], carriedOverFrom, requested: true };
}
