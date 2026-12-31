/** 「这句是谁说的」：在名字旁边选一个人，只改这一段。挂到 body，不受面板裁切和位移影响。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { speakerColor, speakerInitial } from "../lib/speaker-color";
import type { SpeakerLabel, SpeakerPerson } from "../../shared/speakers.mjs";

interface SpeakerPickerProps {
  /** 被点的名字。 */
  anchor: HTMLElement;
  /** 可选的人，最可能的在最前。 */
  people: SpeakerPerson[];
  onPick(person: SpeakerLabel): void;
  onClose(): void;
}

const GAP = 6;

export function SpeakerPicker({ anchor, people, onPick, onClose }: SpeakerPickerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const from = anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = panel;
    const below = from.bottom + GAP + height <= window.innerHeight - 8;
    setPlace({
      left: Math.max(8, Math.min(from.left, window.innerWidth - width - 8)),
      top: below ? from.bottom + GAP : Math.max(8, from.top - GAP - height)
    });
    (panel.querySelector("button, input") as HTMLElement | null)?.focus({ preventScroll: true });
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => { if (!panelRef.current?.contains(event.target as Node)) onClose(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        anchor.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = [...panelRef.current?.querySelectorAll<HTMLElement>("button, input") ?? []];
      const index = items.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    };
    // 转写滚走了，浮层就不再对着那一句。
    const onScroll = (event: Event) => { if (!panelRef.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onScroll, { passive: true });
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onScroll);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={panelRef}
      className="speaker-picker"
      role="dialog"
      aria-label="这句是谁说的"
      style={place ? { left: place.left, top: place.top } : { visibility: "hidden" }}
    >
      {people.map((person) => (
        <button key={person.id} type="button" onClick={() => onPick({ speakerId: person.id, speakerName: person.name })}
          style={{ ["--person" as string]: `var(--speaker-${speakerColor(person.id)})` }}>
          <span className="speaker-ribbons__avatar" aria-hidden="true">{speakerInitial(person.name)}</span>
          {person.name}
        </button>
      ))}
      <input
        type="text"
        aria-label="写名字"
        placeholder="写名字…"
        maxLength={80}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          const name = event.currentTarget.value.trim();
          if (!name) return;
          const known = people.find((person) => person.name === name);
          onPick({ speakerId: known?.id ?? `person-${crypto.randomUUID()}`, speakerName: name });
        }}
      />
    </div>,
    document.body
  );
}
