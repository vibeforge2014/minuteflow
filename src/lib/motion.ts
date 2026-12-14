/**
 * 交互动效原语：让界面变化表达「空间」与「同一对象的形变」，而不是凭空切换。
 *
 * 1. withViewTransition —— 离散的视图切换（换会议、切标签页）。基于 View Transitions API：
 *    浏览器先截取旧画面，再同步提交 React 更新，最后按 CSS 里的方向类型播放进出场。
 *    方向由调用方给出（列表往下 → 新内容从下方进入），保持空间关系一致。
 * 2. rememberMorphOrigin / morphFromOrigin —— 跨组件的形态延续（「开始录音」按钮 → 录音条）。
 *    发起方记录自己的屏幕位置与圆角，接收方挂载时以 clip-path 从这个形状展开到完整尺寸。
 *    clip-path 不缩放内容，文字与图标不会被拉伸，观感接近 Dynamic Island 的展开。
 *
 * 一律尊重「减弱动态效果」：系统开启后直接提交更新、不播放形变。
 */
import { flushSync } from "react-dom";

type ViewTransitionDocument = Document & {
  startViewTransition?: (
    options: (() => void) | { update: () => void; types?: string[] }
  ) => { finished: Promise<void> };
};

export function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** 读取 tokens.css 中由真实弹簧生成的缓动与时长。 */
export function springToken(name: "snappy" | "smooth" | "bouncy" | "morph") {
  const style = getComputedStyle(document.documentElement);
  const easing = style.getPropertyValue(`--spring-${name}`).trim() || "cubic-bezier(0.2, 0, 0, 1)";
  const duration = parseFloat(style.getPropertyValue(`--spring-${name}-duration`)) || 420;
  return { easing, duration };
}

/**
 * 在视图切换中提交一次 React 更新。types 会成为 :active-view-transition-type() 的匹配值，
 * CSS 据此决定哪些区域参与以及往哪个方向移动。
 */
export function withViewTransition(update: () => void, types: string[] = [], shared?: SharedElement) {
  const doc = document as ViewTransitionDocument;
  if (!doc.startViewTransition || prefersReducedMotion() || document.visibilityState === "hidden") {
    update();
    return;
  }
  // 共享元素：旧画面里由 from 承担这个名字，提交更新后再交给 to。同一时刻只能有一个元素
  // 持有同名 view-transition-name，否则整次转场会被浏览器放弃。
  const from = shared?.from instanceof HTMLElement ? shared.from : null;
  let to: HTMLElement | null = null;
  if (from && shared) from.style.viewTransitionName = shared.name;
  const commit = () => {
    if (from) from.style.viewTransitionName = "";
    flushSync(update);
    if (!shared) return;
    to = document.querySelector<HTMLElement>(shared.to);
    if (to && from) to.style.viewTransitionName = shared.name;
  };
  const release = () => {
    if (from) from.style.viewTransitionName = "";
    if (to) to.style.viewTransitionName = "";
  };
  try {
    let transition: { finished: Promise<void> };
    try {
      transition = doc.startViewTransition({ update: commit, types });
    } catch {
      // 不支持 types 的旧实现：退化为无方向的视图切换。
      transition = doc.startViewTransition(commit);
    }
    transition.finished.then(release, release);
  } catch {
    release();
    update();
  }
}

/** 跨区域的共享元素：from 是旧画面中的元素，to 是新画面中接替它的元素选择器。 */
export type SharedElement = { name: string; from: Element | null; to: string };

type MorphOrigin = { rect: DOMRect; radius: number; at: number };
const origins = new Map<string, MorphOrigin>();

/** 发起方：记录形变起点（屏幕坐标与圆角）。 */
export function rememberMorphOrigin(key: string, element: Element | null) {
  if (!element) return;
  const radius = parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
  origins.set(key, { rect: element.getBoundingClientRect(), radius, at: performance.now() });
}

/** 接收方：取出并消费起点；超过 maxAgeMs 视为过期（期间可能经历了权限弹窗等打断）。 */
export function takeMorphOrigin(key: string, maxAgeMs = 4000) {
  const origin = origins.get(key);
  origins.delete(key);
  if (!origin || performance.now() - origin.at > maxAgeMs) return null;
  return origin;
}

/**
 * 让 element 从 origin 的形状展开到自身完整尺寸。
 * 外形用 clip-path 插值（含圆角），内容稍后淡入，避免展开初期挤在小形状里。
 */
export function morphFromOrigin(element: HTMLElement, origin: MorphOrigin) {
  if (prefersReducedMotion() || typeof element.animate !== "function") return;
  const target = element.getBoundingClientRect();
  if (!target.width || !target.height) return;
  const top = Math.max(0, origin.rect.top - target.top);
  const left = Math.max(0, origin.rect.left - target.left);
  const right = Math.max(0, target.right - origin.rect.right);
  const bottom = Math.max(0, target.bottom - origin.rect.bottom);
  const finalRadius = getComputedStyle(element).borderTopLeftRadius || "0px";
  const { easing, duration } = springToken("morph");
  element.animate(
    [
      { clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px round ${origin.radius}px)` },
      { clipPath: `inset(0px 0px 0px 0px round ${finalRadius})` }
    ],
    { duration, easing }
  );
  const content = [...element.children] as HTMLElement[];
  for (const child of content) {
    child.animate(
      [{ opacity: 0, transform: "scale(0.96)" }, { opacity: 1, transform: "none" }],
      { duration: duration * 0.6, delay: duration * 0.12, easing: springToken("smooth").easing, fill: "backwards" }
    );
  }
}

/**
 * 跟随到底部的弹簧滚动：新内容撑高列表时，视口像被轻轻带上去，而不是一帧跳到底。
 * 临界阻尼弹簧，每帧重新读取目标（滚动途中又来新字也能连续追上）；用户一旦滚轮/触摸/按键，
 * 立刻把控制权还给手指。onProgrammaticScroll 在每次程序滚动前调用，供调用方屏蔽「用户脱离跟随」判定。
 */
export function createBottomFollower(element: HTMLElement, onProgrammaticScroll: () => void, onUserTakeover?: () => void) {
  let frame: number | null = null;
  let position = 0;
  let velocity = 0;
  let last = 0;
  const omega = 13;

  const cancel = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  const step = (now: number) => {
    const dt = Math.min(0.034, Math.max(0.001, (now - last) / 1000));
    last = now;
    const target = Math.max(0, element.scrollHeight - element.clientHeight);
    const distance = target - position;
    velocity += (omega * omega * distance - 2 * omega * velocity) * dt;
    position += velocity * dt;
    onProgrammaticScroll();
    if (Math.abs(distance) < 0.5 && Math.abs(velocity) < 8) {
      element.scrollTop = target;
      frame = null;
      return;
    }
    element.scrollTop = position;
    frame = requestAnimationFrame(step);
  };
  const userTakesOver = () => {
    cancel();
    onUserTakeover?.();
  };
  element.addEventListener("wheel", userTakesOver, { passive: true });
  element.addEventListener("pointerdown", userTakesOver);
  element.addEventListener("touchstart", userTakesOver, { passive: true });
  element.addEventListener("keydown", userTakesOver);

  return {
    get running() {
      return frame !== null;
    },
    follow() {
      if (prefersReducedMotion()) {
        onProgrammaticScroll();
        element.scrollTop = element.scrollHeight;
        return;
      }
      if (frame !== null) return;
      position = element.scrollTop;
      velocity = 0;
      last = performance.now();
      frame = requestAnimationFrame(step);
    },
    cancel,
    dispose() {
      cancel();
      element.removeEventListener("wheel", userTakesOver);
      element.removeEventListener("pointerdown", userTakesOver);
      element.removeEventListener("touchstart", userTakesOver);
      element.removeEventListener("keydown", userTakesOver);
    }
  };
}
