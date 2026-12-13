/**
 * Hero 实时字幕卡：用与桌面端转写揭示相同的节奏逐字铺开示例发言——
 * 约 40 字/秒起步，句号处停约 120ms、逗号约 40ms；铺完停留后整句淡出，下一位发言人接上。
 * 装饰性演示：对读屏隐藏，避免实时区域反复播报。
 */
import { useEffect, useRef, useState } from "react";
import { useInView, useReducedMotion } from "../fx";

const lines = [
  { speaker: "林舟", tone: "a", time: "00:12", text: "iPad 版下周先灰度 10%，崩溃率达标再全量。" },
  { speaker: "陈曦", tone: "b", time: "00:27", text: "导入队列已经接上 FunASR 本地引擎，离线也能转。" },
  { speaker: "王岚", tone: "c", time: "00:41", text: "横屏修复我来跟，周五前合进去。" }
];

const charDelay = (char: string) => {
  if ("。！？".includes(char)) return 145;
  if ("，、；：".includes(char)) return 65;
  return 25;
};

export function LiveCaption() {
  const hostRef = useRef<HTMLDivElement>(null);
  const inView = useInView(hostRef);
  const reduced = useReducedMotion();
  const [lineIndex, setLineIndex] = useState(0);
  const [shown, setShown] = useState(reduced ? lines[0].text.length : 0);
  const [leaving, setLeaving] = useState(false);
  const line = lines[lineIndex];

  useEffect(() => {
    if (reduced) {
      setShown(line.text.length);
      return;
    }
    if (!inView) return;
    let timer = 0;
    if (shown < line.text.length) {
      timer = window.setTimeout(() => setShown((count) => count + 1), charDelay(line.text[shown - 1] ?? ""));
    } else if (!leaving) {
      timer = window.setTimeout(() => setLeaving(true), 2200);
    } else {
      timer = window.setTimeout(() => {
        setLeaving(false);
        setShown(0);
        setLineIndex((index) => (index + 1) % lines.length);
      }, 360);
    }
    return () => window.clearTimeout(timer);
  }, [inView, reduced, shown, leaving, line.text]);

  const typing = shown < line.text.length;

  return (
    <div ref={hostRef} className={`fx-caption ${leaving ? "is-leaving" : ""}`} aria-hidden="true">
      <div className="fx-caption__meta">
        <span className={`fx-speaker fx-speaker--${line.tone}`}>{line.speaker.slice(0, 1)}</span>
        <strong>{line.speaker}</strong>
        <time>{line.time}</time>
        <span className="fx-caption__live"><i />转写中</span>
      </div>
      <p key={lineIndex}>
        {line.text.slice(0, shown)}
        <span className={`fx-caret ${typing ? "is-typing" : ""}`} />
      </p>
    </div>
  );
}
