/** vocabulary:* IPC 通道（词汇记忆）。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import {
  countTopicVocabulary,
  forgetTopicVocabulary,
  listTopicVocabulary,
  meetingVocabularyContext,
  recordTopicVocabulary
} from "../database.mjs";
import { loadPreferences } from "../app/preferences.mjs";
import { normalizeGlossary } from "../services/transcription-prompt.mjs";
import { applyObservations, extractCorrectionPairs, qualifyCorrection } from "../services/vocabulary-learning.mjs";
import { trustedHandle } from "../app/guards.mjs";

/** 全部替换与发言人改名是用户明确表态，一次生效；其余要攒够次数。 */
const EXPLICIT_SOURCES = new Set(["replace-all", "speaker"]);

export function registerVocabularyIpc() {
  // 渲染层把一次修改原样交过来（改前改后的文字，或查找替换的两个词）；
  // 值不值得记、记到第几次生效都在主进程按同一套规则判断。只存本机数据库。
  trustedHandle("vocabulary:learn", async (_event, payload) => {
    const preferences = await loadPreferences();
    if (preferences.vocabularyLearning === false) return { learned: [] };
    const context = meetingVocabularyContext(payload.meetingId);
    if (!context) return { learned: [] };
    const pairs = payload.source === "edit"
      ? extractCorrectionPairs(payload.before ?? "", payload.after ?? "", {
          knownTerms: [...context.names, ...normalizeGlossary(preferences.glossary ?? [])]
        })
      : [{ wrong: payload.source === "speaker" ? "" : payload.wrong ?? "", right: payload.right ?? "" }];
    const observations = pairs.map(qualifyCorrection).filter(Boolean);
    const learned = recordTopicVocabulary(context.topicId, observations, applyObservations, {
      explicit: EXPLICIT_SOURCES.has(payload.source)
    });
    return { learned };
  });

  trustedHandle("vocabulary:list", (_event, topicId) => listTopicVocabulary(topicId || null));
  trustedHandle("vocabulary:counts", () => countTopicVocabulary());
  trustedHandle("vocabulary:forget", (_event, ids) => forgetTopicVocabulary(ids));
}
