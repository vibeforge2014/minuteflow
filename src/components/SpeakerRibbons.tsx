/**
 * 录音条上的颜色带：每人一条，谁在说谁亮起，抢话时两条同时亮。
 * 刚录到的声音是灰色的，约两秒后认出是谁，落到他那一条上。点一下可以写名字。
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useElementWidth } from "../hooks/useElementWidth";
import type { LevelSource } from "../hooks/useMeetingRecorder";
import { onAppearanceChange, readColors } from "../lib/canvas-colors";
import { prefersReducedMotion, revealFrom } from "../lib/motion";
import { speakerColor, speakerInitial } from "../lib/speaker-color";
import { lane, RIBBON_STEP_MS, ribbonHeight, SpeakerRibbon } from "../lib/speaker-ribbon";
import { liveSpeakersStore, useLiveSpeakers } from "../store/liveSpeakers";
import { isNamedSpeaker } from "../../shared/speakers.mjs";

const PITCH = 3;
const BAR = 2;
/** 灰柱染色并落到自己那条上的时间。 */
const SETTLE_MS = 320;

interface SpeakerRibbonsProps {
  meetingId: string;
  levels: LevelSource;
  recording: boolean;
  /** 写名字时可以直接选的人：参会人名单。 */
  names: string[];
  onRename(speakerId: string, name: string, remember: boolean): void;
}

export function SpeakerRibbons({ meetingId, levels, recording, names, onRename }: SpeakerRibbonsProps) {
  const live = useLiveSpeakers(meetingId);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const width = useElementWidth(canvasRef);
  const height = ribbonHeight(live?.people.length ?? 1);
  const ribbon = useRef(new SpeakerRibbon());
  const [open, setOpen] = useState(false);
  const [focusId, setFocusId] = useState("");
  const [remember, setRemember] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const namesId = useId();
  const track = live?.track;

  const close = useCallback(() => {
    const panel = panelRef.current;
    // 先让正在填的那一格生效，再收起。
    if (panel?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    if (panel && buttonRef.current) void revealFrom(panel, buttonRef.current, true).then(() => setOpen(false));
    else setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    if (panelRef.current && buttonRef.current) void revealFrom(panelRef.current, buttonRef.current);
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
  }, [open, close]);

  useEffect(() => {
    if (!track) return;
    ribbon.current = new SpeakerRibbon();
    return levels.subscribe((next) => {
      const state = liveSpeakersStore.get();
      if (state) ribbon.current.hear(next[track], state.now());
    });
  }, [levels, track, meetingId]);

  useEffect(() => {
    if (live) ribbon.current.settle(live.turns, live.throughMs, performance.now());
  }, [live]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!track || !canvas || !context || !width) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const still = prefersReducedMotion();
    const colors = new Map<string, string>();
    const colorOf = (name: string) => {
      const variable = name === "waiting" ? "--ink-faint" : `--speaker-${speakerColor(name)}`;
      if (!colors.has(variable)) colors.set(variable, readColors(canvas, [variable])[0]);
      return colors.get(variable)!;
    };
    const unwatch = onAppearanceChange(() => colors.clear());
    let frame = 0;
    let drawnAt = 0;
    const draw = (time: number) => {
      if (recording) frame = requestAnimationFrame(draw);
      const state = liveSpeakersStore.get();
      // 减弱动态效果时不滚动，每秒换一次。
      if (!state || (still && time - drawnAt < 1_000)) return;
      drawnAt = time;
      const now = state.now();
      const order = new Map(state.people.map((person, index) => [person.id, index]));
      const count = Math.max(1, order.size);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      if (count > 1) {
        for (const { id } of state.people) {
          context.fillStyle = colorOf(id);
          context.globalAlpha = 0.16;
          context.fillRect(0, lane(order.get(id)!, count, height).center - 0.5, width, 1);
        }
      }
      for (const bar of ribbon.current.bars) {
        const x = width - ((now - bar.startMs) / RIBBON_STEP_MS) * PITCH;
        if (x < -BAR) continue;
        const loud = Math.min(1, Math.sqrt(bar.level) * 1.1);
        const fade = Math.min(1, Math.max(0, (x + BAR) / 40));
        const progress = still ? 1 : Math.min(1, (time - bar.settledAt) / SETTLE_MS);
        const eased = 1 - (1 - progress) ** 3;
        if (!bar.speakers?.length || progress < 1) {
          const size = bar.speakers && !bar.speakers.length ? 2 : Math.max(2, loud * (height - 6));
          context.fillStyle = colorOf("waiting");
          context.globalAlpha = fade * (bar.speakers ? (bar.speakers.length ? 1 - eased : 0.45) : 0.75);
          pill(context, x, height / 2, size);
        }
        for (const id of bar.speakers ?? []) {
          const index = order.get(id);
          if (index === undefined) continue;
          const { center, size } = lane(index, count, height);
          context.fillStyle = colorOf(id);
          context.globalAlpha = fade * eased;
          pill(context, x, height / 2 + (center - height / 2) * eased, Math.max(3, (0.4 + 0.6 * loud) * (size - 2)));
        }
      }
      context.globalAlpha = 1;
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      unwatch();
    };
  }, [track, recording, width, height]);

  if (!live) return null;
  const speaking = recording ? ribbon.current.speaking(live.throughMs) : new Set<string>();
  const label = live.people.length ? `会上的人：${live.people.map((person) => person.name).join("、")}` : "正在听有谁在说话";

  return (
    <div className="speaker-ribbons" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="speaker-ribbons__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={live.people.length ? "写上名字" : label}
        disabled={!live.people.length}
        onClick={(event) => {
          if (open) return close();
          // 点在谁的那条上就先填谁；键盘打开时从还没写名字的开始。
          const box = event.currentTarget.getBoundingClientRect();
          const index = Math.floor(((event.clientY - box.top) / box.height) * live.people.length);
          const target = event.detail ? live.people[Math.max(0, Math.min(live.people.length - 1, index))] : live.people.find((person) => !isNamedSpeaker(person.name));
          setFocusId((target ?? live.people[0]).id);
          setOpen(true);
        }}
      >
        <canvas ref={canvasRef} style={{ height }} aria-hidden="true" />
      </button>
      {open && (
        <div className="speaker-ribbons__panel" ref={panelRef} role="dialog" aria-label="会上的人">
          <datalist id={namesId}>{names.map((name) => <option key={name} value={name} />)}</datalist>
          <ul>
            {live.people.map((person) => (
              <li key={person.id} className={speaking.has(person.id) ? "is-speaking" : undefined} style={{ ["--person" as string]: `var(--speaker-${speakerColor(person.id)})` }}>
                <span className="speaker-ribbons__avatar" aria-hidden="true">{speakerInitial(person.name)}</span>
                <NameField
                  key={person.name}
                  name={person.name}
                  list={namesId}
                  autoFocus={person.id === focusId}
                  onCommit={(name) => {
                    // 焦点已经去了下一格，换名字重建这一格时别抢回来。
                    setFocusId("");
                    onRename(person.id, name, remember);
                  }}
                />
                <small>{spokenText(live.spokenMs[person.id] ?? 0)}</small>
              </li>
            ))}
          </ul>
          <label className="speaker-ribbons__remember">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            结束后在本机记住声音
          </label>
        </div>
      )}
    </div>
  );
}

function NameField({ name, list, autoFocus, onCommit }: { name: string; list: string; autoFocus: boolean; onCommit(name: string): void }) {
  const placeholder = !isNamedSpeaker(name);
  const commit = (input: HTMLInputElement) => {
    const next = input.value.trim();
    if (next && next !== name) onCommit(next.slice(0, 80));
  };
  return (
    <input
      type="text"
      list={list}
      autoFocus={autoFocus}
      aria-label={`${name}的名字`}
      placeholder={name}
      defaultValue={placeholder ? "" : name}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        // 接着写下一个人。
        const fields = [...event.currentTarget.closest("ul")!.querySelectorAll("input")];
        const next = fields[fields.indexOf(event.currentTarget) + 1];
        commit(event.currentTarget);
        next?.focus();
      }}
      onBlur={(event) => commit(event.currentTarget)}
    />
  );
}

function pill(context: CanvasRenderingContext2D, x: number, center: number, height: number) {
  context.beginPath();
  context.roundRect(x, center - height / 2, BAR, height, 1);
  context.fill();
}

function spokenText(ms: number) {
  const seconds = Math.round(ms / 1_000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分`;
}
