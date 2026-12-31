/** 数字变化时翻动一次：变小向下翻，变大向上翻。首次显示和减弱动态效果时直接到位。 */
import { useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../lib/motion";

export function RollingNumber({ value }: { value: number }) {
  const previous = useRef(value);
  const [from, setFrom] = useState<number | null>(null);
  useEffect(() => {
    if (previous.current !== value && !prefersReducedMotion()) setFrom(previous.current);
    previous.current = value;
  }, [value]);
  return (
    <span className="rolling-number" data-direction={from === null ? undefined : value < from ? "down" : "up"}>
      {from !== null && from !== value && <span key={`old-${from}-${value}`} className="rolling-number__old" aria-hidden="true">{from}</span>}
      <span key={value} className={from === null ? undefined : "rolling-number__new"} onAnimationEnd={() => setFrom(null)}>{value}</span>
    </span>
  );
}
