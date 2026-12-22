/**
 * 官网首页：一条从「声音」到「交付」的滚动叙事。
 *
 * Hero（3D 声谱地形 → 粒子随滚动拼成产品窗；可打开麦克风让地形跟着自己的声音起伏）→ 置顶滚动演示（转写 → 声纹与校对 → 核验纪要）
 * → 四视图实机截图 → 能力 Bento（每格一个可运行的小演示）→ 可拨动的隐私数据流 → 平台 → 结尾 CTA（粒子凝成标志）。
 * 动效只表达来处、因果与层级；减弱动态效果时全部落在可读终态。
 */
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowRight,
  CheckCircle,
  Desktop,
  DeviceMobile
} from "@phosphor-icons/react";
import platformDesktop from "../assets/platform-desktop.webp";
import platformDesktopDark from "../assets/platform-desktop-dark.webp";
import platformIPad from "../assets/platform-ipad.webp";
import platformIPadDark from "../assets/platform-ipad-dark.webp";
import { ProductShot } from "./ProductShot";
import { siteHref, desktopDownloadHref } from "./routing";
import { ShowcaseId, showcaseViews } from "./content";
import { enterRange, prefersReducedMotion, useMagnetic, usePointerTilt, useReveal, useScrollProgress } from "./fx";
import { Hero } from "./fx/Hero";
import { ClosingField } from "./fx/ClosingField";
import { StoryScroll } from "./fx/StoryScroll";
import { Bento } from "./fx/Bento";
import { PrivacyFlow } from "./fx/PrivacyFlow";

/** 结尾标题：进入视口下沿到视口中上部之间完成「着色」。 */
const ctaRange = enterRange(0.95, 0.4);

export function LandingPage() {
  const [activeView, setActiveView] = useState<ShowcaseId>("live");
  const tabRefs = useRef<Partial<Record<ShowcaseId, HTMLButtonElement | null>>>({});
  const mainRef = useRef<HTMLElement>(null);
  const showcaseFrameRef = useRef<HTMLDivElement>(null);
  const ctaRef = useRef<HTMLElement>(null);
  const sweepRun = useRef(0);

  useReveal(mainRef);
  useMagnetic(mainRef);
  usePointerTilt(showcaseFrameRef, 2.5);
  useScrollProgress(ctaRef, ctaRange);

  const activeIndex = showcaseViews.findIndex((item) => item.id === activeView);

  /** 截图切换：支持 View Transitions 时，新界面随一道扫光显影；否则直接切换。 */
  const switchView = (id: ShowcaseId) => {
    if (id === activeView) return;
    if (!document.startViewTransition || prefersReducedMotion()) {
      setActiveView(id);
      return;
    }
    const root = document.documentElement;
    const run = ++sweepRun.current;
    root.dataset.sweep = showcaseViews.findIndex((item) => item.id === id) < activeIndex ? "back" : "forward";
    root.classList.add("fx-sweeping");
    const transition = document.startViewTransition(() => flushSync(() => setActiveView(id)));
    // 连续点击会跳过上一次转场，只由最后一次负责收尾。
    const settle = () => {
      if (run !== sweepRun.current) return;
      root.classList.remove("fx-sweeping");
      delete root.dataset.sweep;
    };
    transition.ready.catch(() => undefined);
    transition.finished.then(settle, settle);
  };

  const selectShowcase = (id: ShowcaseId, focusTab = false) => {
    switchView(id);
    const button = tabRefs.current[id];
    if (button) {
      if (focusTab) button.focus();
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const ids = showcaseViews.map((item) => item.id);
    const currentIndex = ids.indexOf(activeView);
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % ids.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + ids.length) % ids.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = ids.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    selectShowcase(ids[nextIndex], true);
  };

  return (
    <main id="main-content" ref={mainRef} tabIndex={-1} className="fx-landing">
      {/* —— Hero：声谱地形 → 粒子拼成产品窗 —— */}
      <Hero />

      {/* —— 置顶滚动：同一场会议从转写到核验纪要 —— */}
      <StoryScroll />

      {/* —— 四视图实机展示 —— */}
      <section className="site-section showcase-section" id="features">
        <div className="section-heading section-heading--center" data-reveal>
          <span className="section-kicker">实机界面一览</span>
          <h2>从第一句话到会议交付，<br />每个环节都清晰可见。</h2>
        </div>

        <div className="showcase-tabs-wrap" data-reveal>
          <div
            className="showcase-tabs fx-tabs"
            role="tablist"
            aria-label="核心工作视图"
            onKeyDown={handleTabKeyDown}
            style={{ "--tab-index": activeIndex, "--tab-count": showcaseViews.length } as CSSProperties}
          >
            <span className="fx-tabs__pill" aria-hidden="true" />
            {showcaseViews.map((item) => {
              const selected = activeView === item.id;
              return (
                <button
                  key={item.id}
                  ref={(node) => { tabRefs.current[item.id] = node; }}
                  type="button"
                  role="tab"
                  id={`showcase-tab-${item.id}`}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => selectShowcase(item.id)}
                >
                  {item.tab}
                </button>
              );
            })}
          </div>
        </div>

        <div ref={showcaseFrameRef} className="showcase-panels fx-tilt-host" data-reveal>
          {showcaseViews.map((item) => {
            const selected = activeView === item.id;
            return (
              <div
                key={item.id}
                role="tabpanel"
                aria-labelledby={`showcase-tab-${item.id}`}
                hidden={!selected}
                tabIndex={selected ? 0 : undefined}
              >
                <div className="showcase-panel__inner">
                  <div className="showcase-panel__header">
                    <div className="showcase-panel__copy">
                      <span className="showcase-badge">{item.badge}</span>
                      <h3>{item.title}</h3>
                      <p>{item.description}</p>
                    </div>
                    <ul className="showcase-panel__points">
                      {item.points.map((point) => (
                        <li key={point}><CheckCircle size={17} weight="fill" /> {point}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="showcase-frame fx-tilt">
                    <div className="product-window__bar">
                      <div className="window-dots" aria-hidden="true"><i /><i /><i /></div>
                      <span>{item.windowTitle}</span>
                      <span className="showcase-frame__tag">{item.badge}</span>
                    </div>
                    <ProductShot light={item.image} dark={item.imageDark} alt={item.alt} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* —— 能力 Bento —— */}
      <section className="site-section fx-bento-section">
        <div className="section-heading" data-reveal>
          <span className="section-kicker">全链路质量增强</span>
          <h2>不是简单的录音转文字，<br />而是为准确度设计的流水线。</h2>
        </div>
        <Bento />
      </section>

      {/* —— 隐私：可拨动的数据流 —— */}
      <section className="site-section privacy-section" id="privacy">
        <div className="privacy-card fx-privacy-card" data-reveal>
          <div className="privacy-card__copy">
            <span className="section-kicker section-kicker--light">隐私不是设置项，是默认值</span>
            <h2>你的会议，<br />首先属于你的设备。</h2>
            <p>
              录音、逐字稿、声纹簿、个人笔记与全文索引全部默认存储在本地。
              支持全本地转写与 Ollama 离线总结；仅当你主动配置在线模型时，才按任务发送必要内容。
            </p>
            <a href="#/specs" className="text-link text-link--light">
              阅读数据与隐私规格 <ArrowRight size={16} />
            </a>
          </div>
          <PrivacyFlow />
        </div>
      </section>

      {/* —— 平台：桌面与 iPhone / iPad —— */}
      <section className="site-section platform-section">
        <div className="section-heading" data-reveal>
          <span className="section-kicker">桌面深度工作，移动随身捕捉</span>
          <h2>熟悉的工作方式，<br />适配每一块屏幕。</h2>
        </div>
        <div className="platform-grid">
          <article className="platform-card platform-card--desktop" data-reveal>
            <div className="platform-card__top">
              <span className="platform-icon"><Desktop size={24} weight="duotone" /></span>
              <span>macOS 已公证 · Windows x64</span>
            </div>
            <h3>双栏实时与会后整理</h3>
            <p>麦克风与系统音频双轨录制、非阻塞音频导入队列、本地多引擎转写、声纹分离与应用内自动更新。</p>
            <ProductShot
              className="platform-card__media"
              light={platformDesktop}
              dark={platformDesktopDark}
              width={1440}
              height={960}
              alt="MinuteFlow 桌面版会后工作区，包含会议库、AI 纪要、原音回放和 AI 问答"
            />
          </article>
          <article className="platform-card platform-card--mobile" data-reveal style={{ "--reveal-delay": "90ms" } as CSSProperties}>
            <div className="platform-card__top">
              <span className="platform-icon platform-icon--orange"><DeviceMobile size={24} weight="duotone" /></span>
              <span>iPhone · iPad</span>
              <span className="platform-card__new">1.2 全新设计</span>
            </div>
            <h3>原生 SwiftUI，纪要能力看齐桌面</h3>
            <p>全新会议流与录音球舞台，iPad 横屏纪要与转写并排；主题书架、分章核验纪要、AI 校对与转写编辑、带出处的问答，导出 PDF、Word 与字幕。</p>
            <ProductShot
              className="platform-card__media"
              light={platformIPad}
              dark={platformIPadDark}
              width={1440}
              height={1080}
              alt="MinuteFlow 原生 iPad 版横屏：带主题书架与发言声纹的会议流，旁边并排显示 AI 纪要（关键结论与行动项）和按发言人区分的转写"
            />
          </article>
        </div>
      </section>

      {/* —— 结尾 CTA：声谱粒子凝成标志，标题随滚动「着色」 —— */}
      <section ref={ctaRef} className="closing-cta fx-cta">
        <div className="closing-cta__orb" />
        <ClosingField />
        <span className="section-kicker">少一点整理，多一点推进</span>
        <h2 className="fx-cta__title">下一场会议，<br />让结果自然留下来。</h2>
        <div className="hero__actions">
          <a className="site-button site-button--primary" href={desktopDownloadHref()} target="_blank" rel="noreferrer">
            <Desktop size={17} weight="bold" /> 下载桌面版
          </a>
          <a className="site-button site-button--ghost" href={siteHref("/pricing/")}>
            查看定价与授权
          </a>
        </div>
      </section>
    </main>
  );
}
