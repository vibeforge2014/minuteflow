/** 官网首页：主视觉、产品展示切换、能力介绍与下载。 */
import { useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  AppleLogo,
  ArrowRight,
  BracketsCurly,
  CheckCircle,
  CloudSlash,
  Desktop,
  DeviceMobile,
  HardDrive,
  LockKey,
  MagicWand,
  ShieldCheck,
  Sparkle,
  Waveform,
  WindowsLogo
} from "@phosphor-icons/react";
import productWorkspace from "../assets/product-workspace.webp";
import productWorkspaceDark from "../assets/product-workspace-dark.webp";
import platformDesktop from "../assets/platform-desktop.webp";
import platformDesktopDark from "../assets/platform-desktop-dark.webp";
import platformIPad from "../assets/platform-ipad.webp";
import platformIPadDark from "../assets/platform-ipad-dark.webp";
import { ProductShot } from "./ProductShot";
import { siteHref, desktopDownloadHref } from "./routing";
import { ShowcaseId, showcaseViews, capabilityCards } from "./content";

/** 首页：Hero（实机工作区舞台）→ 核心信号条 → 四视图实机展示 → 能力矩阵 → 隐私 → 平台 → 结尾 CTA。 */
export function LandingPage() {
  const [activeView, setActiveView] = useState<ShowcaseId>("live");
  const tabRefs = useRef<Partial<Record<ShowcaseId, HTMLButtonElement | null>>>({});

  const selectShowcase = (id: ShowcaseId, focusTab = false) => {
    setActiveView(id);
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
    <main id="main-content" tabIndex={-1}>
      {/* —— Hero：主张、下载与定价入口、平台徽标、桌面端截图 —— */}
      <section className="hero">
        <div className="hero__ambient hero__ambient--one" />
        <div className="hero__ambient hero__ambient--two" />
        <div className="hero__content">
          <div className="eyebrow-chip">
            <span className="status-dot" />
            v0.1.49 · 本地优先 · 为中文会议而生
          </div>
          <h1>会议在流动，<br />好想法不再溜走。</h1>
          <p className="hero__lede">
            录音、导入、实时转写、AI 校对与多阶段核验纪要，都在同一份轻量文档里完成。
          </p>
          <div className="hero__actions">
            <a className="site-button site-button--primary" href={desktopDownloadHref()} target="_blank" rel="noreferrer">
              <Desktop size={17} weight="bold" /> 下载桌面版
            </a>
            <a className="site-button site-button--ghost" href={siteHref("/pricing/")}>
              查看定价 <ArrowRight size={15} />
            </a>
          </div>
          <div className="hero__meta" aria-label="平台与隐私特性">
            <span><AppleLogo size={16} weight="fill" /> macOS 14.2+ 已公证</span>
            <span><WindowsLogo size={16} weight="fill" /> Windows 10 22H2+</span>
            <span><LockKey size={16} weight="fill" /> 数据默认留在本机</span>
          </div>
        </div>

        <div className="product-stage" aria-label="MinuteFlow 桌面端实机界面预览">
          <div className="product-stage__glow" />
          <div className="product-window">
            <div className="product-window__bar">
              <div className="window-dots" aria-hidden="true"><i /><i /><i /></div>
              <span>产品团队周会 · 双栏实时工作区</span>
              <span className="window-live"><i /> LIVE</span>
            </div>
            <ProductShot
              light={productWorkspace}
              dark={productWorkspaceDark}
              alt="MinuteFlow 桌面端双栏实时会议工作区：左侧实时转写与悬浮录音栏，右侧实时总结与 AI 问答"
              priority
            />
          </div>
          <div className="floating-note floating-note--summary">
            <span className="floating-note__icon"><Sparkle size={16} weight="fill" /></span>
            <span><strong>多阶段 AI 纪要</strong><small>独立事实核验 · 时间戳回链</small></span>
          </div>
          <div className="floating-note floating-note--private">
            <span className="floating-note__icon floating-note__icon--green"><ShieldCheck size={17} weight="fill" /></span>
            <span><strong>本地优先存储</strong><small>未配置模型绝不上传</small></span>
          </div>
        </div>
      </section>

      {/* —— 特性信号条 —— */}
      <section className="signal-strip" aria-label="核心特性">
        <div><Waveform size={21} /><span><strong>多引擎本地转写</strong> Whisper · Apple · SenseVoice</span></div>
        <div><MagicWand size={21} /><span><strong>热词与 AI 校对</strong> 5 大领域热词 · 留原稿</span></div>
        <div><Sparkle size={21} /><span><strong>多阶段核验纪要</strong> 长会分章 · 视觉海报</span></div>
        <div><CloudSlash size={21} /><span><strong>本地资料库</strong> 录音 · 转写 · 纪要</span></div>
      </section>

      {/* —— 四视图实机展示：实时双栏 / 正式纪要 / 校对与声纹 / 视觉纪要 —— */}
      <section className="site-section showcase-section" id="features">
        <div className="section-heading section-heading--center">
          <span className="section-kicker">实机界面一览</span>
          <h2>从第一句话到会议交付，<br />每个环节都清晰可见。</h2>
          <p>切换下方视图，查看实时双栏记录、独立核验纪要、AI 校对转写与原生视觉海报。</p>
        </div>

        <div className="showcase-tabs-wrap">
          <div
            className="showcase-tabs"
            role="tablist"
            aria-label="核心工作视图"
            onKeyDown={handleTabKeyDown}
          >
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

        <div className="showcase-panels">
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

                  <div className="showcase-frame">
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

      {/* —— 6 格核心能力矩阵 —— */}
      <section className="site-section capabilities-section">
        <div className="section-heading">
          <span className="section-kicker">全链路质量增强</span>
          <h2>不是简单的录音转文字，<br />而是为准确度设计的流水线。</h2>
        </div>

        <div className="capability-grid">
          {capabilityCards.map((card) => (
            <article className="capability-card" key={card.title}>
              <span className="capability-card__icon">{card.icon}</span>
              <h3>{card.title}</h3>
              <p>{card.body}</p>
            </article>
          ))}
        </div>
      </section>

      {/* —— 隐私区块：本地优先数据流图（本机资料库 → 仅有配置后才发送） —— */}
      <section className="site-section privacy-section" id="privacy">
        <div className="privacy-card">
          <div className="privacy-card__copy">
            <span className="section-kicker section-kicker--light">隐私不是设置项，是默认值</span>
            <h2>你的会议，<br />首先属于你的设备。</h2>
            <p>
              录音、逐字稿、声纹簿、个人笔记与全文索引全部默认存储在本地。
              支持全本地转写与 Ollama 离线总结；仅当你主动配置在线模型时，才按任务发送必要文本。
            </p>
            <a href="#/specs" className="text-link text-link--light">
              阅读数据与隐私规格 <ArrowRight size={16} />
            </a>
          </div>
          <div className="privacy-diagram" aria-label="本地优先数据流">
            <div className="privacy-device">
              <HardDrive size={31} weight="duotone" />
              <strong>本机资料库</strong>
              <span>录音 · 转录 · 声纹 · 笔记</span>
            </div>
            <div className="privacy-flow">
              <span>仅在你配置后</span>
              <i><ArrowRight size={18} /></i>
            </div>
            <div className="privacy-provider">
              <BracketsCurly size={29} weight="duotone" />
              <strong>你选择的模型</strong>
              <span>Ollama 或自有 API 密钥</span>
            </div>
          </div>
        </div>
      </section>

      {/* —— 平台对比：桌面双栏/三栏工作区 vs iPhone/iPad 原生 SwiftUI —— */}
      <section className="site-section platform-section">
        <div className="section-heading">
          <span className="section-kicker">桌面深度工作，移动随身捕捉</span>
          <h2>熟悉的工作方式，<br />适配每一块屏幕。</h2>
        </div>
        <div className="platform-grid">
          <article className="platform-card platform-card--desktop">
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
          <article className="platform-card platform-card--mobile">
            <div className="platform-card__top">
              <span className="platform-icon platform-icon--orange"><DeviceMobile size={24} weight="duotone" /></span>
              <span>iPhone · iPad</span>
            </div>
            <h3>原生 SwiftUI 体验</h3>
            <p>iPhone 极简记录、iPad 三栏工作区；支持后台连续录音、中断自动恢复与停录后 Apple Speech 断档补转。</p>
            <ProductShot
              className="platform-card__media"
              light={platformIPad}
              dark={platformIPadDark}
              width={1440}
              height={1080}
              alt="MinuteFlow 原生 iPad 版，横屏显示会议库、AI 纪要和 AI 问答三栏"
            />
          </article>
        </div>
      </section>

      {/* —— 结尾 CTA —— */}
      <section className="closing-cta">
        <div className="closing-cta__orb" />
        <span className="section-kicker">少一点整理，多一点推进</span>
        <h2>下一场会议，<br />让结果自然留下来。</h2>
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
