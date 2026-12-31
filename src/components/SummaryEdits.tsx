/**
 * 「改一下」：顶部一行写要求，改动在纪要原来的位置上以「旧文字划去、新文字写入」给出，
 * 可以逐条接受，也可以全部接受。找不到出处的改动要单独确认。
 */
import { createContext, useContext, useRef, useState, type FormEvent } from "react";
import { ArrowUp, Check, Lock, PencilSimpleLine, X } from "@phosphor-icons/react";
import type { SummaryEdit, SummaryEditField, SummaryEditText } from "../types";
import { EDIT_FIELD_LABELS } from "../../shared/summary-edits.mjs";
import { isSafeEdit, type SummaryEdits } from "../hooks/useSummaryEdits";
import { MinutesSource, type MinutesSourceJump } from "./MinutesSections";

const EditsContext = createContext<{ edits: SummaryEdits; onJump: MinutesSourceJump } | null>(null);
export const SummaryEditsProvider = EditsContext.Provider;

/** 当前区块用到的修改；没有「改一下」的场合（浏览器预览的别处、实时纪要）返回空。 */
export function useEditSlots() {
  const context = useContext(EditsContext);
  return {
    editFor: (field: SummaryEditField, text: string | undefined, section?: string) => context?.edits.editFor(field, text, section),
    additions: (field: SummaryEditField, section?: string) => context?.edits.additions(field, section) ?? []
  };
}

export function SummaryEditBar({ edits }: { edits: SummaryEdits }) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const { busy, error, result, pending } = edits;
  const safe = pending.filter(isSafeEdit);
  const held = pending.length - safe.length;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const instruction = draft.trim();
    if (!instruction || busy) return;
    if (await edits.request(instruction)) setDraft("");
  };
  // 没有可接受的修改时，把原因说清楚：做不到、已经符合，或者条目锁着。
  const outcome = result && !pending.length
    ? result.note || (result.keptLocked ? `${result.keptLocked} 条已锁定，点名后才会改。` : "没有需要改的地方。")
    : "";
  return (
    <section className={`summary-edit-bar ${pending.length ? "has-edits" : ""}`} aria-label="按要求修改纪要">
      <form onSubmit={(event) => void submit(event)}>
        <PencilSimpleLine size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          value={draft}
          maxLength={1000}
          disabled={busy}
          aria-label="想怎么改这份纪要"
          placeholder="想怎么改？例如：把第二条结论拆成两条"
          onChange={(event) => setDraft(event.target.value)}
        />
        {busy ? (
          <button type="button" className="text-button" onClick={() => { edits.cancel(); inputRef.current?.focus(); }}>取消</button>
        ) : (
          <button type="submit" className="summary-edit-bar__send" aria-label="修改纪要" disabled={!draft.trim()}><ArrowUp size={15} weight="bold" /></button>
        )}
      </form>
      <div className="summary-edit-bar__status" role="status">
        {busy && <span className="summary-edit-bar__busy">正在修改</span>}
        {!busy && error && <span className="is-error">{error}</span>}
        {!busy && outcome && <span>{outcome}</span>}
        {!busy && pending.length > 0 && (
          <>
            <span>
              {pending.length} 处修改
              {held > 0 && `，${held} 处没有出处，要单独确认`}
              {Boolean(result?.keptLocked) && `，${result?.keptLocked} 条已锁定没有动`}
              {result?.partial && "，只读了部分转写"}
            </span>
            {safe.length > 0 && <button type="button" className="button button--primary" onClick={() => edits.accept(safe)}>{held ? `接受 ${safe.length} 处` : "全部接受"}</button>}
            <button type="button" className="text-button" onClick={() => edits.dismiss(pending)}>放弃</button>
          </>
        )}
      </div>
    </section>
  );
}

const ACTION_LABELS = { rewrite: "改写", delete: "删除", merge: "合并", add: "新增" } as const;

/** 一条修改，占用它要改的那一行的位置。 */
export function SummaryEditRow({ edit, showField = false }: { edit: SummaryEdit; showField?: boolean }) {
  const context = useContext(EditsContext);
  const rowRef = useRef<HTMLDivElement>(null);
  if (!context) return null;
  const { edits, onJump } = context;
  /** 处理完一条后焦点落到下一条，键盘可以一路确认下去。 */
  const settle = (run: () => void) => {
    const rows = [...document.querySelectorAll<HTMLElement>(".summary-edit")];
    const next = rows[rows.indexOf(rowRef.current!) + 1] ?? rows.find((row) => row !== rowRef.current);
    run();
    (next?.querySelector<HTMLElement>("[data-accept]") ?? document.querySelector<HTMLElement>(".summary-edit-bar input"))?.focus({ preventScroll: true });
  };
  const { source } = edit;
  const label = `${ACTION_LABELS[edit.action]}${EDIT_FIELD_LABELS[edit.field]}`;
  return (
    <div ref={rowRef} className={`summary-edit summary-edit--${edit.action}`} role="group" aria-label={label}>
      <div className="summary-edit__body">
        {showField && <small>{edit.section ?? EDIT_FIELD_LABELS[edit.field]}</small>}
        {edit.before.map((item) => <del key={item.id ?? item.text}><EditText value={item} field={edit.field} /></del>)}
        {edit.after && <ins><EditText value={edit.after} field={edit.field} /></ins>}
        {(source.kind !== "minutes" || edit.locked || edit.unverified.length > 0) && (
          <div className="summary-edit__meta">
            {(source.kind === "transcript" || source.kind === "page") && typeof source.ms === "number" && (
              <MinutesSource source={{ id: source.id, ms: source.ms }} statement={edit.after?.text} onJump={onJump} />
            )}
            {source.kind === "manual" && <span className="summary-edit__tag" title="来自你写的要求，接受后会锁定">手动</span>}
            {edit.unverified.length > 0 && (
              <span className="summary-edit__tag is-unverified">
                {edit.unverified[0] === "没有出处" ? "没有出处" : `未核对：${edit.unverified.join("、")}`}
              </span>
            )}
            {edit.locked && <span className="summary-edit__tag"><Lock size={11} weight="fill" aria-hidden="true" />已锁定</span>}
          </div>
        )}
      </div>
      <div className="summary-edit__actions">
        <button type="button" className="icon-button" data-accept aria-label={`接受${label}`} title="接受" onClick={() => settle(() => edits.accept([edit]))}><Check size={15} weight="bold" /></button>
        <button type="button" className="icon-button" aria-label={`不要这处${label}`} title="不要" onClick={() => settle(() => edits.dismiss([edit]))}><X size={14} /></button>
      </div>
    </div>
  );
}

function EditText({ value, field }: { value: SummaryEditText; field: SummaryEditField }) {
  return (
    <span>
      {value.headline && <strong>{value.headline}</strong>}
      {value.headline && "　"}
      {value.text}
      {field === "actionItems" && <em>{value.owner} · {value.dueDate}</em>}
    </span>
  );
}

/** 某个区块里新增的条目。 */
export function SummaryEditAdditions({ field, section, showField }: { field: SummaryEditField; section?: string; showField?: boolean }) {
  return <>{useEditSlots().additions(field, section).map((edit) => <SummaryEditRow key={edit.id} edit={edit} showField={showField} />)}</>;
}
