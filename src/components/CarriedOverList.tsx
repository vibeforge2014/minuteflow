/**
 * 纪要里的「上次遗留」：同主题上一场会议没做完的事，在这一场有没有下文。
 * 状态由核对得出，只有用户点「标为完成」才会写回上一场会议。
 */
import { ArrowCounterClockwise, Check } from "@phosphor-icons/react";
import { carriedOverLabel } from "../../shared/carried-over.mjs";
import { useEvidence } from "../hooks/useEvidence";
import type { CarriedOverItem, TranscriptSegment } from "../types";
import { MinutesSource, type MinutesSourceJump } from "./MinutesSections";

export function CarriedOverList({ items, transcript, onJump, onResolve }: {
  items: CarriedOverItem[];
  transcript: TranscriptSegment[];
  onJump: MinutesSourceJump;
  onResolve(item: CarriedOverItem, resolved: boolean): void;
}) {
  const evidence = useEvidence(transcript);
  return (
    <ul className="carried-over">
      {items.map((item) => {
        const details = [item.kind === "question" ? "未决问题" : item.owner, item.dueDate].filter(Boolean).join(" · ");
        return (
          <li key={item.id} data-status={item.resolved ? "done" : item.status}>
            <span className="carried-over__status">{carriedOverLabel(item)}</span>
            <div className="carried-over__body">
              <p>{item.text}</p>
              {details && <small>{details}</small>}
            </div>
            <MinutesSource source={evidence(item.evidenceSegmentId)} statement={item.text} onJump={onJump} />
            <button
              className="text-button carried-over__resolve"
              aria-label={item.resolved ? `撤销「${item.text}」的完成标记` : `把「${item.text}」标为完成`}
              onClick={() => onResolve(item, !item.resolved)}
            >
              {item.resolved ? <><ArrowCounterClockwise size={13} />撤销</> : <><Check size={13} />标为完成</>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
