/** 纪要条目的出处：同一套编号既可能是一段发言，也可能是一页画面（page: 开头）。 */
import { useMemo } from "react";
import type { TranscriptSegment } from "../types";
import { useMeetingStore } from "../store/meetingStore";
import { useMeetingPages } from "../store/pagesStore";
import { pageEvidenceId } from "../../shared/meeting-pages.mjs";

export interface EvidenceSource {
  /** 只知道时间、不知道是哪一段时没有。 */
  id?: string;
  ms: number;
}

/** 返回查找函数：给一个或几个编号，取时间最早的那处；对不上的编号返回空，不显示标签。 */
export function useEvidence(transcript: TranscriptSegment[]) {
  const pages = useMeetingPages(useMeetingStore((state) => state.selectedId) ?? undefined);
  return useMemo(() => {
    const index = new Map<string, EvidenceSource>();
    for (const segment of transcript) if (segment.status === "final") index.set(segment.id, { id: segment.id, ms: segment.startMs });
    for (const page of pages) index.set(pageEvidenceId(page.id), { id: pageEvidenceId(page.id), ms: page.startMs });
    return (ids: string | string[] | undefined): EvidenceSource | undefined => (Array.isArray(ids) ? ids : [ids])
      .flatMap((id) => (id && index.get(id)) || [])
      .sort((left, right) => left.ms - right.ms)[0];
  }, [transcript, pages]);
}
