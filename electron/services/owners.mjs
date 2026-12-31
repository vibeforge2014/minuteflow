/**
 * 谁答应的：模型写下的负责人，对照原话再查一遍（纯函数）。
 *
 * 负责人只有两种来源：自己答应下来的，或者原话里点了名的。两样都查不到就改回「待确认」，
 * 写错人比没写更糟。自己答应的那种同时记下是哪位发言人，之后改名，负责人跟着变。
 */
import { isUnspecified } from "../../shared/open-items.mjs";
import { isNamedSpeaker, UNSURE_SPEAKER } from "../../shared/speakers.mjs";
import { textSimilarity } from "../../shared/locked-items.mjs";
import { hanziToPinyin } from "./phonetic-hotwords.mjs";

const PENDING = "待确认";

/** 写进提示词的规则。没有名字的人也照抄行首的写法，由本机换成「待确认」并记住是谁，用户写上名字后负责人自动补上。 */
export const OWNER_RULE = "负责人只有两种来源：原话里点了名派给他的，或者说话的人自己答应下来的（「我来」「我负责」「这个我去办」「周五前给你」，或者被派到时回答「好，没问题」）。自己答应的，owner 照抄那一行行首的发言人，写着「发言人2」「我」「不确定」也照抄，并把那一行列进证据。「我想想」「我看看」「要不我来？」不算答应；只是提到、汇报或建议某件事的人不是负责人。两种都不是，owner 填「待确认」。";

const TIME = "(?:(?:这|下|本)?(?:周|星期|礼拜)[一二三四五六日天末]?|今天|明天|后天|今晚|明早|月底|月初|年底|(?:下|这|本)个?月|[\\d一二三四五六七八九十]+月[初底中]|[\\d一二三四五六七八九十]+(?:号|日|点|月|天|个?小时|分钟)|上午|中午|下午|晚上|下班|会后|回去)(?:之?[前内后]|以[前后]|左右|早上|上午|中午|下午|晚上)?";
const HELPER = `(?:来|去|会|可以|能|就|再|先|回头|待会儿?|一会儿?|等会儿?|等下|尽快|马上|稍后|争取|也|都|一起|亲自|自己|继续|开始|要|这边|那边|们组|们|${TIME})`;
const ACT = "(?:负责|跟进|整理|处理|搞定|办|安排|确认|落实|对接|提交|写|做|改(?!版|变|革)|修|出(?!来|现|差)|发(?!现|言|觉)|给|交(?!流)|补|查|约|催|排|更新|同步|准备|拉|订|画|测|部署|上线|通知|汇总|核对|算|定稿|完成|盯|联系|问(?!题)|跟(?=一下|吧|$)|找|拿|带|送|寄|买|报(?!价低|价高)|建(?!议)|搭|调|推(?!荐|测)|审|谈|签|收(?!到|入)|理(?!解|论)|列|弄|搬|打印|录|剪|翻译|校对|复核|统计|申请|跑|管)";
/** 自己答应下来。动词后面跟「了」「过」「的」是在说已经做的事。 */
const PROMISES = [
  /我们?(?:这边|自己)?来(?!说|讲|问|介绍|回答|不|晚|过|得|自|到|看看|想想|猜|吗|之前|的)/,
  new RegExp(`我(?:${HELPER}|把[^，。]{1,16}?|让[^，。]{1,12}?|跟[^，。]{1,8}?|和[^，。]{1,8}?|给[^，。]{1,8}?|在[^，。]{1,8}?)*${ACT}(?!了|过(?![去来])|的|不|错|好了|完了|完过)`),
  /我(?:这边|自己)?去(?!年|过|了|看|不|的|哪|想|开会)/,
  /(?:这|那)[^，。]{0,6}(?:归|算|交给|让|由)我|^(?:就)?(?:交给|包在|算|让|由)我/,
  /我(?:来)?(?:接|领|认领|包)(?:了|下|吧|$)/,
  new RegExp(`^(?:最晚|最迟|争取)?${TIME}[^，。你您他她]{0,6}(?:给|发|交)(?:给)?(?:你|您)`),
  /\bI(?:'ll| will|'m going to| am going to| can take)\b(?!\s+(?:think|see|try|not|consider))/i,
  /\bleave (?:it|that) to me\b/i
];
/** 听着像，其实没答应：犹豫、否定、假设、开场白。 */
const HEDGES = /我们?(?:再|先|得|要|还是|也|就|回头|来)*(?:想一?想|看一?看|看一下|考虑|琢磨|觉得|以为|建议|希望|怕|猜|不|没|别)|我(?:可能|大概|也许|未必|尽量)|(?:如果|要是|假如|除非|万一|要不|或者|难道|是不是|需不需要|用不用|要不要|能不能)[^，。]{0,6}我|我(?:就|先|再|来)?(?:提|说|讲|问|补充|插|确认)(?:一?[下句个点嘴]|两句|几句|$)|我(?:跟|给)(?:你|您|你们|大家|各位)(?:们)?(?:说|讲|介绍|汇报|看)|昨天|前天|上周|上个?月|刚才|刚刚|已经|(?:^|我们?)(?:这边)?之前|的时候/;
/** 被派到时的答应。 */
const ASSENT = /^(?:嗯+|哦|噢|那)?(?:好|行|可以|没问题|没事|收到|明白|成|中|ok|okay|sure)(?:的|嘞|啊|吧|呀|哒|,|，|$)/i;
/** 应一声就完了的短句才算；「明白，头部那家占我们……」是接着说别的。 */
const ASSENT_CHARS = 16;
const REQUEST = /(?:你|您)[^。]{0,16}(?:来|去|负责|跟|整理|处理|安排|确认|落实|写|做|改|修|出|发|给|交|补|查|约|催|更新|同步|准备|测|盯|联系|问)|(?:麻烦|辛苦|请|交给|派给|拜托)/;

const clauses = (text) => String(text ?? "").match(/[^，,。；;！!？?\n]+[，,。；;！!？?\n]?/g)?.map((clause) => clause.trim()).filter(Boolean) ?? [];
const isQuestion = (clause) => /[？?]$|(?:吗|么|呢)[，,。]?$/.test(clause);
const promises = (clause) => !isQuestion(clause) && !HEDGES.test(clause) && PROMISES.some((pattern) => pattern.test(clause.replace(/[，,。；;！!？?\s]+$/, "")));

/** 这一段里说话的人有没有自己答应下来。previous 是紧挨着的上一段，用来认「你来做」「好」。 */
export function takesItOn(segment, previous) {
  const parts = clauses(segment?.text);
  if (parts.some(promises)) return true;
  return Boolean(previous) && previous.speakerId !== segment.speakerId && String(segment.text).length <= ASSENT_CHARS && ASSENT.test(parts[0] ?? "")
    && !parts.some((clause) => HEDGES.test(clause)) && REQUEST.test(previous.text);
}

const isHanzi = (text) => /^\p{Script=Han}+$/u.test(text);
const flat = (text) => String(text ?? "").toLowerCase().replace(/\s+/g, "");

/** 语音识别常把名字写成同音字，会上也常叫「小王」「王总」「敏姐」。 */
function waysToSay(name) {
  const team = name.replace(/(?:小组|组|部门|部|团队|同事|那边|这边|方)$/, "");
  if (team.length > 1 && team !== name) return [team];
  if (!isHanzi(name) || name.length < 2 || name.length > 4) return [name];
  const surname = name[0];
  const given = name.slice(1);
  const last = name.at(-1);
  return [name, ...(given.length > 1 ? [given] : []), `小${surname}`, `老${surname}`, `小${last}`, `阿${last}`, `${last}${last}`,
    ...["姐", "哥"].flatMap((title) => [`${surname}${title}`, `${last}${title}`]),
    ...["总", "工", "老师", "经理", "主任", "老板"].map((title) => `${surname}${title}`)];
}

function soundsIn(name, text) {
  if (!isHanzi(name) || name.length < 2) return false;
  const wanted = [...name].map(hanziToPinyin);
  if (wanted.some((options) => !options.length)) return false;
  const chars = [...text];
  return chars.some((_, at) => wanted.every((options, index) => chars[at + index] && hanziToPinyin(chars[at + index]).some((sound) => options.includes(sound))));
}

function mentions(name, text) {
  const value = flat(text);
  return waysToSay(name).some((form) => value.includes(flat(form))) || soundsIn(name, value);
}

/** 点了他的名：那半句不能是别人自己答应的（「我去跟陈涛确认」里做事的不是陈涛）。 */
const assigns = (segment, name) => clauses(segment.text).some((clause) => mentions(name, clause) && !(segment.speakerName !== name && promises(clause)));

const NEARBY = 2;
/** 与上一版说的是同一件事。 */
const SAME_ACTION = 0.75;

/**
 * 逐条核对负责人。锁定的条目不在新一版里，不受影响。
 * @param {object[]} actionItems 证据已经换成段落 id 的行动项
 * @param {{ transcript: object[], previous?: object[], written?: string }} context
 *   previous 是上一版的行动项（已经核对过，说的是同一件事、同一个人就沿用）；written 是用户手写的内容和画面上的文字
 */
export function checkOwners(actionItems, { transcript, previous = [], written = "" }) {
  const spoken = transcript.filter((segment) => segment?.text?.trim() && segment.status !== "provisional");
  const at = new Map(spoken.map((segment, index) => [segment.id, index]));
  // 线上会议里「我」就是用本机的这个人；线下会议的「我」只是还没分清是谁。
  const online = spoken.some((segment) => segment.track === "system");
  const isKnown = (segment) => isNamedSpeaker(segment.speakerName) || (online && segment.speakerName === "我" && segment.track === "microphone");

  return actionItems.map(({ ownerSpeakerId: _, ...item }) => {
    const owner = item.owner?.trim() ?? "";
    const same = previous.find((other) => textSimilarity(other.title, item.title) >= SAME_ACTION);
    if (isUnspecified(owner) && owner !== UNSURE_SPEAKER.speakerName) {
      // 上一版听出是谁答应的、只是还没有名字：模型照着「待确认」抄，别把这条线索丢了。
      return same?.ownerSpeakerId && isUnspecified(same.owner) ? { ...item, ownerSpeakerId: same.ownerSpeakerId } : item;
    }
    const cited = [...new Set((item.evidenceSegmentIds ?? []).flatMap((id) => (at.has(id) ? [at.get(id)] : [])))];
    const around = [...new Set(cited.flatMap((index) => Array.from({ length: NEARBY * 2 + 1 }, (_, step) => index - NEARBY + step)))]
      .filter((index) => spoken[index])
      // 先看引用的那几段，再看前后。
      .sort((left, right) => Number(cited.includes(right)) - Number(cited.includes(left)) || left - right);
    const promised = around.filter((index) => takesItOn(spoken[index], spoken[index - 1])).map((index) => spoken[index]);

    const own = promised.find((segment) => segment.speakerName === owner);
    if (own) return { ...item, owner: isKnown(own) ? owner : PENDING, ownerSpeakerId: own.speakerId };
    if (!isNamedSpeaker(owner)) return { ...item, owner: PENDING };
    if (same?.owner === owner) return { ...item, ...(same.ownerSpeakerId ? { ownerSpeakerId: same.ownerSpeakerId } : {}) };

    const supported = (name) => mentions(name, written) || promised.some((segment) => segment.speakerName === name)
      || around.some((index) => assigns(spoken[index], name));
    if (supported(owner)) return item;
    // 「王敏、陈涛」逐个核对，留下查得到的。
    const several = owner.split(/[、，,/&]+|\s*[和与及]\s*/).map((name) => name.trim()).filter(Boolean);
    const kept = several.length > 1 ? several.filter(supported) : [];
    return { ...item, owner: kept.join("、") || PENDING };
  });
}
