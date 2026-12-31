import { ArrowClockwise, GearSix, HardDrives, ShieldCheck, Sparkle, Waveform } from "@phosphor-icons/react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SettingsTab } from "./profile-catalog";

export const SETTINGS_PAGES = [
  { id: "general", title: "通用设置", description: "会议偏好、常用术语与应用授权。", icon: GearSix },
  { id: "transcription", title: "转录设置", description: "将会议录音转为逐字稿。", icon: Waveform },
  { id: "llm", title: "AI 总结", description: "从逐字稿提炼结论、决策与行动项。", icon: Sparkle },
  { id: "space", title: "存储空间", description: "录音、模型与缓存占用的空间。", icon: HardDrives },
  { id: "storage", title: "隐私与权限", description: "录音保留、外部助手与系统权限。", icon: ShieldCheck },
  { id: "updates", title: "软件更新", description: "获取 MinuteFlow 的最新版本。", icon: ArrowClockwise }
] as const;

type PillMetrics = { top: number; height: number; ready: boolean };

export function SettingsNavigation({ value, onChange, disabled, showUpdates, updateReady = false }: {
  value: SettingsTab; onChange(value: SettingsTab): void; disabled: boolean; showUpdates: boolean; updateReady?: boolean;
}) {
  const pages = SETTINGS_PAGES.filter((page) => page.id !== "updates" || showUpdates);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef(new Map<SettingsTab, HTMLButtonElement>());
  const hasMeasuredRef = useRef(false);
  const [activePill, setActivePill] = useState<PillMetrics>({ top: 0, height: 38, ready: false });
  const [hoverPill, setHoverPill] = useState<PillMetrics>({ top: 0, height: 38, ready: false });
  const [animatePill, setAnimatePill] = useState(false);

  const measureButton = useCallback((id: SettingsTab): PillMetrics | null => {
    const button = buttonRefs.current.get(id);
    if (!button) return null;
    return { top: button.offsetTop, height: button.offsetHeight, ready: true };
  }, []);

  // 弹簧滑动选中胶囊：首次测量静默落位，后续切换沿轨道做物理弹簧位移。
  useLayoutEffect(() => {
    const metrics = measureButton(value);
    if (!metrics) return;
    if (hasMeasuredRef.current) setAnimatePill(true);
    hasMeasuredRef.current = true;
    setActivePill(metrics);
  }, [value, showUpdates, measureButton]);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const metrics = measureButton(value);
      if (metrics) setActivePill(metrics);
    });
    observer.observe(group);
    return () => observer.disconnect();
  }, [value, measureButton]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const currentIndex = pages.findIndex((page) => page.id === value);
    if (currentIndex < 0) return;
    event.preventDefault();
    const nextIndex = (currentIndex + (event.key === "ArrowDown" ? 1 : -1) + pages.length) % pages.length;
    const nextPage = pages[nextIndex];
    onChange(nextPage.id);
    buttonRefs.current.get(nextPage.id)?.focus();
  };

  return (
    <nav className="settings-nav" aria-label="设置分类">
      <div className="settings-nav__title"><span id="settings-dialog-title">设置</span></div>
      <div
        ref={groupRef}
        className="settings-nav__group"
        onKeyDown={handleKeyDown}
        onPointerLeave={() => setHoverPill((prev) => (prev.ready ? { ...prev, ready: false } : prev))}
      >
        <span
          aria-hidden="true"
          className={`settings-nav__hover${hoverPill.ready ? " is-visible" : ""}`}
          style={{ transform: `translate3d(0, ${hoverPill.top}px, 0)`, height: `${hoverPill.height}px` }}
        />
        <span
          aria-hidden="true"
          className={`settings-nav__indicator${activePill.ready ? " is-ready" : ""}${animatePill ? " is-animated" : ""}`}
          style={{ transform: `translate3d(0, ${activePill.top}px, 0)`, height: `${activePill.height}px` }}
        />
        {pages.map(({ id, title, icon: Icon }) => {
          const active = value === id;
          return (
            <button
              key={id}
              ref={(node) => {
                if (node) buttonRefs.current.set(id, node);
                else buttonRefs.current.delete(id);
              }}
              type="button"
              disabled={disabled}
              aria-current={active ? "page" : undefined}
              className={active ? "is-active" : ""}
              onPointerEnter={() => {
                const metrics = measureButton(id);
                if (metrics) setHoverPill(metrics);
              }}
              onClick={() => onChange(id)}
            >
              <Icon size={18} weight={active ? "duotone" : "regular"} />
              <span>{title}</span>
              {id === "updates" && updateReady && <span className="sidebar-update-dot" aria-label="有新版本待重启更新" />}
            </button>
          );
        })}
      </div>
      <div className="settings-nav__brand"><Waveform size={17} weight="duotone" /><span>MinuteFlow</span></div>
    </nav>
  );
}
