/**
 * 纪要输入预算：一次请求能放进多少字的转写（纯函数，主进程与评测共用）。
 *
 * 分章提取再综合（map-reduce）会丢掉跨章的指代和结论演变，只该在模型装不下整场会议时使用。
 * 以前不分模型，超过 4,500 字就分章、超过 30,000 字就抽样；现在按模型的上下文窗口决定：
 * 装得下就整篇一次生成，装不下才分章，章的大小也随窗口放大。
 *
 * 窗口大小的来源，按优先级：
 *   1. 档案里显式填写的 options.contextTokens；
 *   2. Ollama：本机模型默认窗口很小，且经 OpenAI 兼容接口无法调大，按 8k 保守处理；
 *   3. 模型名里写明的窗口（moonshot-v1-32k、doubao-pro-128k）；
 *   4. 已知的大窗口模型家族；
 *   5. 其余按 32k。
 */

/** 没有任何线索时假定的上下文窗口（token）。 */
export const DEFAULT_CONTEXT_TOKENS = 32_000;
const OLLAMA_CONTEXT_TOKENS = 8_192;
/** 一个字（含行首的编号、时间、发言人）折合的 token 数，取偏保守的值。 */
const TOKENS_PER_CHAR = 1.3;
/** 预算下限：与旧的分章阈值一致，小窗口模型的行为不变。 */
export const MIN_SUMMARY_INPUT_CHARS = 4_500;
/** 预算上限：再长的会议也分章，避免单次请求过慢、输出触顶。 */
export const MAX_SUMMARY_INPUT_CHARS = 120_000;

/** 自上而下取第一个匹配。窗口达到 200k 就已超过 MAX_SUMMARY_INPUT_CHARS，更大的不再细分。 */
const KNOWN_CONTEXT_FAMILIES = [
  [/gemini|claude|gpt-(?:4\.1|[5-9]|latest)|kimi-k[2-9]|glm-(?:5\.[2-9]|[6-9])|minimax-m[3-9]|deepseek-(?:flash|pro|v[4-9])|doubao-seed-[2-9]/i, 200_000],
  [/gpt-4(?:o|-turbo)|\bo[134](?:-|$)|qwen-(?:plus|max|turbo|long|flash)|qwen[3-9]|glm-(?:4|5)|kimi|grok|minimax|abab/i, 128_000],
  [/deepseek/i, 64_000]
];

/** 模型档案对应的上下文窗口（token）。 */
export function summaryContextTokens(profile) {
  const configured = Number(profile?.options?.contextTokens);
  if (Number.isFinite(configured) && configured >= 2_000) return Math.floor(configured);
  if (profile?.transport === "ollama") return OLLAMA_CONTEXT_TOKENS;
  const model = String(profile?.model ?? "");
  const named = model.match(/(?:^|[^a-z0-9])(\d{1,4})k(?:$|[^a-z0-9])/i);
  if (named) return Number(named[1]) * 1_000;
  for (const [pattern, tokens] of KNOWN_CONTEXT_FAMILIES) {
    if (pattern.test(model)) return tokens;
  }
  return DEFAULT_CONTEXT_TOKENS;
}

/** 一次纪要请求可以放进的转写字数：窗口减去提示词与输出的余量。 */
export function summaryInputBudgetChars(profile) {
  const context = summaryContextTokens(profile);
  const reserve = Math.min(12_000, Math.floor(context / 2));
  const chars = Math.floor((context - reserve) / TOKENS_PER_CHAR);
  return Math.min(MAX_SUMMARY_INPUT_CHARS, Math.max(MIN_SUMMARY_INPUT_CHARS, chars));
}

/**
 * 问答一次能带的转写字数：同一个窗口预算，再减去纪要、笔记、历史问答等已占用的部分。
 * 小窗口模型至少留 2,000 字，否则连相关段落都放不下。
 */
export function chatTranscriptBudgetChars(profile, otherChars = 0) {
  return Math.max(2_000, summaryInputBudgetChars(profile) - Math.max(0, otherChars));
}

/** 必须分章时每章的目标与上限字数：窗口越大章越大，章数越少，跨章丢失越少。 */
export function summaryChapterChars(profile) {
  const budget = summaryInputBudgetChars(profile);
  const targetChars = Math.min(16_000, Math.max(4_200, Math.floor(budget / 2)));
  return { targetChars, maxChars: Math.floor(targetChars * 1.4) };
}
