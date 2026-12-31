/** 纪要评测与问答评测共用：读模型配置、把台词变成应用里同样结构的转写。 */

export const log = (line = "") => process.stdout.write(`${line}\n`);
export const percent = (value) => (value == null ? "   —  " : `${(value * 100).toFixed(1).padStart(5)}%`);

/** 每句话按语速估一个时长，生成与应用里同样结构的转写段落。 */
export function toTranscript(lines) {
  let cursor = 0;
  return lines.map(([speaker, text], index) => {
    const startMs = cursor;
    cursor += Math.max(1_500, String(text).length * 220) + 400;
    const speakerName = /^[A-Z]$/.test(speaker) ? `发言人 ${speaker}` : speaker;
    return { id: `seg-${index + 1}`, startMs, endMs: cursor - 400, speakerId: speaker, speakerName, text, status: "final" };
  });
}

/** 评测用的模型：只从环境变量读，密钥不落盘、不进报告。 */
export function evalProfile(name, contextTokensArg) {
  const baseUrl = process.env.MF_EVAL_LLM_BASE_URL;
  if (!baseUrl) throw new Error(`${name}需要 MF_EVAL_LLM_BASE_URL、MF_EVAL_LLM_API_KEY、MF_EVAL_LLM_MODEL（与转写评测的 AI 校对阶段相同）。`);
  const contextTokens = Number(contextTokensArg);
  return {
    apiKey: process.env.MF_EVAL_LLM_API_KEY ?? "",
    profile: {
      baseUrl,
      model: process.env.MF_EVAL_LLM_MODEL ?? "",
      ...(process.env.MF_EVAL_LLM_TRANSPORT ? { transport: process.env.MF_EVAL_LLM_TRANSPORT } : {}),
      options: {
        ...(process.env.MF_EVAL_LLM_FLAVOR ? { apiFlavor: process.env.MF_EVAL_LLM_FLAVOR } : {}),
        ...(Number.isFinite(contextTokens) && contextTokens > 0 ? { contextTokens } : {})
      }
    }
  };
}

/** 最多同时跑 limit 个；work 自己处理错误，抛出的会让整体失败。 */
export async function inParallel(items, limit, work) {
  const pending = [...items];
  await Promise.all(Array.from({ length: Math.max(1, limit) }, async () => {
    for (let item = pending.shift(); item !== undefined; item = pending.shift()) await work(item);
  }));
}
