/**
 * 模拟用户在第一场会议里的修改，用来评测词汇记忆（run.mjs 的 learned 阶段）。
 *
 * 假设一个认真的用户：只把认错的术语逐个改对，别的字不动。每改一处就走一遍应用里的
 * 同一套学习规则（改前改后比对 → 判断值不值得记 → 攒够次数生效），所以这里量的是
 * 「规则实际能学到什么」，而不是「把正确答案直接告诉引擎」。
 */
import { alignTokens, joinTokens, tokenizeForEval } from "../../electron/services/asr-eval.mjs";
import { applyObservations, extractCorrectionPairs, qualifyCorrection, vocabularyToGlossary } from "../../electron/services/vocabulary-learning.mjs";

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 找出每个术语在识别结果里被认成了什么（认对的、整个漏掉的不算）。 */
function misheardTerms(reference, hypothesis, terms) {
  const ref = tokenizeForEval(reference);
  const alignment = alignTokens(ref, tokenizeForEval(hypothesis));
  // 每个参考单元对应到对齐路径上的哪一步。
  const stepOfRef = [];
  alignment.forEach((step, index) => { if (step.ref !== undefined) stepOfRef.push(index); });
  const found = [];
  for (const term of terms) {
    const termTokens = tokenizeForEval(term);
    for (let start = 0; start + termTokens.length <= ref.length; start += 1) {
      if (!termTokens.every((token, offset) => ref[start + offset] === token)) continue;
      let from = stepOfRef[start];
      let to = stepOfRef[start + termTokens.length - 1];
      if (alignment.slice(from, to + 1).every((step) => step.op === "match")) continue;
      // 紧挨着多出来的字也是这次误听的一部分（WebRTC 被认成「万维网 RTC」），用户会一起改掉。
      while (from > 0 && alignment[from - 1].op === "ins") from -= 1;
      while (to + 1 < alignment.length && alignment[to + 1].op === "ins") to += 1;
      const steps = alignment.slice(from, to + 1);
      const wrong = joinTokens(steps.filter((step) => step.hyp !== undefined).map((step) => step.hyp));
      if (wrong) found.push({ term, wrong, tokens: steps.filter((step) => step.hyp !== undefined).map((step) => step.hyp) });
    }
  }
  return found;
}

/**
 * @param {Array<{ reference: string, hypothesis: string, terms: string[] }>} meetings 同一主题下已经开过的会
 * @returns {{ glossary: string[], corrections: number }} 学到的词（术语表写法）与模拟的修改次数
 */
export function learnFromMeetings(meetings) {
  let entries = [];
  let corrections = 0;
  for (const meeting of meetings) {
    // 同一种误听在一场会里出现多次时，逐处往后找，不要把同一处改两遍。
    const searchFrom = new Map();
    for (const { term, wrong, tokens } of misheardTerms(meeting.reference, meeting.hypothesis, meeting.terms)) {
      corrections += 1;
      // 在原始识别文本里找到这一处并改对，再交给应用里的比对逻辑；找不到（归一化改了写法）时直接给词对。
      const pattern = new RegExp(tokens.map(escapeRegExp).join("\\s*"), "gi");
      pattern.lastIndex = searchFrom.get(pattern.source) ?? 0;
      const match = pattern.exec(meeting.hypothesis);
      if (match) searchFrom.set(pattern.source, match.index + match[0].length);
      const pairs = match
        ? extractCorrectionPairs(meeting.hypothesis, `${meeting.hypothesis.slice(0, match.index)}${term}${meeting.hypothesis.slice(match.index + match[0].length)}`)
        : [{ wrong, right: term }];
      const observations = pairs.map(qualifyCorrection).filter(Boolean);
      entries = applyObservations(entries, observations).entries;
    }
  }
  return { glossary: vocabularyToGlossary(entries), corrections };
}
