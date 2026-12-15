/**
 * 词汇记忆 → 识别链路：把某个主题学到的词取成术语表写法（「标准 = 误听」），
 * 现场、导入、单段重识别、会后精修和 AI 校对都从这里拿。
 */
import { listTopicVocabulary } from "../database.mjs";
import { TOPIC_VOCABULARY_LIMIT, vocabularyToGlossary } from "../services/vocabulary-learning.mjs";

/**
 * @param {{ topicId?: string | null } | null | undefined} meeting 没有会议上下文时不带任何学到的词
 * @param {{ vocabularyLearning?: boolean } | null | undefined} preferences 关掉词汇记忆后既不学也不用
 */
export function learnedGlossaryForMeeting(meeting, preferences) {
  if (!meeting || preferences?.vocabularyLearning === false) return [];
  return vocabularyToGlossary(listTopicVocabulary(meeting.topicId ?? null).slice(0, TOPIC_VOCABULARY_LIMIT));
}
