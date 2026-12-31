import { useEffect, useRef } from "react";
import { UserCircle } from "@phosphor-icons/react";
import { arrangePreview, entryText, followsSegment, previewJoiner, type LivePreviewEntry } from "../lib/live-preview";
import { useLivePreviewEntries } from "../store/livePreview";
import type { TranscriptSegment } from "../types";

/** 一块的文字：站住的部分是正文色，刚站住的几个字由浅变深，尾巴保持浅色。 */
function PreviewEntryText({ entry }: { entry: LivePreviewEntry }) {
  const settled = useRef(0);
  const from = Math.min(settled.current, entry.stable.length);
  useEffect(() => { settled.current = entry.stable.length; }, [entry.stable]);
  return (
    <>
      {entry.stable.slice(0, from)}
      {from < entry.stable.length && <span className="live-preview__settling" key={entry.stable.length}>{entry.stable.slice(from)}</span>}
      {entry.tentative && <span className="live-preview__tentative">{entry.tentative}</span>}
    </>
  );
}

function PreviewRun({ entries, before }: { entries: LivePreviewEntry[]; before: string }) {
  let previous = before;
  return entries.map((entry) => {
    const text = entryText(entry);
    const joiner = previewJoiner(previous, text);
    previous = text;
    return <span key={entry.key}>{joiner}<PreviewEntryText entry={entry} /></span>;
  });
}

/** 接在最后一段定稿后面的预览。 */
export function LivePreviewInline({ meetingId, last }: { meetingId: string; last: TranscriptSegment }) {
  const { inline } = arrangePreview(useLivePreviewEntries(meetingId), last);
  return inline.length ? <PreviewRun entries={inline} before={last.text} /> : null;
}

/** 另起一段的预览。线上会议的麦克风一定是「我」，其他声音要等定稿才知道是谁。 */
export function LivePreviewParagraphs({ meetingId, last, online }: { meetingId: string; last?: TranscriptSegment; online: boolean }) {
  const { paragraphs } = arrangePreview(useLivePreviewEntries(meetingId), last);
  return paragraphs.map((entries, index) => {
    const continuation = index === 0 && last !== undefined && followsSegment(last, entries[0]);
    const mine = online && entries[0].track === "microphone";
    return (
      <article className={`transcript-item transcript-item--preview is-latest${continuation ? " is-continuation" : ""}${mine ? " transcript-item--speaker-blue" : ""}`} key={entries[0].key}>
        {!continuation && <div className="transcript-item__meta">
          {mine
            ? <span className="speaker-name speaker-name--blue"><span className="transcript-speaker-avatar" aria-hidden="true">我</span><span>我</span></span>
            : <span className="transcript-speaker-pending" role="img" aria-label="发言人待识别" title="发言人待识别"><UserCircle size={19} aria-hidden="true" /></span>}
          {!mine && <span className="live-preview__source">{entries[0].track === "system" ? "系统音频" : "麦克风"}</span>}
        </div>}
        <div className="transcript-bubble">
          <div className="transcript-bubble__content">
            <p className="transcript-copy"><PreviewRun entries={entries} before="" /></p>
          </div>
        </div>
      </article>
    );
  });
}
