/**
 * 「3 项没定」：散会前看一眼还差什么。挂在录音条「结束」旁边，不拦结束，也不弹确认。
 * 每条可以当场填上、标为不需要，或跳到原话；没有遗漏时整个按钮不出现。
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, X } from "@phosphor-icons/react";
import type { Meeting } from "../types";
import { useEvidence } from "../hooks/useEvidence";
import { useLiveRevisions } from "../hooks/useLiveRevisions";
import { formatTranscriptTime } from "../lib/format";
import { revealFrom } from "../lib/motion";
import { concludeOpenItem, dismissOpenItem, fillActionItem, nameClaimant } from "../lib/open-items";
import { openItems, type OpenItem } from "../../shared/open-items.mjs";
import { isNamedSpeaker, UNSURE_SPEAKER } from "../../shared/speakers.mjs";
import { liveSpeakersStore } from "../store/liveSpeakers";
import { MinutesSource, type MinutesSourceJump } from "./MinutesSections";
import { RollingNumber } from "./RollingNumber";

interface OpenItemsProps {
  meeting: Meeting;
  /** 正在更新纪要。 */
  busy: boolean;
  /** 打开列表时把还没算进去的内容补上。 */
  onRefresh(): void;
  onChange(id: string, updater: (meeting: Meeting) => Meeting): void;
  onJumpToSource: MinutesSourceJump;
}

/** 清零后留一小会儿「都定了」，再自己收起。 */
const CLEARED_MS = 1_400;

export function OpenItems({ meeting, busy, onRefresh, onChange, onJumpToSource }: OpenItemsProps) {
  const items = openItems(meeting);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    // 先让正在填的那一格生效，再收起。
    if (panelRef.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    if (panelRef.current && buttonRef.current) void revealFrom(panelRef.current, buttonRef.current, true).then(() => setOpen(false));
    else setOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (!open || !panelRef.current || !buttonRef.current) return;
    void revealFrom(panelRef.current, buttonRef.current);
    panelRef.current.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      buttonRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [close, open]);

  const cleared = open && !items.length && !busy;
  useEffect(() => {
    if (!cleared) return;
    const timer = window.setTimeout(close, CLEARED_MS);
    return () => window.clearTimeout(timer);
  }, [cleared, close]);

  if (!items.length && !open) return null;
  const { summary } = meeting;
  const throughMs = summary.sourceThroughMs ?? 0;
  const behind = meeting.transcript.some((segment) => segment.status === "final" && segment.endMs > throughMs);

  return (
    <div className="open-items" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="open-items__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={items.length ? `还有 ${items.length} 项没定` : "都定了"}
        title={items.length ? `${items.length} 项没定` : undefined}
        onClick={() => {
          if (open) return close();
          setOpen(true);
          if (behind && !busy) onRefresh();
        }}
      >
        {items.length ? <><RollingNumber value={items.length} /><span className="open-items__unit">项没定</span></> : <Check size={14} weight="bold" />}
      </button>
      {open && (
        <div className="open-items__panel" ref={panelRef} role="dialog" aria-label="还没定的事" tabIndex={-1}>
          <header>
            <strong>{items.length ? "还没定的事" : "都定了"}</strong>
            <small role="status">{busy ? "正在算入最新内容…" : `算到 ${formatTranscriptTime(throughMs)}`}</small>
          </header>
          {items.length > 0 && <OpenItemList
            meeting={meeting}
            items={items}
            onChange={(updater) => onChange(meeting.id, (current) => ({ ...current, summary: updater(current.summary) }))}
            onName={(item, name) => {
              onChange(meeting.id, (current) => nameClaimant(current, item, name));
              // 之后的话也用这个名字；记不记声音，在颜色带或转写里另外选。
              if (item.claimedBy && item.claimedBy !== UNSURE_SPEAKER.speakerId) liveSpeakersStore.rename(meeting.id, item.claimedBy, name.trim(), false);
            }}
            onJumpToSource={(...source) => { close(); onJumpToSource(...source); }}
          />}
        </div>
      )}
    </div>
  );
}

const LABELS = { agenda: "没谈到", question: "没回答" };

function OpenItemList({ meeting, items, onChange, onName, onJumpToSource }: {
  meeting: Meeting;
  items: OpenItem[];
  onChange(updater: (summary: Meeting["summary"]) => Meeting["summary"]): void;
  onName(item: OpenItem, name: string): void;
  onJumpToSource: MinutesSourceJump;
}) {
  const evidence = useEvidence(meeting.transcript);
  // 模型每次都重写条目：借用实时总结认出的身份作键，更新到达时正在填的那一行不会被清空。
  const live = useLiveRevisions(meeting);
  const names = [...new Set([...meeting.participants, ...meeting.transcript.map((segment) => segment.speakerName)])]
    .filter((name) => name === "我" || isNamedSpeaker(name));
  const namesId = useId();
  const keyOf = (item: OpenItem) => (item.kind === "agenda" ? `agenda:${item.text}`
    : item.kind === "action" ? live.actionItems[item.index]?.id : live.openQuestions[item.index]?.id) ?? `${item.kind}:${item.text}`;
  /** 「发言人2 答应的」：有人认领了，差的只是名字。 */
  const claimantOf = (item: OpenItem) => (item.claimedBy === UNSURE_SPEAKER.speakerId ? "有人"
    : meeting.transcript.find((segment) => segment.speakerId === item.claimedBy)?.speakerName);
  const labelOf = (item: OpenItem) => {
    if (item.kind !== "action") return LABELS[item.kind];
    if (!item.missing.includes("owner")) return "没有期限";
    const claimant = claimantOf(item);
    return claimant ? `${claimant}答应的` : "没人认领";
  };
  return (
    <>
      <datalist id={namesId}>{names.map((name) => <option key={name} value={name} />)}</datalist>
      <ul>
        {items.map((item) => (
          <li key={keyOf(item)}>
            <div className="open-items__head">
              <small>{labelOf(item)}</small>
              <MinutesSource source={evidence(item.evidence)} statement={item.text} onJump={onJumpToSource} />
              <button type="button" className="icon-button" aria-label={`「${item.text}」不需要`} title="不需要"
                onClick={() => onChange((summary) => dismissOpenItem(summary, item))}><X size={13} /></button>
            </div>
            <p>{item.text}</p>
            {item.kind === "action" ? (
              <div className="open-items__fields">
                {item.missing.map((field) => {
                  const claimed = field === "owner" && Boolean(claimantOf(item));
                  return (
                    <Fill key={field} label={claimed ? "叫什么名字" : field === "owner" ? "负责人" : "期限"} list={field === "owner" ? namesId : undefined}
                      onFill={(value) => (claimed ? onName(item, value) : onChange((summary) => fillActionItem(summary, item, field, value)))} />
                  );
                })}
              </div>
            ) : (
              <Fill label="结论" onFill={(value) => onChange((summary) => concludeOpenItem(summary, item, value))} />
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** 填一格：回车或离开时生效，留空不动。 */
function Fill({ label, list, onFill }: { label: string; list?: string; onFill(value: string): void }) {
  const [value, setValue] = useState("");
  return (
    <input
      value={value}
      list={list}
      placeholder={label}
      aria-label={label}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => { if (value.trim()) onFill(value); }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          // 接着填下一格；离开这一格就会生效。
          const panel = event.currentTarget.closest<HTMLElement>(".open-items__panel");
          const inputs = [...(panel?.querySelectorAll("input") ?? [])];
          (inputs[inputs.indexOf(event.currentTarget) + 1] ?? panel)?.focus();
        }
        if (event.key === "Escape" && value) {
          event.stopPropagation();
          setValue("");
        }
      }}
    />
  );
}
