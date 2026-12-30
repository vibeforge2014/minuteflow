/** 只检查模型刚返回的文字，不处理已保存的原文、人工修改或用户术语。 */
import { simplifyTranscriptResult } from "./chinese.mjs";

// 只匹配完整的片尾套话。单个「订阅」「广告」、网址及会议里讨论这些词的句子都保留。
const OUTROS = [
  /^(?:请|欢迎|记得|别忘了|请记得)?(?:大家|各位)?(?:不要忘了|不吝)?(?:点赞|订阅|转发|打赏|关注|收藏|分享|投币|一键三连)(?:(?:和|并|加|及|与|再)?(?:点赞|订阅|转发|打赏|关注|收藏|分享|投币|一键三连))+(?:支持)?(?:我的|我们的|本)?(?:频道|视频|节目|明镜与点点栏目|明镜和点点栏目)?$/,
  /^(?:请|欢迎|记得|别忘了|请记得)(?:大家)?(?:订阅|关注)(?:我的|我们的|本)(?:频道|视频|节目)(?:并开启小铃铛)?$/,
  /^(?:请|欢迎|立即|赶紧|赶快)?(?:添加|加|扫码添加|搜索|关注)(?:我的|我们的)?(?:微信号?|公众号|qq群|vx|wechat)[a-z0-9]{5,25}(?:即可|免费|立即|可免费)?(?:领取|获取|解锁)(?:免费|更多|海量|独家)?(?:福利|优惠券|红包|资源|资料|教程|礼包)$/,
  /^(?:感谢|谢谢)(?:您|你|大家|各位)?的?(?:收看|观看)(?:我们下期再见|下期再见)?$/,
  /^(?:中文|英文|中英双语)?字幕(?:由|提供者)?amaraorg(?:社区|社群)?(?:提供|制作)?$/,
  /^(?:thanksforwatching|thankyouforwatching)?(?:please|dontforgetto)?(?:likeand(?:shareand)?subscribe|subscribe(?:to(?:my|our|this|the)channel))(?:andhitthenotificationbell)?$/,
  /^(?:thanks|thankyou)forwatching(?:seeyounexttime)?$/,
  /^(?:subtitles|captions)(?:by|providedby)(?:the)?amaraorgcommunity$/
];

function isNoise(text) {
  const value = text.normalize("NFKC").toLowerCase().trim();
  if (/^[[(【](?:音乐|掌声|背景噪音|噪音|静音|silence|music|applause|blank_audio|no_speech)[\])】]$/u.test(value)) return true;
  const key = value.replace(/[\s\p{P}\p{S}\p{Cf}]/gu, "");
  if (!key) return true;
  if (key.length > 100) return false;
  const withoutThanks = key.replace(/^(?:感谢|谢谢)(?:您|你|大家|各位)?的?(?:收看|观看)/, "");
  return OUTROS.some((pattern) => pattern.test(key) || pattern.test(withoutThanks));
}

function cleanText(text) {
  if (isNoise(text)) return "";
  // 保留句子的原始标点及英文空格。域名里的点不是句号。
  const sentences = text.split(/(?<=[。！？!?；;\n])(?=[^。！？!?；;\n])|(?<=\.)(?=\s)/u);
  return sentences.filter((sentence) => !isNoise(sentence)).join("").trim();
}

export function filterTranscriptionResult(raw) {
  const result = simplifyTranscriptResult(raw);
  const text = cleanText(result.text);
  const segments = result.segments.map((segment) => ({ ...segment, text: cleanText(segment.text) }))
    .filter((segment) => segment.text);
  // 有些引擎把片尾拆成多个短语，另一些同时返回整块 text 和 segments。
  // 两个入口都清理，不能在空 segments 回退时把广告捞回来。
  const onlyNoise = result.segments.length > 0 && isNoise(result.segments.map((segment) => segment.text).join(""));
  const changed = segments.length !== result.segments.length
    || segments.some((segment, index) => segment.text !== result.segments[index].text.trim());
  if (!onlyNoise && !changed && text === result.text.trim()) return result;
  const kept = onlyNoise ? [] : segments;
  return {
    ...result,
    segments: kept,
    text: onlyNoise || changed ? kept.map((segment) => segment.text).join(" ") : text,
    // 原始 token 仍含被滤掉的字，退回按所保留的段落时间对齐。
    tokens: null, timestamps: null
  };
}
