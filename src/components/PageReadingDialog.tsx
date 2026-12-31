/**
 * 让模型看图：先看清要发哪几页、发给谁，再发。
 * 图片只在这里点了发送之后才离开本机；读出的文字存在本机，之后纪要和问答只用文字，不重复发图。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, X } from "@phosphor-icons/react";
import type { MeetingPage, MeetingPreferences, ModelProfile } from "../types";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import { api } from "../lib/api";
import { usePagesStore } from "../store/pagesStore";
import { imageInputStatus } from "../../shared/image-input.mjs";
import { libraryConsentKey } from "../../shared/meeting-chat.mjs";
import { formatPageTime, pageTitle, suggestsImageReading } from "../../shared/meeting-pages.mjs";
import { PageImage } from "./PageCard";

const EMPTY: MeetingPage[] = [];
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "读图失败。");

type PageState = "reading" | "done" | { error: string };

export function PageReadingDialog({ profiles, preferences, hasMinutes, onUpdatePreferences, onProfilesChange, onOpenSettings, onUpdateMinutes, gate }: {
  /** 已保存的总结模型。 */
  profiles: ModelProfile[];
  preferences: MeetingPreferences;
  hasMinutes: boolean;
  onUpdatePreferences(preferences: MeetingPreferences): Promise<void>;
  onProfilesChange(): Promise<void>;
  onOpenSettings(): void;
  onUpdateMinutes(): void;
  /** 付费检查：没有授权时打开购买页，激活后接着做。 */
  gate(run: () => void): boolean;
}) {
  const request = usePagesStore((state) => state.readingRequest);
  const pages = usePagesStore((state) => (state.readingRequest ? state.byMeeting[state.readingRequest.meetingId] : undefined)) ?? EMPTY;
  const { closeReading, upsert } = usePagesStore.getState();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [states, setStates] = useState<Record<string, PageState>>({});
  const [profileId, setProfileId] = useState("");
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const stopped = useRef(false);
  const current = useRef("");
  const open = Boolean(request);
  const { mounted, closing } = useExitPresence(open, 170);

  const stop = () => {
    stopped.current = true;
    if (current.current) void api.pages.cancelReading(current.current).catch(() => {});
  };
  const close = () => {
    if (busy) stop();
    closeReading();
  };
  const dialogRef = useDialogFocus<HTMLElement>(open, { onEscape: close });

  useEffect(() => {
    if (!request) return;
    const available = usePagesStore.getState().byMeeting[request.meetingId] ?? EMPTY;
    const wanted = request.pageIds ?? available.filter(suggestsImageReading).map((page) => page.id);
    setChosen(new Set(wanted));
    setStates({});
    setNotice("");
    const usable = profiles.filter((profile) => imageInputStatus(profile) !== "unsupported");
    const preferred = profiles.find((profile) => profile.isDefault) ?? profiles[0];
    // 默认模型看不了图时，直接换到一个能看的。
    setProfileId((usable.find((profile) => profile.id === preferred?.id)
      ?? usable.find((profile) => imageInputStatus(profile) === "ready") ?? usable[0] ?? preferred)?.id ?? "");
  }, [request]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!mounted) return null;
  const profile = profiles.find((item) => item.id === profileId);
  const status = profile ? imageInputStatus(profile) : "unsupported";
  const consentKey = profile ? libraryConsentKey(profile) : null;
  const consented = !consentKey || Boolean(preferences.imageReadingConsent?.includes(consentKey));
  const pending = pages.filter((page) => chosen.has(page.id) && states[page.id] !== "done");
  const finished = Object.values(states).filter((state) => state === "done").length;

  const toggle = (id: string) => setChosen((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const test = async () => {
    if (!profile?.id || !gate(() => void test())) return;
    setTesting(true);
    setNotice("");
    try {
      await api.pages.testImageInput(profile.id);
      await onProfilesChange();
    } catch (error) {
      setNotice(reasonOf(error));
    } finally {
      setTesting(false);
    }
  };

  const send = async () => {
    if (!profile?.id || !pending.length || busy || !gate(() => void send())) return;
    setBusy(true);
    setNotice("");
    stopped.current = false;
    try {
      if (consentKey && !consented) {
        await onUpdatePreferences({ ...preferences, imageReadingConsent: [...(preferences.imageReadingConsent ?? []), consentKey] });
      }
      // 一页一个请求，按顺序来：随时能停，读好的已经存下。
      for (const page of pending) {
        if (stopped.current) break;
        current.current = page.id;
        setStates((previous) => ({ ...previous, [page.id]: "reading" }));
        try {
          upsert(await api.pages.readImage(page.id, profile.id));
          setStates((previous) => ({ ...previous, [page.id]: "done" }));
        } catch (error) {
          if (stopped.current) {
            setStates(({ [page.id]: _stopped, ...rest }) => rest);
            break;
          }
          setStates((previous) => ({ ...previous, [page.id]: { error: reasonOf(error) } }));
        }
      }
    } finally {
      current.current = "";
      setBusy(false);
    }
  };

  const firstError = Object.values(states).find((state): state is { error: string } => typeof state === "object")?.error;
  return createPortal(
    <div className={`modal-backdrop ${closing ? "is-closing" : ""}`} onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="dialog page-reading" role="dialog" aria-modal="true" aria-labelledby="page-reading-title">
        <header className="export-dialog__header">
          <h2 id="page-reading-title">让模型看图</h2>
          <button type="button" className="icon-button" aria-label="关闭" onClick={close}><X size={17} /></button>
        </header>
        <ul className="page-reading__pages" aria-label="要发送的画面">
          {pages.map((page) => {
            const state = states[page.id];
            const label = state === "reading" ? "正在读" : state === "done" ? "已读" : state ? "没读成" : page.reading ? "读过" : "";
            return (
              <li key={page.id}>
                <label className={`page-reading__page ${chosen.has(page.id) ? "is-chosen" : ""} ${state === "reading" ? "is-reading" : ""}`}>
                  <input type="checkbox" checked={chosen.has(page.id)} disabled={busy} onChange={() => toggle(page.id)} />
                  <PageImage page={page} />
                  <span className="page-reading__check" aria-hidden="true"><Check size={12} weight="bold" /></span>
                  <span className="page-reading__name">{pageTitle(page)}</span>
                  <small>{label || formatPageTime(page.startMs)}</small>
                </label>
              </li>
            );
          })}
        </ul>
        <div className="page-reading__target">
          {profiles.length ? (
            <label>
              <span>发给</span>
              <select value={profileId} disabled={busy || testing} onChange={(event) => { setProfileId(event.target.value); setNotice(""); }}>
                {profiles.map((item) => (
                  <option key={item.id} value={item.id} disabled={imageInputStatus(item) === "unsupported"}>
                    {item.name} · {item.model}{imageInputStatus(item) === "unsupported" ? "（只收文字）" : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : <span>还没有配置模型。</span>}
          {status === "untested" && (
            <button type="button" className="button" disabled={testing || busy} onClick={() => void test()}>{testing ? "正在测试…" : "用示例图测试"}</button>
          )}
          {!profiles.length && <button type="button" className="button" onClick={() => { close(); onOpenSettings(); }}>去设置</button>}
        </div>
        <footer className="export-dialog__actions">
          <span className={`export-dialog__note ${notice || firstError ? "is-error" : ""}`} role="status">
            {notice || firstError
              || (status === "untested" ? "还没确认这个模型能看图。示例图里没有会议内容。"
                : status === "ready" && !consented ? `选中的图片会发给 ${consentKey?.startsWith("profile:") ? "这个服务" : consentKey}。请留意画面里有没有不该外发的内容。`
                  : finished && !busy ? `读好 ${finished} 页。对不上原图文字的数字标了「未核对」。` : "")}
          </span>
          {busy
            ? <button type="button" className="button" onClick={stop}>停止</button>
            : <button type="button" className="button" onClick={close}>{finished ? "完成" : "取消"}</button>}
          {finished > 0 && !busy && !pending.length && hasMinutes ? (
            <button type="button" className="button button--primary" onClick={() => { close(); onUpdateMinutes(); }}>更新纪要</button>
          ) : (
            <button type="button" className="button button--primary" disabled={busy || testing || status !== "ready" || !pending.length} onClick={() => void send()}>
              {busy ? `正在读 ${finished + 1} / ${finished + pending.length}` : `${consented ? "发送" : "同意并发送"}${pending.length ? ` ${pending.length} 页` : ""}`}
            </button>
          )}
        </footer>
      </section>
    </div>,
    document.body
  );
}
