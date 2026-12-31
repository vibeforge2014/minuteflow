/**
 * 议程进展：跟着滚动纪要一起问，不另发请求。
 *
 * 最怕的是把没谈到的标成谈过——人会以为不用再管。所以模型的判断还要过一遍本机检查：
 * 没有本场原话的一律算「没谈到」；依据只是开场念议程、说「等会儿再聊」的也不算谈过；
 * 原话是「先不定」「下次再说」的，不算有结论。
 */
import { AGENDA_LABELS } from "../../shared/agenda.mjs";

const MAX_ITEMS = 20;
const RANK = { pending: 0, discussed: 1, settled: 2 };

const TALK = "说|议|聊|谈|讨论|看|过|讲|对|碰|商量|定";
/** 说好以后再定：谈过，但没有结论。 */
const POSTPONED = new RegExp(`(?:下次|下回|会后|回头|改天|以后|之后|晚点|明天|下周)再(?:${TALK})|先不(?:定|谈|说|讨论|聊|急)|待定|没(?:有)?(?:结论|定论|定下来|想好|谈拢|敲定)|还没定|再(?:想想|看看|议|考虑)|先放(?:一放|着|一下)|搁置|没时间(?:谈|说|聊|讨论)|定不(?:下来|了)`);
/** 只是预告后面要谈。 */
const ANNOUNCED = new RegExp(`(?:等会儿?|等下|待会儿?|一会儿?|稍后|晚点)(?:我们|咱们|再|来|要|还要|会|单独)*(?:${TALK})`);
/** 开场念议程。 */
const READS_AGENDA = /(?:今天|这次|本次|接下来|主要|一共|先后|依次|分别)[^。！？]{0,40}(?:过一遍|过一下|过一过|几件事|[两三四五六七八九十\d]+(?:个|件|项)(?:事|议题|问题|内容|议程)?|议题|议程)/;
const LOOKS_LIKE_LIST = /(?:今天|这次|本次|接下来|主要|一共|先后|依次|分别)[^。！？]{0,40}(?:聊|说|谈|讨论|看|过)/;
/** 收尾时把几件事一起复述一遍，可以同时是好几条的依据。 */
const WRAPS_UP = /总结|小结|汇总|复述|确认一下|对一下|回顾|都定了|就这么定|那就这样|结论/;

const clean = (value) => (typeof value === "string" ? value.trim() : "");

/** 要模型判断的条目：用户亲手定过的不再问。 */
export function agendaToCheck(goals, agenda) {
  const manual = new Set((Array.isArray(agenda) ? agenda : []).filter((entry) => entry?.manual).map((entry) => entry.text));
  return [...new Set((Array.isArray(goals) ? goals : []).filter((text) => clean(text) && !manual.has(text)))].slice(0, MAX_ITEMS);
}

export function buildAgendaPrompt(items, agenda, partial) {
  const known = new Map((Array.isArray(agenda) ? agenda : []).map((entry) => [entry?.text, AGENDA_LABELS[entry?.status]]));
  return [
    "议程核对：下面每一条，这场会谈到哪一步了？在输出的 JSON 里另加 agenda 数组，每条议程一项，先找证据再下判断，格式 {\"index\":1,\"evidenceSegmentId\":\"S12\",\"status\":\"settled\"}。",
    [
      "- settled：会上对这一条给出了明确的决定、答案或安排。",
      "- discussed：实质谈过，但还没有结论，或说好以后再定。",
      "- pending：没有谈到。只是开场念了一遍议程、说了「等会儿再谈」，或谈的是另一件事，都算 pending。",
      "evidenceSegmentId 写最能支持判断的那一行的 S 编号，pending 填空字符串。前后说法不同时以最后一次为准，拿不准时选更保守的一档。",
      ...(partial ? ["转写只给了一部分，看不到的内容不要猜。"] : [])
    ].join("\n"),
    items.map((text, index) => `${index + 1}. ${clean(text).slice(0, 120)}${known.has(text) ? `（上次判断：${known.get(text)}）` : ""}`).join("\n")
  ].join("\n");
}

/** 与议程有字面重合的分句；很短的分句（「定价，」）要连着下一句看。 */
function clausesAbout(item, text) {
  const terms = new Set([...clean(item).replace(/[^\p{L}\p{N}]/gu, "")].map((char, index, all) => char + (all[index + 1] ?? "")).filter((pair) => pair.length > 1));
  const clauses = text.split(/[，。；！？,;!?\n]+/).map((clause) => clause.trim()).filter(Boolean);
  return clauses.flatMap((clause, index) => ([...terms].some((term) => clause.includes(term))
    ? [clause.length <= 6 ? `${clause}${clauses[index + 1] ?? ""}` : clause]
    : []));
}

/** 单独看这一句原话，够不够说明「谈过」。 */
function onlyAnnounces(item, text) {
  if (READS_AGENDA.test(text)) return true;
  const about = clausesAbout(item, text);
  return about.length ? about.every((clause) => ANNOUNCED.test(clause)) : ANNOUNCED.test(text) && text.length < 30;
}

/**
 * 模型返回 → 议程进展。
 * @param {string[]} items agendaToCheck 的结果
 * @param {unknown} answers 模型返回的 agenda 数组
 * @param {Array<{ id: string, label: string, raw: string, timeMs: number|null, pageId?: string }>} lines 本次发出去的发言
 * @param {{ previous?: object[], partial?: boolean }} [options] partial：只发了部分转写，此时进展只进不退
 */
export function resolveAgenda(items, answers, lines, { previous = [], partial = false } = {}) {
  const byLabel = new Map(lines.filter((line) => !line.pageId).map((line) => [line.label, line]));
  const known = new Map((Array.isArray(previous) ? previous : []).map((entry) => [entry?.text, entry]));
  const picked = new Map();
  for (const answer of Array.isArray(answers) ? answers : []) {
    const index = Number(answer?.index);
    const line = byLabel.get(clean(String(answer?.evidenceSegmentId ?? "")).replace(/^\[|\]$/g, "").split(/[\s,，]/)[0].replace(/^(?=\d)/, "S"));
    if (line && ["discussed", "settled"].includes(answer?.status) && !picked.has(index)) picked.set(index, { line, status: answer.status });
  }
  const uses = new Map();
  for (const { line } of picked.values()) uses.set(line, (uses.get(line) ?? 0) + 1);
  const recited = (line) => (uses.get(line) >= 2 && LOOKS_LIKE_LIST.test(line.raw) || uses.get(line) >= 3) && !WRAPS_UP.test(line.raw);
  return items.map((text, position) => {
    const answer = picked.get(position + 1);
    const before = known.get(text);
    const entry = !answer || recited(answer.line) || onlyAnnounces(text, answer.line.raw)
      ? { text, status: "pending" }
      : {
          text,
          status: answer.status === "settled" && POSTPONED.test(answer.line.raw) ? "discussed" : answer.status,
          evidenceSegmentId: answer.line.id,
          ...(answer.line.timeMs === null ? {} : { atMs: answer.line.timeMs })
        };
    return partial && before && RANK[before.status] > RANK[entry.status] ? before : entry;
  });
}
