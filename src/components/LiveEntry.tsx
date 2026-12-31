/**
 * 实时总结的一条内容。
 * - 新条目轻推入场，没变的不动；
 * - 被改写时，旧句划去、淡出，新句在原位写入；
 * - 事实被推翻的留一个可点开的「已更正」，看得到之前怎么说。
 */
import { useState, type ReactNode } from "react";
import type { LiveItem } from "../lib/live-revisions";
import { prefersReducedMotion } from "../lib/motion";

/** 变化发生后多久内挂载才播放动效：切走再回来时只看结果。 */
const FRESH_MS = 1_500;

export function LiveEntry({ item, heading, children }: { item: LiveItem; heading?: ReactNode; children?: ReactNode }) {
  const [entering] = useState(() => item.change === "added" && Date.now() - item.changedAt < FRESH_MS);
  return (
    <li className={entering ? "content-motion-enter" : undefined}>
      {heading}
      <LiveText key={item.revision} item={item} />
      {children}
      {item.corrections.length > 0 && (
        <details className="live-correction">
          <summary>已更正</summary>
          <div role="group" aria-label="之前的说法">
            {item.corrections.map((text) => <del key={text}>{text}</del>)}
          </div>
        </details>
      )}
    </li>
  );
}

function LiveText({ item }: { item: LiveItem }) {
  const [replaying, setReplaying] = useState(() => item.change === "revised" && Boolean(item.replaced)
    && Date.now() - item.changedAt < FRESH_MS && !prefersReducedMotion());
  if (!replaying) return <p>{item.text}</p>;
  return (
    <p className="live-revision">
      <span className="live-revision__old" aria-hidden="true"><span>{item.replaced}</span></span>
      <span className="live-revision__new" onAnimationEnd={() => setReplaying(false)}>{item.text}</span>
    </p>
  );
}
