/**
 * 给要发出去的话换个说法。只改语气和长短，内容以本机从纪要拼出来的那份为准：
 * 改完在本机再核对一遍，多出来的数字和人名、改动过的原话都标出来。
 */
import { missingNumbers } from "../../shared/minutes-structure.mjs";
import { requestStructuredJson } from "./providers.mjs";
import { REPHRASE_SCHEMA } from "./summary-schemas.mjs";

const RULES = [
  "你在帮用户改写一段会后要发出去的话。只改语气、长短和排版，不改内容。",
  "1. 不增加原文没有的事情、数字、日期、人名和理由，也不漏掉原文里的任何一件事。",
  "2. 「想跟你确认」「还没定的」下面的事都还没定，改写后仍要写成询问，不能写成已经答应或已经定了。",
  "3. 「」里的会上原话照抄，一个字都不改；用户要求去掉原话时整句删掉。",
  "4. 输出可以直接发送的纯文本，不用 Markdown 标记，不解释改了什么。用原文的语言，除非用户要求换。"
].join("\n");

const quotes = (text) => [...text.matchAll(/「([^「」]+)」/g)].map(([, quote]) => quote);

/** 改写后多出来的数字和人名、对不上的原话，以及漏掉的数字。 */
export function checkRephrased(before, after, { instruction = "", people = [] } = {}) {
  const allowed = `${before}\n${instruction}`;
  return {
    added: [
      ...missingNumbers(after, allowed),
      ...people.filter((name) => name.length > 1 && after.includes(name) && !allowed.includes(name)),
      ...quotes(after).filter((quote) => !allowed.includes(quote)).map((quote) => `「${quote}」`)
    ],
    dropped: missingNumbers(before, `${after}\n${instruction}`)
  };
}

export async function rephraseFollowUp(profile, apiKey, { message, instruction, people = [], signal, requestJson = requestStructuredJson }) {
  const payload = await requestJson(profile, apiKey, {
    systemPrompt: "你是细心的中文编辑，只输出可解析的 JSON。",
    userPrompt: [RULES, `原文：\n${message}`, `用户的要求：${instruction}`, '只输出一个 JSON 对象：{"text":"改写后的全文"}'].join("\n\n"),
    temperature: 0.4,
    maxTokens: 4_000,
    effort: "low",
    schema: REPHRASE_SCHEMA,
    signal,
    label: "改写失败"
  });
  const text = typeof payload?.text === "string" ? payload.text.trim() : "";
  if (!text) throw new Error("模型没有返回改写后的内容，请重试或换用其他模型。");
  return { text: `${text}\n`, ...checkRephrased(message, text, { instruction, people }) };
}
