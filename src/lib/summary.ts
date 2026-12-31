/**
 * 纪要合并工具：把 AI 生成的新版纪要合入当前纪要时，保留用户手动锁定（manualLocks）的内容。
 *
 * 所属层：渲染层纯工具函数（会议纪要合并策略）。
 * 主要导出：lockSummaryField、unlockSummaryField、mergeSummaryRevision。
 */
import type { MeetingSummary } from "../types";
import { mergeAgenda } from "../../shared/agenda.mjs";
import { mergeCarriedOver } from "../../shared/carried-over.mjs";
import { dropAnswered, placeLocked, placeLockedActions } from "../../shared/locked-items.mjs";
import { mergePageEvidence } from "../../shared/meeting-pages.mjs";
import { mergeItemEvidence } from "../../shared/minutes-structure.mjs";

// 支持逐条锁定（manualLocks 以 `${key}:${index}` 寻址）的列表型字段。
const listKeys = ["keyPoints", "decisions", "openQuestions", "risks", "nextSteps"] as const;
export type SummaryListKey = typeof listKeys[number];

/**
 * 与 keyPoints 平行的附属数组（证据时间/要点标题）按同一套锁定语义重建：
 * 基底取 incoming，锁定的行沿用 current 的对应值（越界补到尾部）；
 * 两边都没有该数组时返回 undefined，不写入空数组。
 */
function mirrorKeyPointField<T>(
  current: readonly (T | null)[] | undefined,
  incoming: readonly (T | null)[] | undefined,
  locks: Set<string>
): (T | null)[] | undefined {
  if (!current && !incoming) return undefined;
  const next: (T | null)[] = (incoming ?? []).map((value) => value ?? null);
  (current ?? []).forEach((value, index) => {
    if (!locks.has(`keyPoints:${index}`)) return;
    const kept = value ?? null;
    if (index < next.length) next[index] = kept;
    else next.push(kept);
  });
  return next;
}

/** 把某个纪要字段加入手动锁定集合（Set 去重），锁定后 AI 重算不会覆盖它。 */
export function lockSummaryField(summary: MeetingSummary, key: string) {
  return {
    ...summary,
    manualLocks: Array.from(new Set([...(summary.manualLocks ?? []), key]))
  };
}

/** 解除一个手动锁定（再次点击锁定标记时调用），该条目恢复由 AI 更新。 */
export function unlockSummaryField(summary: MeetingSummary, key: string) {
  return {
    ...summary,
    manualLocks: (summary.manualLocks ?? []).filter((item) => item !== key)
  };
}

/** 切换锁定状态：已锁定则解锁，未锁定则锁定。 */
export function toggleSummaryLock(summary: MeetingSummary, key: string) {
  return (summary.manualLocks ?? []).includes(key)
    ? unlockSummaryField(summary, key)
    : lockSummaryField(summary, key);
}

/**
 * 删除列表型字段的一行（如手动移除一条关键结论）：
 * - 该行的锁随之移除，其后同字段的锁索引左移一位，避免锁落到错误的行上；
 * - keyPoints 的证据时间数组同步切掉同位元素，保持与文本逐位对齐。
 */
export function removeSummaryListItem(summary: MeetingSummary, key: SummaryListKey, removeIndex: number): MeetingSummary {
  const prefix = `${key}:`;
  const manualLocks = (summary.manualLocks ?? []).flatMap((lock) => {
    if (!lock.startsWith(prefix)) return [lock];
    const index = Number(lock.slice(prefix.length));
    if (!Number.isInteger(index)) return [lock];
    if (index === removeIndex) return [];
    if (index > removeIndex) return [`${prefix}${index - 1}`];
    return [lock];
  });
  const next: MeetingSummary = {
    ...summary,
    [key]: summary[key].filter((_, index) => index !== removeIndex),
    manualLocks,
    stale: false
  };
  if (key === "keyPoints") {
    if (Array.isArray(summary.keyPointTimes)) {
      next.keyPointTimes = summary.keyPointTimes.filter((_, index) => index !== removeIndex);
    }
    if (Array.isArray(summary.keyPointHeadlines)) {
      next.keyPointHeadlines = summary.keyPointHeadlines.filter((_, index) => index !== removeIndex);
    }
  }
  return next;
}

/**
 * 把 AI 返回的新纪要（incoming）合入当前纪要（current）：
 * - "topics" 整体锁定时沿用 current 的主题列表（其余情况取 incoming）；
 * - 列表字段以 incoming 为主，但被 `key:index` 锁定的条目沿用 current 的原文；
 * - 行动项：被 `action:<id>` 锁定的条目优先保留（AI 结果里同 id 或说的是同一件事的原位替换，
 *   没有的补回到末尾），其余取 incoming；
 * - 合并结果清除 stale 标记。
 */
export function mergeSummaryRevision(
  current: MeetingSummary,
  incoming: MeetingSummary
): MeetingSummary {
  const locks = new Set(current.manualLocks ?? []);
  const merged: MeetingSummary = {
    ...incoming,
    manualLocks: [...locks],
    stale: false,
    visualSummary: incoming.visualSummary
      ?? (current.visualSummary ? { ...current.visualSummary, stale: true } : undefined)
  };

  // 主题整列表锁定：AI 不得整体改写讨论主题。
  merged.topics = locks.has("topics")
    ? current.topics.filter((value) => typeof value === "string")
    : (incoming.topics ?? []).filter((value) => typeof value === "string");

  for (const key of listKeys) {
    // 防御式过滤：剔除 AI 返回中的非字符串脏数据。
    const next = (incoming[key] ?? []).filter((value) => typeof value === "string");
    const isLocked = (index: number) => locks.has(`${key}:${index}`);
    if (key === "keyPoints") {
      // 关键结论有逐位对齐的时间和标题：按索引回填，AI 改动该位置时以用户版本为准，列表变短时补到尾部。
      current[key].forEach((value, index) => {
        if (!isLocked(index)) return;
        if (index < next.length) next[index] = value;
        else next.push(value);
      });
      merged[key] = next;
      continue;
    }
    const placed = placeLocked(current[key], key === "openQuestions" ? dropAnswered(next, current.dismissed) : next, isLocked);
    merged[key] = placed.items;
    // 位置可能变了，锁跟着条目走。
    merged.manualLocks = [
      ...(merged.manualLocks ?? []).filter((lock) => !lock.startsWith(`${key}:`)),
      ...placed.locked.map((index) => `${key}:${index}`)
    ];
  }
  if (current.dismissed?.length) merged.dismissed = current.dismissed;

  // keyPointTimes / keyPointHeadlines 与 keyPoints 平行重建：锁定的行沿用 current
  // 的附属值，其余取 incoming；两边都没有（旧数据）时不写入，避免全 null 噪音。
  const mirroredTimes = mirrorKeyPointField(current.keyPointTimes, incoming.keyPointTimes, locks);
  if (mirroredTimes) merged.keyPointTimes = mirroredTimes;
  const mirroredHeadlines = mirrorKeyPointField(current.keyPointHeadlines, incoming.keyPointHeadlines, locks);
  if (mirroredHeadlines) merged.keyPointHeadlines = mirroredHeadlines;

  // 决策与未决问题的证据按文本寻址：锁定保留的旧条目沿用旧证据，已不存在的不留残余。
  delete merged.decisionEvidence;
  delete merged.questionEvidence;
  Object.assign(merged, mergeItemEvidence(current, incoming, merged), mergeAgenda(current, incoming));
  const pageEvidence = mergePageEvidence(current, incoming, merged);
  if (pageEvidence) merged.pageEvidence = pageEvidence;
  else delete merged.pageEvidence;
  Object.assign(merged, mergeCarriedOver(current, incoming));

  merged.actionItems = placeLockedActions(current.actionItems, incoming.actionItems, (item) => locks.has(`action:${item.id}`));
  return merged;
}

/** 判断一份纪要是否包含实质内容（避免后台转写分块推送的空纪要覆盖内存里的阶段性 AI 纪要）。 */
export function hasSummaryContent(summary?: MeetingSummary): boolean {
  if (!summary) return false;
  return Boolean(summary.overview?.trim() || summary.discussionSections?.length)
    || summary.keyPoints.length > 0
    || summary.decisions.length > 0
    || summary.actionItems.length > 0
    || summary.openQuestions.length > 0
    || summary.risks.length > 0
    || summary.nextSteps.length > 0;
}

/** 决定合并后台导入快照时应保留本地纪要还是采纳后台纪要。 */
export function resolveImportedSummaryMerge(
  current: MeetingSummary,
  incoming: MeetingSummary,
  titleChanged: boolean
): MeetingSummary {
  const currentHas = hasSummaryContent(current);
  const incomingHas = hasSummaryContent(incoming);
  // 后台每完成一个转写块或说话人校准都会推送 meeting 快照，但其中的 summary 可能还是库里
  // 尚未落盘的旧空壳或较早版本；绝不能让空壳/旧版覆盖内存里刚生成的阶段性 AI 纪要。
  const incomingIsOlder = Boolean(
    currentHas
    && incomingHas
    && current.updatedAt
    && (!incoming.updatedAt || incoming.updatedAt < current.updatedAt)
  );
  if ((currentHas && !incomingHas) || incomingIsOlder) {
    return {
      ...current,
      stale: Boolean(current.stale || incoming.stale || titleChanged)
    };
  }
  return {
    ...mergeSummaryRevision(current, incoming),
    stale: incoming.stale || (titleChanged && Boolean(incoming.updatedAt))
  };
}
