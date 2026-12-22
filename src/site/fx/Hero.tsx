/**
 * Hero：一场会议的声音铺成 3D 声谱地形，滚动时粒子起飞，拼成真实的产品界面。
 *
 * 两种形态：
 * - 声场版（WebGL2 可用且未减弱动态效果）：首屏置顶，整段滚动驱动粒子从地形迁移到产品窗，
 *   成像后交接给真实截图。访客可以打开麦克风，让地形跟着自己的声音起伏；
 * - 静态版：原有的波形带 + 随滚动放平的产品窗，信息完全一致。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { AppleLogo, ArrowRight, Desktop, LockKey, Microphone, ShieldCheck, Stop, WindowsLogo } from "@phosphor-icons/react";
import productWorkspace from "../../assets/product-workspace.webp";
import productWorkspaceDark from "../../assets/product-workspace-dark.webp";
import { ProductShot } from "../ProductShot";
import { desktopDownloadHref, siteHref } from "../routing";
import { enterRange, layoutBox, pinnedRange, ramp, usePointerTilt, useReducedMotion, useScrollProgress } from "../fx";
import { supportsVoiceField } from "../gl/VoiceField";
import { MicrophoneSpectrum, SyntheticMeeting, speakers } from "../gl/spectrum";
import type { Tone } from "../gl/spectrum";
import { useVoiceField } from "../gl/useVoiceField";
import { FilmTrigger } from "./FilmPlayer";
import { HeroWave } from "./HeroWave";
import { LiveCaption } from "./LiveCaption";
import "../voice-field.css";

const headline = ["会议在流动，", "好想法不再溜走。"];

/** 标题逐字揭示的延迟：与产品转写揭示同一节奏，逗号处小停。 */
const headlineDelays = (() => {
  let delay = 180;
  return headline.map((line) =>
    [...line].map((char) => {
      const current = delay;
      delay += "，。".includes(char) ? 240 : 64;
      return current;
    })
  );
})();
const headlineDone = headlineDelays.flat().at(-1)! + 120;

/** 静态版窗口：首屏时 Hero 底部在视口内，滚动 0 → 约半屏即完全放平。 */
const tiltRange = enterRange(0.92, 0.18);

const rise = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

/** 滚到这里粒子已成像，真实截图开始接手。 */
const HANDOFF = 0.78;

export function Hero() {
  const reduced = useReducedMotion();
  const [lost, setLost] = useState(false);
  const [roomy] = useState(() => window.innerHeight >= 600);
  const field = roomy && !reduced && !lost && supportsVoiceField();
  return <HeroScene key={field ? "field" : "static"} field={field} onLost={() => setLost(true)} />;
}

function HeroScene({ field, onLost }: { field: boolean; onLost: () => void }) {
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const progress = useRef(0);

  const handleProgress = useCallback((value: number, section: HTMLElement) => {
    progress.current = value;
    section.style.setProperty("--handoff", ramp(value, HANDOFF, HANDOFF + 0.08).toFixed(4));
    section.classList.toggle("is-departed", value > 0.1);
    // 浮层与指针倾斜等真实截图就位后才出现。
    stageRef.current?.style.setProperty("--p", ramp(value, 0.86, 0.97).toFixed(4));
  }, []);
  useScrollProgress<HTMLElement>(
    field ? sectionRef : stageRef,
    field ? pinnedRange : tiltRange,
    field ? handleProgress : undefined
  );
  usePointerTilt(stageRef, 3.5);

  return (
    <section
      ref={sectionRef}
      className={`hero fx-hero ${field ? "is-field" : ""}`}
      // 键盘回到首屏按钮时，把已经滚走的首屏文案带回来。
      onFocus={(event) => {
        if (field && progress.current > 0.12 && (event.target as HTMLElement).closest(".hero__content")) {
          window.scrollTo({ top: 0, behavior: "instant" });
        }
      }}
    >
      <div className="fx-hero__pin">
        <div className="hero__ambient hero__ambient--one" />
        <div className="hero__ambient hero__ambient--two" />
        {field && <SoundField progress={progress} stageRef={stageRef} onLost={onLost} />}

        <div className="hero__content">
          <div className="eyebrow-chip fx-rise" style={rise(0)}>
            <span className="status-dot" />
            本地优先 · 为中文会议而生
          </div>
          <h1 className="fx-headline" aria-label={headline.join("")}>
            {headline.map((line, lineIndex) => (
              <span className="fx-headline__line" key={line} aria-hidden="true">
                {[...line].map((char, charIndex) => (
                  <span className="fx-char" key={charIndex} style={rise(headlineDelays[lineIndex][charIndex])}>
                    {char}
                  </span>
                ))}
                {lineIndex === headline.length - 1 && <span className="fx-headline__caret" style={rise(headlineDone)} />}
              </span>
            ))}
          </h1>
          <p className="hero__lede fx-rise" style={rise(headlineDone - 300)}>
            录音、导入、实时转写、AI 校对与多阶段核验纪要，都在同一份轻量文档里完成。
          </p>
          <div className="hero__actions fx-rise" style={rise(headlineDone - 180)}>
            <a className="site-button site-button--primary" href={desktopDownloadHref()} target="_blank" rel="noreferrer">
              <Desktop size={17} weight="bold" /> 下载桌面版
            </a>
            <a className="site-button site-button--ghost" href={siteHref("/pricing/")}>
              查看定价 <ArrowRight size={15} />
            </a>
            <FilmTrigger />
          </div>
          <div className="hero__meta fx-rise" style={rise(headlineDone - 60)} aria-label="平台与隐私特性">
            <span><AppleLogo size={16} weight="fill" /> macOS 14.2+ 已公证</span>
            <span><WindowsLogo size={16} weight="fill" /> Windows 10 22H2+</span>
            <span><LockKey size={16} weight="fill" /> 数据默认留在本机</span>
          </div>
        </div>

        {!field && (
          <div className="fx-wave-band fx-rise" style={rise(120)}>
            <HeroWave progressHost={stageRef} />
          </div>
        )}

        <div ref={stageRef} className="product-stage fx-stage" aria-label="MinuteFlow 桌面端实机界面预览">
          <div className="product-stage__glow" />
          <div className="fx-stage__tilt">
            <div className="product-window fx-window">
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
              <span className="fx-window__glare" aria-hidden="true" />
            </div>
          </div>
          <div className="fx-float fx-float--caption">
            <LiveCaption />
          </div>
          <div className="floating-note fx-float fx-float--private">
            <span className="floating-note__icon floating-note__icon--green"><ShieldCheck size={17} weight="fill" /></span>
            <span><strong>本地优先存储</strong><small>未配置模型绝不上传</small></span>
          </div>
        </div>
      </div>
    </section>
  );
}

type MicState = "idle" | "asking" | "live" | "denied";

/** 画布与「对它说句话」：麦克风只在点击后打开，滚走、切到后台或停止时立即释放。 */
function SoundField({
  progress,
  stageRef,
  onLost
}: {
  progress: React.RefObject<number>;
  stageRef: React.RefObject<HTMLDivElement | null>;
  onLost: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const micRef = useRef<MicrophoneSpectrum | null>(null);
  const mounted = useRef(true);
  const [mic, setMic] = useState<MicState>("idle");
  const [tone, setTone] = useState<Tone>("a");
  const compact = window.innerWidth < 720;

  const fieldRef = useVoiceField(canvasRef, {
    columns: compact ? 260 : 520,
    rows: compact ? 170 : 330,
    image: { light: productWorkspace, dark: productWorkspaceDark },
    layout: (canvas) => {
      const pin = canvas.parentElement!;
      const frame = stageRef.current?.querySelector<HTMLElement>(".fx-window");
      const bar = frame?.querySelector<HTMLElement>(".product-window__bar");
      const height = canvas.clientHeight;
      return {
        rect: frame ? layoutBox(frame, pin) : { x: 0, y: 0, width: 1, height: 1 },
        barHeight: bar?.offsetHeight ?? 0,
        radius: compact ? 12 : 18,
        terrain: { far: height * 0.69, near: height * 1.02, amplitude: height * 0.2 }
      };
    },
    motion: () => {
      const p = progress.current;
      // 地形停留一小段再起飞；成像后淡出，把画面交给真实截图。
      if (p > 0.4) stopMic();
      return { morph: ramp(p, 0.01, HANDOFF), alpha: 1 - ramp(p, HANDOFF + 0.04, HANDOFF + 0.12) };
    },
    onSpeaker: setTone,
    onVisibility: (visible) => { if (!visible) stopMic(); },
    onLost
  });

  const stopMic = useCallback(() => {
    if (!micRef.current) return;
    micRef.current.stop();
    micRef.current = null;
    if (fieldRef.current) fieldRef.current.source = new SyntheticMeeting();
    if (mounted.current) setMic("idle");
  }, [fieldRef]);

  useEffect(() => {
    mounted.current = true;
    const handleHidden = () => { if (document.hidden) stopMic(); };
    document.addEventListener("visibilitychange", handleHidden);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", handleHidden);
      stopMic();
    };
  }, [stopMic]);

  const startMic = async () => {
    setMic("asking");
    try {
      const source = await MicrophoneSpectrum.open();
      // 等待授权期间可能已经离开首屏：拿到也立刻释放。
      if (!mounted.current || !fieldRef.current || progress.current > 0.4) {
        source.stop();
        if (mounted.current) setMic("idle");
        return;
      }
      micRef.current = source;
      fieldRef.current.source = source;
      setMic("live");
    } catch {
      if (mounted.current) setMic("denied");
    }
  };

  const speaker = speakers.find((item) => item.tone === tone)!;
  const live = mic === "live";
  const canListen = typeof navigator.mediaDevices?.getUserMedia === "function";

  return (
    <>
      <canvas ref={canvasRef} className="fx-field" aria-hidden="true" />
      <div className="fx-voicebar fx-rise" style={rise(headlineDone + 120)}>
        {!live && (
          <span className="fx-voicebar__who" data-tone={tone} aria-hidden="true">
            <i />{speaker.name}正在发言
          </span>
        )}
        {canListen && (
          <button type="button" onClick={live ? stopMic : startMic} disabled={mic === "asking"} aria-pressed={live}>
            {live ? <Stop size={14} weight="fill" /> : <Microphone size={15} weight="fill" />}
            {live ? "停止" : mic === "asking" ? "等待授权" : "对它说句话"}
          </button>
        )}
        <span className="fx-voicebar__note" role="status">
          {live && "声音只在本页处理，不录制、不上传"}
          {mic === "denied" && "没拿到麦克风权限，可在浏览器的网站设置里允许"}
        </span>
      </div>
    </>
  );
}
