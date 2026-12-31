/**
 * 议程：一行一条。录音中左侧的勾显示谈到哪一步，也可以亲手勾；粘贴一段文字会自动分条。
 * 同主题上一场没做完的事列在下面，点一下加进来——只读本机数据，不用模型。
 */
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { Check, Plus } from "@phosphor-icons/react";
import type { AgendaEntry, Meeting } from "../types";
import { api } from "../lib/api";
import { useAgendaMotion } from "../hooks/useAgendaMotion";
import { useEvidence } from "../hooks/useEvidence";
import { AGENDA_LABELS, agendaProgress, renameAgendaItem, splitAgenda, toggleAgendaItem } from "../../shared/agenda.mjs";
import { MinutesSource, type MinutesSourceJump } from "./MinutesSections";

interface AgendaProps {
  meeting: Meeting;
  stage: "prepare" | "live" | "review";
  /** 刚点开「议程」：直接把光标放进输入框。 */
  startAdding?: boolean;
  onChange(meeting: Meeting): void;
  onJumpToSource: MinutesSourceJump;
}

export function Agenda({ meeting, stage, startAdding, onChange, onJumpToSource }: AgendaProps) {
  const { goals, summary } = meeting;
  const [draft, setDraft] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const focusRow = useRef<number | null>(null);
  const evidence = useEvidence(meeting.transcript);
  const setGoals = (next: string[]) => onChange({ ...meeting, goals: next });
  const entries = useMemo(() => agendaProgress(goals, summary.agenda), [goals, summary.agenda]);
  const motion = useAgendaMotion(entries, listRef, stage === "live");

  useEffect(() => {
    if (focusRow.current === null) return;
    listRef.current?.querySelectorAll<HTMLTextAreaElement>("li > textarea")[focusRow.current]?.focus();
    focusRow.current = null;
  }, [goals.length]);

  const add = (texts: string[], at = goals.length) => {
    const fresh = texts.filter((text) => text && !goals.includes(text));
    if (fresh.length) setGoals([...goals.slice(0, at), ...fresh, ...goals.slice(at)]);
  };
  const commit = () => {
    add([draft.trim()]);
    setDraft("");
  };
  /** 多行或带编号的文字分成几条；单独一句照常粘贴。 */
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>, at: number) => {
    const items = splitAgenda(event.clipboardData.getData("text"));
    if (items.length < 2) return;
    event.preventDefault();
    add(items, at);
  };
  const editRow = (event: KeyboardEvent<HTMLTextAreaElement>, index: number) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      focusRow.current = index + 1;
      if (index === goals.length - 1) listRef.current?.querySelector<HTMLTextAreaElement>(".agenda__add textarea")?.focus();
      else setGoals([...goals.slice(0, index + 1), "", ...goals.slice(index + 1)]);
    }
    if (event.key === "Backspace" && !goals[index]) {
      event.preventDefault();
      focusRow.current = Math.max(0, index - 1);
      setGoals(goals.filter((_, row) => row !== index));
    }
  };

  return (
    <div className="agenda">
      <ul ref={listRef} className="agenda__list" aria-label="议程">
        {entries.map((entry, index) => (
          <li key={index} data-status={motion(entry).status} data-landed={motion(entry).landed || undefined}>
            <AgendaMark
              entry={{ ...entry, status: motion(entry).status }}
              onToggle={stage === "live" && entry.text.trim()
                ? () => onChange({ ...meeting, summary: { ...summary, agenda: toggleAgendaItem(summary.agenda, entry.text) } })
                : undefined}
            />
            <textarea
              rows={1}
              value={entry.text}
              aria-label={`议程 ${index + 1}`}
              onChange={(event) => {
                const text = event.target.value.replace(/\n/g, " ");
                onChange({
                  ...meeting,
                  goals: goals.map((goal, row) => (row === index ? text : goal)),
                  summary: { ...summary, agenda: renameAgendaItem(summary.agenda, entry.text, text) }
                });
              }}
              onPaste={(event) => paste(event, index + 1)}
              onKeyDown={(event) => editRow(event, index)}
              onBlur={() => { if (!entry.text.trim()) setGoals(goals.filter((_, row) => row !== index)); }}
            />
            <MinutesSource
              source={evidence(entry.evidenceSegmentId) ?? (typeof entry.atMs === "number" ? { ms: entry.atMs } : undefined)}
              onJump={onJumpToSource}
            />
          </li>
        ))}
        <li className="agenda__add">
          <Plus size={13} aria-hidden="true" />
          <textarea
            rows={1}
            value={draft}
            placeholder="添加议程"
            autoFocus={startAdding}
            aria-label="添加议程"
            onChange={(event) => setDraft(event.target.value.replace(/\n/g, " "))}
            onPaste={(event) => paste(event, goals.length)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              commit();
            }}
          />
        </li>
      </ul>
      {stage !== "review" && <LastTime meeting={meeting} open={stage === "prepare"} onAdd={(text) => add([text])} />}
    </div>
  );
}

function AgendaMark({ entry, onToggle }: { entry: AgendaEntry; onToggle?(): void }) {
  const label = AGENDA_LABELS[entry.status];
  const mark = <span className="agenda__mark" aria-hidden="true">{entry.status === "settled" && <Check size={11} weight="bold" />}</span>;
  // 会前还没开始谈，会后「没谈到」可能只是最后几分钟没算进去：都只留一个圆点。
  if (!onToggle) {
    return entry.status === "pending"
      ? <span className="agenda__dot" aria-hidden="true" />
      : <span className="agenda__state" role="img" aria-label={label} title={label}>{mark}</span>;
  }
  return (
    <button
      type="button"
      role="checkbox"
      className="agenda__state"
      aria-checked={entry.status === "discussed" ? "mixed" : entry.status === "settled"}
      aria-label={`${entry.text}：${label}`}
      title={label}
      onClick={onToggle}
    >
      {mark}
    </button>
  );
}

/** 同主题上一场没做完的事。 */
function LastTime({ meeting, open, onAdd }: { meeting: Meeting; open: boolean; onAdd(text: string): void }) {
  const [last, setLast] = useState<Awaited<ReturnType<typeof api.meetings.openItems>>>(null);
  useEffect(() => {
    let current = true;
    setLast(null);
    if (meeting.topicId) {
      // 读不到只是少一个便利，不打扰用户。
      void api.meetings.openItems(meeting.id).then((result) => { if (current) setLast(result); }, () => undefined);
    }
    return () => { current = false; };
  }, [meeting.id, meeting.topicId]);
  const items = (last?.items ?? []).filter((item) => !meeting.goals.some((goal) => goal.includes(item.text)));
  if (!last || !items.length) return null;
  return (
    <details className="agenda__last" open={open || undefined}>
      <summary title={last.from.title}>上次没做完 <span>{items.length}</span></summary>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" aria-label={`把「${item.text}」加入议程`} onClick={() => onAdd(item.owner && item.owner !== "待确认" ? `${item.text}（${item.owner}）` : item.text)}>
              <Plus size={13} aria-hidden="true" />
              <span>{item.text}</span>
              {item.owner && item.owner !== "待确认" && <small>{item.owner}</small>}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
