/**
 * 置顶滚动叙事「从一句话到一份纪要」：滚动直接驱动同一场会议的三次状态变化。
 *
 *   01 逐句转写   —— 发言逐行出现（暂以「说话人 N」显示）；
 *   02 声纹与校对 —— 发言人被识别出姓名，热词同音错字原地纠正；
 *   03 核验纪要   —— 关键原话被高亮，连线把它们送进右侧纪要，结论带时间戳回链。
 *
 * 实现：容器只写一个 --p（0–1）；每个元素用 --s（起点）/ --l（时长）在 CSS 里
 * 换算出自己的局部进度 --t，因此滚动全程零 React 重渲染，且可随滚动倒放。
 * 连线几何在尺寸变化时测量一次（基于布局位置，不受过渡 transform 影响）。
 */
import { useCallback, useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { pinnedRange, useScrollProgress } from "../fx";

type Part = string | { mark: string; id: string; s: number } | { fix: [string, string]; s: number };

const lines: { speaker: string; tone: "a" | "b" | "c"; index: number; time: string; parts: Part[] }[] = [
  { speaker: "林舟", tone: "a", index: 1, time: "00:03", parts: ["先同步一下移动端体验优化的进展。"] },
  {
    speaker: "陈曦",
    tone: "b",
    index: 2,
    time: "00:11",
    parts: ["冷启动从 ", { mark: "2.4 秒降到 1.1 秒", id: "m0", s: 0.68 }, "，", { fix: ["派森", "Python"], s: 0.5 }, " 埋点也补齐了。"]
  },
  {
    speaker: "王岚",
    tone: "c",
    index: 3,
    time: "00:24",
    parts: ["崩溃率还在 0.8%，集中在 ", { fix: ["爱派的", "iPad"], s: 0.55 }, " 横屏。"]
  },
  {
    speaker: "林舟",
    tone: "a",
    index: 1,
    time: "00:37",
    parts: ["那下周先", { mark: "灰度 10%，崩溃率低于 0.3% 再全量", id: "m1", s: 0.76 }, "。"]
  },
  { speaker: "王岚", tone: "c", index: 3, time: "00:49", parts: ["好，", { mark: "我周五前把横屏修复合进去", id: "m2", s: 0.84 }, "。"] }
];

const conclusions = [
  { from: "m0", s: 0.7, time: "00:11", text: <>冷启动 <b>2.4s → 1.1s</b>，提速 54%</> },
  { from: "m1", s: 0.78, time: "00:37", text: <>下周灰度 <b>10%</b>，崩溃率 &lt; 0.3% 再全量</> }
];

const actions = [{ from: "m2", s: 0.86, time: "00:49", text: "合入 iPad 横屏崩溃修复", owner: "王岚", due: "周五" }];

const steps = ["逐句转写", "声纹与校对", "核验纪要"];

/** 局部进度窗口：--s 起点、--l 时长（以整段滚动进度计）。 */
const at = (s: number, l = 0.05) => ({ "--s": s, "--l": l }) as CSSProperties;

/** 元素在 ancestor 内的布局位置（offset 链累加，忽略 transform）。 */
function layoutBox(element: HTMLElement, ancestor: HTMLElement) {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = element;
  while (node && node !== ancestor) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y, width: element.offsetWidth, height: element.offsetHeight };
}

export function StoryScroll() {
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const handleProgress = useCallback((progress: number, element: HTMLElement) => {
    const step = progress < 0.38 ? 0 : progress < 0.63 ? 1 : 2;
    if (element.dataset.step !== String(step)) element.dataset.step = String(step);
  }, []);
  useScrollProgress(sectionRef, pinnedRange, handleProgress);

  // 连线：从转写里被高亮的原话右端，弯向纪要条目左端。
  useEffect(() => {
    const stage = stageRef.current;
    const svg = svgRef.current;
    if (!stage || !svg) return;
    const layout = () => {
      svg.setAttribute("viewBox", `0 0 ${stage.offsetWidth} ${stage.offsetHeight}`);
      for (const path of svg.querySelectorAll<SVGPathElement>("path[data-from]")) {
        const source = stage.querySelector<HTMLElement>(`[data-mark="${path.dataset.from}"]`);
        const target = stage.querySelector<HTMLElement>(`[data-target="${path.dataset.from}"]`);
        if (!source || !target || !source.offsetParent) continue;
        const a = layoutBox(source, stage);
        const b = layoutBox(target, stage);
        // 从转写卡片右缘、原话所在行出发，避免连线压住同一行后半句。
        const panel = source.closest<HTMLElement>(".fx-transcript");
        const x1 = panel ? layoutBox(panel, stage).x + panel.offsetWidth : a.x + a.width + 6;
        const y1 = a.y + a.height / 2;
        const x2 = b.x - 8;
        const y2 = b.y + Math.min(b.height / 2, 22);
        const bend = Math.max(40, (x2 - x1) * 0.5);
        path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
        const start = svg.querySelector<SVGCircleElement>(`circle[data-start="${path.dataset.from}"]`);
        start?.setAttribute("cx", String(x1));
        start?.setAttribute("cy", String(y1));
        const dot = svg.querySelector<SVGCircleElement>(`circle[data-from="${path.dataset.from}"]`);
        dot?.setAttribute("cx", String(x2));
        dot?.setAttribute("cy", String(y2));
      }
    };
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(stage);
    document.fonts?.ready.then(layout).catch(() => undefined);
    return () => observer.disconnect();
  }, []);

  const linkSources = [...conclusions, ...actions];

  return (
    <section ref={sectionRef} className="fx-story" id="flow" data-step="0" aria-labelledby="fx-story-title">
      <div className="fx-story__sticky">
        <header className="fx-story__head">
          <h2 id="fx-story-title">从一句话，到一份可交付的纪要。</h2>
          <ol className="fx-steps" aria-label="处理阶段">
            <li className="fx-steps__pill" aria-hidden="true" />
            {steps.map((label, index) => (
              <li key={label} data-index={index}>
                <span>{String(index + 1).padStart(2, "0")}</span>
                {label}
              </li>
            ))}
          </ol>
        </header>

        <div ref={stageRef} className="fx-story__stage">
          <article className="fx-panel fx-transcript" aria-label="示例会议转写">
            <div className="fx-panel__bar">
              <span>转写</span>
              <span className="fx-rec"><i />移动端体验周会</span>
            </div>
            <div className="fx-transcript__body">
              {lines.map((line, i) => (
                <div className="fx-line fx-k" style={at(0.03 + i * 0.065)} key={i}>
                  <div className="fx-line__who fx-k" style={at(0.4 + i * 0.025, 0.05)}>
                    <span className="fx-whos">
                      <span className="fx-who fx-who--pending">
                        <span className="fx-speaker fx-speaker--pending">{line.index}</span>
                        说话人 {line.index}
                      </span>
                      <span className="fx-who fx-who--known">
                        <span className={`fx-speaker fx-speaker--${line.tone}`}>{line.speaker.slice(0, 1)}</span>
                        {line.speaker}
                      </span>
                    </span>
                    <time>{line.time}</time>
                  </div>
                  <p>
                    {line.parts.map((part, j) => {
                      if (typeof part === "string") return <span key={j}>{part}</span>;
                      if ("mark" in part) {
                        return (
                          <mark key={j} className="fx-mark fx-k" style={at(part.s, 0.04)} data-mark={part.id}>
                            {part.mark}
                          </mark>
                        );
                      }
                      return (
                        <span key={j} className="fx-fix fx-k" style={at(part.s, 0.05)}>
                          <s>{part.fix[0]}</s>
                          <ins>{part.fix[1]}</ins>
                        </span>
                      );
                    })}
                  </p>
                </div>
              ))}
            </div>
          </article>

          <svg ref={svgRef} className="fx-links" aria-hidden="true">
            {linkSources.map((item) => (
              <g key={item.from}>
                <circle className="fx-k fx-links__start" style={at(item.s - 0.015, 0.01)} data-start={item.from} r={3} />
                <path className="fx-k" style={at(item.s - 0.015, 0.045)} data-from={item.from} pathLength={1} />
                <circle className="fx-k" style={at(item.s + 0.025, 0.02)} data-from={item.from} r={3.5} />
              </g>
            ))}
          </svg>

          <article className="fx-panel fx-minutes fx-k" style={at(0.6, 0.06)} aria-label="示例 AI 纪要">
            <div className="fx-panel__bar">
              <span>AI 纪要</span>
              <span className="fx-verified fx-k" style={at(0.94, 0.04)}>已核验</span>
            </div>
            <div className="fx-minutes__body">
              <div className="fx-skeleton fx-k" style={at(0.64, 0.04)} aria-hidden="true">
                <i /><i /><i /><i />
              </div>
              <p className="fx-minutes__overview fx-k" style={at(0.64, 0.05)}>
                冷启动提速过半，崩溃率是全量前唯一卡点。
              </p>
              <h3 className="fx-k" style={at(0.68, 0.04)}>关键结论</h3>
              <ul>
                {conclusions.map((item) => (
                  <li key={item.from} className="fx-item fx-k" style={at(item.s + 0.02, 0.05)} data-target={item.from}>
                    <span>{item.text}</span>
                    <time>{item.time}</time>
                  </li>
                ))}
              </ul>
              <h3 className="fx-k" style={at(0.84, 0.04)}>行动项</h3>
              <ul>
                {actions.map((item) => (
                  <li key={item.from} className="fx-item fx-item--action fx-k" style={at(item.s + 0.02, 0.05)} data-target={item.from}>
                    <span>{item.text}</span>
                    <span className="fx-item__meta">{item.owner} · {item.due}</span>
                    <time>{item.time}</time>
                  </li>
                ))}
              </ul>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}
