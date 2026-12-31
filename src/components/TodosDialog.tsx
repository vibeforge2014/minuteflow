/**
 * 待办：所有会议里没做完的事，按人看；选一个人，就能写一段发给他的话。
 *
 * 要发的话由本机从纪要拼出来（shared/follow-ups.mjs），可以直接改。应用自己不发送：
 * 出口只有复制、邮件草稿和系统分享。「换个说法」才会用到模型，只发这段话本身。
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowUp, Check, CopySimple, EnvelopeSimple, PaperPlaneTilt, PencilSimpleLine, ShareNetwork, X } from "@phosphor-icons/react";
import type { ActionItem, Meeting } from "../types";
import { api } from "../lib/api";
import { formatTranscriptTime } from "../lib/format";
import { toggleActionItem } from "../lib/open-items";
import { speakerColor, speakerInitial } from "../lib/speaker-color";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import { messageForGroup, messageForPerson, messageSubject, peopleWithTodos, todosOf, type TodoEntry } from "../../shared/follow-ups.mjs";
import { pageIdFromEvidence } from "../../shared/meeting-pages.mjs";
import { questionEvidenceFor } from "../../shared/minutes-structure.mjs";
import { isUnspecified } from "../../shared/open-items.mjs";
import { RollingNumber } from "./RollingNumber";

/** 打开时看谁的、只看哪一场；compose 直接进到要发的话。 */
export interface TodosTarget {
  meetingId?: string;
  /** null 是全部，空字符串是没人认领的。 */
  person?: string | null;
  compose?: boolean;
}

/** 正在写给谁：一个人，或者一场会的所有人。 */
type Recipient = { person: string } | { group: string };

interface TodosDialogProps {
  target: TodosTarget | null;
  meetings: Meeting[];
  /** 「换个说法」用的模型名；没有配置时不显示这一行。 */
  modelName?: string;
  onClose(): void;
  onPatch(meetingId: string, updater: (meeting: Meeting) => Meeting): void;
  onOpenMeeting(meetingId: string): void;
  onJumpToSource(meetingId: string, ms: number, segmentId: string): void;
  onNotify(message: string): void;
  /** 返回 true 表示已授权；false 表示已弹出付费墙。 */
  onPremiumRequired(reason: string, resume: () => void): boolean;
}

const shortDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : `${date.getMonth() + 1}月${date.getDate()}日`;
};

export function TodosDialog({ target, meetings, modelName, onClose, onPatch, onOpenMeeting, onJumpToSource, onNotify, onPremiumRequired }: TodosDialogProps) {
  const open = target !== null;
  const { mounted, closing } = useExitPresence(open, 170);
  const [meetingId, setMeetingId] = useState<string>();
  const [person, setPerson] = useState<string | null>(null);
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  /** 这次打开以来打过勾的：留在原处，点一下就能撤回。 */
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const dialogRef = useDialogFocus<HTMLElement>(open, {
    onEscape: () => (recipient && !target?.compose ? setRecipient(null) : onClose()),
    initialFocus: ".todos__person.is-active, .follow-up__text"
  });

  useEffect(() => {
    if (!target) return;
    setMeetingId(target.meetingId);
    setPerson(target.person ?? null);
    setTicked(new Set());
    setRecipient(!target.compose ? null
      : target.person ? { person: target.person } : target.meetingId ? { group: target.meetingId } : null);
  }, [target]);

  const scoped = useMemo(() => (!mounted ? [] : meetingId ? meetings.filter((meeting) => meeting.id === meetingId) : meetings), [meetingId, meetings, mounted]);
  const people = useMemo(() => {
    const listed = peopleWithTodos(scoped);
    // 选中的人做完了最后一件，也先留在名单里。
    return person && !listed.some(({ name }) => name === person) ? [...listed, { name: person, count: 0 }] : listed;
  }, [person, scoped]);
  const colors = useMemo(() => {
    const found = new Map<string, string>([["我", speakerColor("me")]]);
    for (const { name } of people) {
      if (found.has(name)) continue;
      const said = scoped.flatMap((meeting) => meeting.transcript.find((segment) => segment.speakerName === name) ?? [])[0];
      found.set(name, speakerColor(said?.speakerId ?? name));
    }
    return found;
  }, [people, scoped]);
  const count = (entries: TodoEntry[]) => entries.reduce((total, { actions }) => total + actions.length, 0);
  const entries = useMemo(() => todosOf(scoped, person, ticked), [person, scoped, ticked]);
  const total = useMemo(() => count(todosOf(scoped)), [scoped]);
  const unclaimed = useMemo(() => count(todosOf(scoped, "")), [scoped]);

  if (!mounted) return null;

  const toggle = (meeting: Meeting, item: ActionItem) => {
    setTicked((current) => new Set(current).add(item.id));
    onPatch(meeting.id, (current) => ({ ...current, summary: toggleActionItem(current.summary, item.id) }));
  };
  const leave = (go: () => void) => { onClose(); go(); };
  const source = (meeting: Meeting, ids: (string | undefined)[], what: string) => {
    const segment = meeting.transcript.find((candidate) => ids.includes(candidate.id));
    const page = ids.find((id) => id && pageIdFromEvidence(id));
    if (!segment && page) {
      return <button type="button" className="todos__source" aria-label={`查看「${what}」出自的画面`} onClick={() => leave(() => onJumpToSource(meeting.id, 0, page))}>画面</button>;
    }
    return segment && (
      <button type="button" className="todos__source" aria-label={`查看「${what}」在 ${formatTranscriptTime(segment.startMs)} 的原话`} onClick={() => leave(() => onJumpToSource(meeting.id, segment.startMs, segment.id))}>
        {formatTranscriptTime(segment.startMs)}
      </button>
    );
  };
  const personRow = (key: string | null, label: string, value: number, avatar?: string) => (
    <button
      key={key ?? "all"}
      type="button"
      className={`todos__person ${person === key ? "is-active" : ""}`}
      aria-pressed={person === key}
      onClick={() => { setPerson(key); setRecipient(null); setTicked(new Set()); }}
    >
      {avatar && <i className="todos__avatar" style={{ "--person": `var(--speaker-${avatar})` } as React.CSSProperties} aria-hidden="true">{speakerInitial(label)}</i>}
      <span>{label}</span>
      <RollingNumber value={value} />
    </button>
  );
  const writable = person && person !== "我" && entries.some(({ actions, questions }) => questions.length || actions.some((item) => !item.done));

  return (
    <div className={`modal-backdrop ${closing ? "is-closing" : ""}`} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section ref={dialogRef} className="dialog todos" role="dialog" aria-modal="true" aria-labelledby="todos-title">
        <header className="todos__header">
          <h2 id="todos-title">待办</h2>
          {target?.meetingId && (
            <div className="minutes-segmented" role="group" aria-label="看哪些会议">
              {([[target.meetingId, "这场会"], [undefined, "全部会议"]] as const).map(([id, label]) => (
                <button key={label} type="button" aria-pressed={meetingId === id} className={meetingId === id ? "is-active" : ""} onClick={() => { setMeetingId(id); setRecipient(null); }}>{label}</button>
              ))}
            </div>
          )}
          {writable && !recipient && (
            <button key={person} type="button" className="button button--secondary button--small todos__write" onClick={() => setRecipient({ person })}>
              <PaperPlaneTilt size={14} />写给{person}
            </button>
          )}
          <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={17} /></button>
        </header>
        <div className="todos__body">
          <nav className="todos__people" aria-label="按人看">
            {personRow(null, "全部", total)}
            {people.map(({ name, count: value }) => personRow(name, name, value, colors.get(name)))}
            {unclaimed > 0 && personRow("", "没人认领", unclaimed)}
          </nav>
          {recipient ? (
            <FollowUpEditor
              key={JSON.stringify(recipient)}
              recipient={recipient}
              meetings={scoped}
              modelName={modelName}
              onBack={() => setRecipient(null)}
              onNotify={onNotify}
              onPremiumRequired={onPremiumRequired}
            />
          ) : (
            <div className="todos__list" key={`${person}-${meetingId}`}>
              {!entries.length && <p className="todos__empty">{person ? `${person}没有没做完的事` : "没有没做完的事"}</p>}
              {entries.map(({ meeting, actions, questions }) => (
                <section key={meeting.id} aria-label={meeting.title}>
                  <header>
                    <button type="button" className="todos__meeting" title="打开这场会议" onClick={() => leave(() => onOpenMeeting(meeting.id))}>{meeting.title}</button>
                    <time dateTime={meeting.scheduledAt}>{shortDate(meeting.scheduledAt)}</time>
                    {person === null && actions.some((item) => !item.done) && (
                      <button type="button" className="text-button" onClick={() => setRecipient({ group: meeting.id })}>写给大家</button>
                    )}
                  </header>
                  <ul>
                    {actions.map((item) => (
                      <li key={item.id} className={item.done ? "is-ticked" : ""}>
                        <button type="button" role="checkbox" aria-checked={item.done} aria-label={`${item.done ? "标记为未完成" : "标记为已完成"}：${item.title}`} className="todos__check" onClick={() => toggle(meeting, item)}>
                          {item.done && <Check size={11} weight="bold" />}
                        </button>
                        <p><span>{item.title}</span></p>
                        {person === null && <span title={item.owner} className={isUnspecified(item.owner) ? "is-missing" : ""}>{isUnspecified(item.owner) ? "没人认领" : item.owner}</span>}
                        <span title={item.dueDate} className={isUnspecified(item.dueDate) ? "is-missing" : ""}>{isUnspecified(item.dueDate) ? "没有期限" : item.dueDate}</span>
                        {source(meeting, item.evidenceSegmentIds ?? [], item.title)}
                      </li>
                    ))}
                    {questions.map((text) => (
                      <li key={text} className="is-question">
                        <i aria-hidden="true">?</i>
                        <p><span>{text}</span></p>
                        <span className="is-missing">还没回答</span>
                        {source(meeting, [questionEvidenceFor(meeting.summary, text)], text)}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

const TONES = ["更简短", "更客气", "写成英文"];

function FollowUpEditor({ recipient, meetings, modelName, onBack, onNotify, onPremiumRequired }: Pick<TodosDialogProps, "meetings" | "modelName" | "onNotify" | "onPremiumRequired"> & {
  recipient: Recipient;
  onBack(): void;
}) {
  const isGroup = "group" in recipient;
  const [quotes, setQuotes] = useState(!isGroup);
  /** 手改过或换过说法的内容；没有就跟着纪要走。 */
  const [draft, setDraft] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const entries = useMemo(() => ("group" in recipient
    ? todosOf(meetings.filter((meeting) => meeting.id === recipient.group))
    : todosOf(meetings, recipient.person)), [meetings, recipient]);
  const composed = useMemo(() => {
    if (!("group" in recipient)) return messageForPerson(entries, recipient.person, { quotes });
    return entries[0] ? messageForGroup(entries[0].meeting, { quotes }) : "";
  }, [entries, quotes, recipient]);
  const text = draft ?? composed;
  const edited = draft !== null && draft !== composed;

  const rephrase = async (request: string) => {
    const wanted = request.trim();
    if (!wanted || busy || !text.trim()) return;
    if (!onPremiumRequired("换个说法", () => void rephrase(wanted))) return;
    setBusy(true);
    setNotice("");
    try {
      const people = [...new Set(entries.flatMap(({ meeting }) => meeting.participants))];
      const result = await api.summary.rephrase({ message: text, instruction: wanted, people });
      if (!alive.current) return;
      setDraft(result.text);
      setInstruction("");
      setNotice([
        result.added.length ? `原文没有：${result.added.join("、")}` : "",
        result.dropped.length ? `少了：${result.dropped.join("、")}` : ""
      ].filter(Boolean).join("；"));
    } catch (error) {
      if (alive.current) setNotice(error instanceof Error ? error.message : "改写失败，请重试。");
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const run = (action: () => Promise<void>) => void action().catch((error) => onNotify(error instanceof Error ? error.message : "没有成功，请重试。"));

  return (
    <div className="follow-up">
      <header>
        <button type="button" className="text-button" onClick={onBack}><ArrowLeft size={14} />{isGroup ? "写给大家" : `写给${recipient.person}`}</button>
        {edited ? (
          <button type="button" className="text-button" disabled={busy} onClick={() => { setDraft(null); setNotice(""); }}>还原</button>
        ) : (
          <label><input type="checkbox" checked={quotes} onChange={(event) => { setQuotes(event.target.checked); setDraft(null); }} />带上原话</label>
        )}
      </header>
      <textarea
        className={`follow-up__text ${busy ? "is-busy" : ""}`}
        aria-label="要发的话"
        value={text}
        readOnly={busy}
        spellCheck={false}
        onChange={(event) => { setDraft(event.target.value); setNotice(""); }}
      />
      {notice && <p className="follow-up__notice" role="status">{notice}</p>}
      {modelName && (
        <form className="follow-up__rephrase" onSubmit={(event: FormEvent) => { event.preventDefault(); void rephrase(instruction); }}>
          <PencilSimpleLine size={15} aria-hidden="true" />
          <input value={instruction} maxLength={300} disabled={busy} aria-label="换个说法" placeholder="换个说法" onChange={(event) => setInstruction(event.target.value)} />
          {instruction.trim()
            ? <button type="submit" className="summary-edit-bar__send" disabled={busy} aria-label={`用 ${modelName} 改写`}><ArrowUp size={14} weight="bold" /></button>
            : TONES.map((tone) => <button key={tone} type="button" disabled={busy} onClick={() => void rephrase(tone)}>{tone}</button>)}
        </form>
      )}
      <footer>
        {modelName && <span>换说法时，这段话会发给 {modelName}</span>}
        {api.system.platform === "darwin" && (
          <button type="button" className="button button--secondary" disabled={!text.trim() || busy} onClick={() => run(() => api.system.shareText(text))}><ShareNetwork size={15} />分享</button>
        )}
        <button
          type="button"
          className="button button--secondary"
          disabled={!text.trim() || busy}
          onClick={() => run(async () => {
            const result = await api.system.composeMail({ subject: messageSubject(entries), body: text });
            if (result.copied) onNotify("内容较长，已复制，粘贴到邮件正文即可。");
          })}
        >
          <EnvelopeSimple size={15} />写邮件
        </button>
        <button type="button" className="button button--primary" disabled={!text.trim() || busy} onClick={() => run(async () => { await navigator.clipboard.writeText(text); setCopied(true); })}>
          {copied ? <Check size={15} weight="bold" /> : <CopySimple size={15} />}{copied ? "已复制" : "复制"}
        </button>
      </footer>
    </div>
  );
}
