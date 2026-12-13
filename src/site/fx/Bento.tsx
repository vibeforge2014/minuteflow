/**
 * 能力 Bento：每张卡片用一个最小可运行的演示代替说明文字——
 * 引擎跑马灯、热词纠错、声纹分轨、模型芯片云、歌词级回放、毫秒级检索。
 * 指针在网格上移动时，一束高光跨卡片连续滑过（useSpotlight）。
 * 演示只在网格可见时运行；减弱动态效果时停在可读的终态。
 */
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Cpu, MagicWand, MagnifyingGlass, PlayCircle, Plugs, UsersThree } from "@phosphor-icons/react";
import { useInView, useReducedMotion, useSpotlight } from "../fx";

const engines = ["FunASR Paraformer", "Whisper · whisper.cpp", "MLX Whisper", "Apple Speech", "SenseVoice", "Parakeet", "Qwen3-ASR"];
const providers = ["DeepSeek", "Claude", "Gemini", "OpenAI", "通义千问", "豆包", "智谱", "Kimi", "MiniMax", "Ollama", "New API"];
const corrections: [string, string][] = [
  ["派森", "Python"],
  ["酷伯内提斯", "Kubernetes"],
  ["拉马", "Llama"],
  ["爱派的", "iPad"]
];
const lyricLines = ["先同步移动端的进展。", "冷启动降到 1.1 秒。", "崩溃率集中在横屏。", "下周先灰度 10%。"];

function useCycle(length: number, interval: number, active: boolean) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setIndex((value) => (value + 1) % length), interval);
    return () => window.clearInterval(timer);
  }, [length, interval, active]);
  return index;
}

/** 检索框逐字输入查询词，然后亮出结果条——表达「输入即得」。 */
function SearchDemo({ active }: { active: boolean }) {
  const query = "灰度 崩溃率";
  const [typed, setTyped] = useState(active ? 0 : query.length);
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(
      () => setTyped((value) => (value >= query.length + 12 ? 0 : value + 1)),
      typed >= query.length ? 260 : 120
    );
    return () => window.clearTimeout(timer);
  }, [active, typed]);
  const done = typed >= query.length;
  return (
    <div className={`fx-search ${done ? "is-done" : ""}`}>
      <div className="fx-search__box">
        <MagnifyingGlass size={16} weight="bold" />
        <span>{query.slice(0, Math.min(typed, query.length))}</span>
        <i className="fx-caret is-typing" />
      </div>
      <div className="fx-search__result">
        <b>3 场会议 · 7 处命中</b>
        <span>4 ms</span>
      </div>
    </div>
  );
}

export function Bento() {
  const gridRef = useRef<HTMLDivElement>(null);
  const inView = useInView(gridRef, "0px");
  const reduced = useReducedMotion();
  const live = inView && !reduced;
  useSpotlight(gridRef, ".fx-card");
  const fixIndex = useCycle(corrections.length, 2400, live);
  const lyricIndex = useCycle(lyricLines.length, 1500, live);

  return (
    <div ref={gridRef} className={`fx-bento ${live ? "is-live" : ""}`}>
      <article className="fx-card fx-card--engines" data-reveal>
        <span className="fx-card__icon"><Cpu size={20} weight="duotone" /></span>
        <h3>多引擎本地转写</h3>
        <p>模型自动发现与托管下载，断网也能转。</p>
        <div className="fx-marquee" aria-label={`支持的转写引擎：${engines.join("、")}`}>
          {[0, 1].map((row) => (
            <div className={`fx-marquee__row ${row ? "is-reverse" : ""}`} key={row} aria-hidden="true">
              {[...engines, ...engines].map((name, index) => (
                <span key={`${name}-${index}`}>{name}</span>
              ))}
            </div>
          ))}
        </div>
      </article>

      <article className="fx-card fx-card--fix" data-reveal>
        <span className="fx-card__icon"><MagicWand size={20} weight="duotone" /></span>
        <h3>领域热词与安全校对</h3>
        <p>数字、比例与否定词绝不改动，原稿一键还原。</p>
        <div className="fx-fixdemo" aria-hidden="true">
          <span className="fx-fixdemo__word" key={fixIndex}>
            <s>{corrections[fixIndex][0]}</s>
            <ins>{corrections[fixIndex][1]}</ins>
          </span>
        </div>
      </article>

      <article className="fx-card fx-card--voices" data-reveal>
        <span className="fx-card__icon"><UsersThree size={20} weight="duotone" /></span>
        <h3>并行声纹分离</h3>
        <p>边转写边分人，跨会议记住同事的声音。</p>
        <div className="fx-lanes" aria-hidden="true">
          {[
            ["a", [[0, 18], [46, 20], [80, 12]]],
            ["b", [[20, 14], [67, 11]]],
            ["c", [[36, 9], [93, 7]]]
          ].map(([tone, segments]) => (
            <div className="fx-lane" key={tone as string}>
              <span className={`fx-speaker fx-speaker--${tone}`} />
              <div className="fx-lane__track">
                {["ghost", "fill"].map((layer) => (
                  <span className={`fx-lane__${layer}`} key={layer}>
                    {(segments as number[][]).map(([left, width]) => (
                      <i key={left} className={`fx-lane__seg fx-lane__seg--${tone}`} style={{ left: `${left}%`, width: `${width}%` }} />
                    ))}
                  </span>
                ))}
              </div>
            </div>
          ))}
          <span className="fx-lanes__rail"><span className="fx-lanes__head" /></span>
        </div>
      </article>

      <article className="fx-card fx-card--models" data-reveal>
        <span className="fx-card__icon"><Plugs size={20} weight="duotone" /></span>
        <h3>自带任意模型</h3>
        <p>本地 Ollama，或填入你自己的密钥。</p>
        <div className="fx-chips">
          {providers.map((name) => (
            <span key={name}>{name}</span>
          ))}
        </div>
      </article>

      <article className="fx-card fx-card--lyrics" data-reveal>
        <span className="fx-card__icon"><PlayCircle size={20} weight="duotone" /></span>
        <h3>歌词级回放</h3>
        <p>原声播到哪，转写就亮到哪。</p>
        <div className="fx-lyrics" aria-hidden="true">
          <ol style={{ "--line": lyricIndex } as CSSProperties}>
            {lyricLines.map((line, index) => (
              <li key={line} className={index === lyricIndex ? "is-current" : ""}>{line}</li>
            ))}
          </ol>
        </div>
      </article>

      <article className="fx-card fx-card--search" data-reveal>
        <div className="fx-card__copy">
          <span className="fx-card__icon"><MagnifyingGlass size={20} weight="duotone" /></span>
          <h3>全文检索整个会议库</h3>
          <p>SQLite FTS5 本地索引，录音、转写、纪要与笔记一搜即达。</p>
        </div>
        <SearchDemo active={live} />
      </article>
    </div>
  );
}
