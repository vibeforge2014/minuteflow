import { useLayoutEffect, useRef } from "react";

/** 发言人的名字。换名字时旧的淡出、新的在原处淡入，后面的时间随宽度滑过去；delayMs 让各段依次换，像沿时间轴落下来。 */
export function SpeakerNameText({ name, delayMs }: { name: string; delayMs: number }) {
  const shown = useRef({ name, from: "", delayMs: 0, turn: 0 });
  if (shown.current.name !== name) shown.current = { name, from: shown.current.name, delayMs, turn: shown.current.turn + 1 };
  const { from, turn } = shown.current;
  const rootRef = useRef<HTMLSpanElement>(null);
  const oldRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (oldRef.current) rootRef.current?.style.setProperty("--name-from", `${oldRef.current.offsetWidth}px`);
  }, [turn]);
  if (!from) return <span>{name}</span>;
  return (
    <span key={turn} ref={rootRef} className="speaker-name__change" style={{ ["--name-delay" as string]: `${shown.current.delayMs}ms` }}>
      <span>{name}</span>
      <span ref={oldRef} aria-hidden="true">{from}</span>
    </span>
  );
}
