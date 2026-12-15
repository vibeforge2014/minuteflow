/**
 * 词汇记忆（设置 → 热词库与自定义术语）：开关 + 按主题查看、删除已经记住的词。
 *
 * 词是从逐字稿里的修改学来的（改过两次的专名、全部替换、发言人改名），这里不提供手动添加——
 * 想手动维护的词属于上面的自定义术语。删除立即生效，不需要确认：同样的修改再做一次就会重新学到。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Info, X } from "@phosphor-icons/react";
import { api } from "../../lib/api";
import { useMeetingStore } from "../../store/meetingStore";
import type { VocabularyEntry } from "../../types";

interface VocabularyMemoryBlockProps {
  enabled: boolean;
  onToggle(next: boolean): void;
}

/** 未归类会议共用的那一份词汇在标签页里用的 key。 */
const UNFILED = "";
const HINT = "改过两次的专有名词、全部替换和给发言人改的名字会被记住，同一主题之后的会议自动按这个写法识别。只保存在这台电脑上。";

export function VocabularyMemoryBlock({ enabled, onToggle }: VocabularyMemoryBlockProps) {
  const topics = useMeetingStore((state) => state.topics);
  const [counts, setCounts] = useState<Array<{ topicId: string | null; count: number }>>([]);
  const [scope, setScope] = useState<string>(UNFILED);
  const [entries, setEntries] = useState<VocabularyEntry[]>([]);

  const refreshCounts = useCallback(() => {
    void api.vocabulary.counts().then(setCounts).catch(() => setCounts([]));
  }, []);
  useEffect(refreshCounts, [refreshCounts]);

  // 只列出有词的主题；主题被删后词汇已并入未归类，这里不会出现悬空项。
  const scopes = useMemo(() => {
    const names = new Map(topics.map((topic) => [topic.id, topic.name]));
    return counts
      .filter((item) => item.count > 0 && (item.topicId === null || names.has(item.topicId)))
      .map((item) => ({ key: item.topicId ?? UNFILED, label: item.topicId ? names.get(item.topicId)! : "未归类", count: item.count }))
      .sort((left, right) => Number(left.key === UNFILED) - Number(right.key === UNFILED) || left.label.localeCompare(right.label, "zh"));
  }, [counts, topics]);

  const activeScope = scopes.some((item) => item.key === scope) ? scope : scopes[0]?.key ?? UNFILED;
  useEffect(() => {
    if (!scopes.length) { setEntries([]); return; }
    let cancelled = false;
    void api.vocabulary.list(activeScope || null).then((list) => { if (!cancelled) setEntries(list); }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeScope, scopes.length]);

  // 同一个标准写法的多种误听并成一枚标签，删除时一起忘掉。
  const words = useMemo(() => {
    const byTerm = new Map<string, { term: string; wrongs: string[]; ids: string[] }>();
    for (const entry of entries) {
      const word = byTerm.get(entry.term) ?? { term: entry.term, wrongs: [], ids: [] };
      if (entry.wrong) word.wrongs.push(entry.wrong);
      word.ids.push(entry.id);
      byTerm.set(entry.term, word);
    }
    return [...byTerm.values()];
  }, [entries]);

  const forget = (ids: string[]) => {
    setEntries((previous) => previous.filter((entry) => !ids.includes(entry.id)));
    void api.vocabulary.forget(ids).finally(refreshCounts);
  };

  return (
    <div className="glossary-custom vocabulary-memory">
      <div className="glossary-custom__head">
        <div className="glossary-custom__title">
          <strong id="vocabulary-memory-title">词汇记忆</strong>
          <span className="vocabulary-memory__info" tabIndex={0} role="img" aria-label={HINT} title={HINT}><Info size={14} /></span>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="vocabulary-memory__switch"
          aria-labelledby="vocabulary-memory-title"
          checked={enabled}
          onChange={(event) => onToggle(event.target.checked)}
        />
      </div>
      {enabled && scopes.length > 0 && (
        <>
          {(scopes.length > 1 || scopes[0].key !== UNFILED) && (
            <div className="hotword-domain-preview__tabs vocabulary-memory__tabs" role="tablist" aria-label="按主题查看">
              {scopes.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={item.key === activeScope}
                  className={item.key === activeScope ? "is-active" : ""}
                  onClick={() => setScope(item.key)}
                >
                  {item.label}<small>{item.count}</small>
                </button>
              ))}
            </div>
          )}
          <div className="glossary-chips" role="list" aria-label="已记住的词汇">
            {words.map((word) => (
              <span className="glossary-chip" role="listitem" key={word.term}>
                <strong>{word.term}</strong>
                {word.wrongs.length > 0 && (
                  <small title={`遇到「${word.wrongs.join(" / ")}」自动改成「${word.term}」`}>← {word.wrongs.join(" / ")}</small>
                )}
                <button
                  type="button"
                  className="glossary-chip__remove"
                  aria-label={`忘掉 ${word.term}`}
                  onClick={() => forget(word.ids)}
                >
                  <X size={11} weight="bold" />
                </button>
              </span>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
