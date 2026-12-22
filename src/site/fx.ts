/**
 * 官网动效原语：滚动绑定进度、弹簧、指针倾斜、光斑追踪、磁吸按钮与进场显现。
 *
 * 设计原则（与桌面工作台一致）：
 * - 滚动绑定的动画直接跟随滚动位置，不加缓动，保证「滚多少、动多少」的因果感；
 * - 指针驱动的形变走临界阻尼弹簧，松手/离开后自然回位，不做固定时长动画；
 * - 一律尊重「减弱动态效果」：进度固定在终态，弹簧不运行，内容直接可读。
 * 所有逐帧写入都落在 CSS 自定义属性上，不触发 React 重渲染。
 */
import { useEffect, useState } from "react";
import type { RefObject } from "react";

export const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/** 进度 value 在 [from, to] 区间内的局部进度（0–1）。 */
export const ramp = (value: number, from: number, to: number) => clamp((value - from) / (to - from));

export function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** 订阅系统「减弱动态效果」开关。 */
export function useReducedMotion() {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

/**
 * 临界阻尼附近的弹簧积分器（半隐式欧拉，固定子步长）。
 * stiffness / damping 取值与 tokens.css 中 generate-spring-easings 的参数同量级。
 */
export class Spring {
  value: number;
  target: number;
  velocity = 0;

  constructor(initial = 0, private stiffness = 170, private damping = 24) {
    this.value = initial;
    this.target = initial;
  }

  step(dtSeconds: number) {
    let remaining = Math.min(dtSeconds, 0.064);
    while (remaining > 0) {
      const h = Math.min(remaining, 1 / 240);
      const force = -this.stiffness * (this.value - this.target) - this.damping * this.velocity;
      this.velocity += force * h;
      this.value += this.velocity * h;
      remaining -= h;
    }
    return this.value;
  }

  get settled() {
    return Math.abs(this.value - this.target) < 0.001 && Math.abs(this.velocity) < 0.001;
  }
}

/**
 * 逐帧循环：只在元素可见时运行，离开视口立即停帧。
 * tick 返回 false 表示本轮已静止，可暂停直到 wake() 被调用。
 */
export function createFrameLoop(tick: (dtSeconds: number, now: number) => boolean | void) {
  let frame = 0;
  let last = 0;
  let running = false;
  const loop = (now: number) => {
    const dt = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const keepGoing = tick(dt, now);
    if (keepGoing === false) {
      running = false;
      last = 0;
      return;
    }
    frame = requestAnimationFrame(loop);
  };
  return {
    wake() {
      if (running) return;
      running = true;
      frame = requestAnimationFrame(loop);
    },
    stop() {
      running = false;
      last = 0;
      cancelAnimationFrame(frame);
    }
  };
}

type ProgressRange = (rect: DOMRect, viewportHeight: number) => number;

/** 置顶滚动：容器顶部贴到视口顶 → 容器底部贴到视口底，进度 0 → 1。 */
export const pinnedRange: ProgressRange = (rect, vh) => clamp(-rect.top / Math.max(1, rect.height - vh));

/** 进入视口：元素顶部从 startAt·vh 滚到 endAt·vh，进度 0 → 1。 */
export const enterRange = (startAt: number, endAt: number): ProgressRange => (rect, vh) =>
  clamp((vh * startAt - rect.top) / (vh * (startAt - endAt)));

/**
 * 把元素的滚动进度写到 --p（0–1）。onProgress 可额外处理离散状态（如当前步骤）。
 * 减弱动态效果时进度固定为 1（终态），内容直接完整呈现。
 */
export function useScrollProgress<T extends HTMLElement>(
  ref: RefObject<T | null>,
  range: ProgressRange,
  onProgress?: (progress: number, element: T) => void
) {
  const reduced = useReducedMotion();
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (reduced) {
      element.style.setProperty("--p", "1");
      onProgress?.(1, element);
      return;
    }
    let frame = 0;
    let lastValue = -1;
    const measure = () => {
      frame = 0;
      const value = range(element.getBoundingClientRect(), window.innerHeight);
      if (Math.abs(value - lastValue) < 0.0005) return;
      lastValue = value;
      element.style.setProperty("--p", value.toFixed(4));
      onProgress?.(value, element);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
    // range / onProgress 由调用方以模块级常量或稳定回调提供。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, reduced]);
}

/** 元素是否在视口内（rootMargin 预留缓冲，进入前就开始准备）。 */
export function useInView<T extends Element>(ref: RefObject<T | null>, rootMargin = "120px 0px") {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

export const finePointer = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;

/**
 * 指针倾斜：指针在元素上的位置映射为 --rx / --ry（度），离开后弹簧回正。
 * 只对精细指针生效，触屏不会因为滚动手势误触发倾斜。
 */
export function usePointerTilt<T extends HTMLElement>(ref: RefObject<T | null>, maxDegrees = 5) {
  const reduced = useReducedMotion();
  useEffect(() => {
    const element = ref.current;
    if (!element || reduced || !finePointer()) return;
    const rx = new Spring(0, 120, 18);
    const ry = new Spring(0, 120, 18);
    const loop = createFrameLoop((dt) => {
      element.style.setProperty("--rx", rx.step(dt).toFixed(3));
      element.style.setProperty("--ry", ry.step(dt).toFixed(3));
      return !(rx.settled && ry.settled);
    });
    const handleMove = (event: PointerEvent) => {
      const rect = element.getBoundingClientRect();
      const nx = (event.clientX - rect.left) / rect.width - 0.5;
      const ny = (event.clientY - rect.top) / rect.height - 0.5;
      rx.target = nx * maxDegrees * 2;
      ry.target = -ny * maxDegrees * 2;
      loop.wake();
    };
    const handleLeave = () => {
      rx.target = 0;
      ry.target = 0;
      loop.wake();
    };
    element.addEventListener("pointermove", handleMove);
    element.addEventListener("pointerleave", handleLeave);
    return () => {
      loop.stop();
      element.removeEventListener("pointermove", handleMove);
      element.removeEventListener("pointerleave", handleLeave);
    };
  }, [ref, reduced, maxDegrees]);
}

/**
 * 光斑追踪：容器内每张卡片得到相对自身的 --sx / --sy（px）与 --glow（0/1），
 * 让高光像一盏手电在整片网格上滑过，而不是每张卡片各自独立。
 */
export function useSpotlight<T extends HTMLElement>(ref: RefObject<T | null>, itemSelector: string) {
  useEffect(() => {
    const container = ref.current;
    if (!container || !finePointer()) return;
    let frame = 0;
    let lastEvent: PointerEvent | null = null;
    const paint = () => {
      frame = 0;
      if (!lastEvent) return;
      for (const item of container.querySelectorAll<HTMLElement>(itemSelector)) {
        const rect = item.getBoundingClientRect();
        item.style.setProperty("--sx", `${(lastEvent.clientX - rect.left).toFixed(1)}px`);
        item.style.setProperty("--sy", `${(lastEvent.clientY - rect.top).toFixed(1)}px`);
      }
    };
    const handleMove = (event: PointerEvent) => {
      lastEvent = event;
      container.style.setProperty("--glow", "1");
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const handleLeave = () => container.style.setProperty("--glow", "0");
    container.addEventListener("pointermove", handleMove);
    container.addEventListener("pointerleave", handleLeave);
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener("pointermove", handleMove);
      container.removeEventListener("pointerleave", handleLeave);
    };
  }, [ref, itemSelector]);
}

/**
 * 磁吸按钮：指针靠近时按钮朝指针偏移（写 CSS translate 属性，不与 :hover/:active 的 transform 冲突），
 * 离开后弹簧回位。作用于容器内所有匹配元素。
 */
export function useMagnetic<T extends HTMLElement>(ref: RefObject<T | null>, selector = ".site-button", strength = 0.22) {
  const reduced = useReducedMotion();
  useEffect(() => {
    const container = ref.current;
    if (!container || reduced || !finePointer()) return;
    const cleanups: (() => void)[] = [];
    for (const button of container.querySelectorAll<HTMLElement>(selector)) {
      const x = new Spring(0, 220, 20);
      const y = new Spring(0, 220, 20);
      const loop = createFrameLoop((dt) => {
        button.style.translate = `${x.step(dt).toFixed(2)}px ${y.step(dt).toFixed(2)}px`;
        return !(x.settled && y.settled);
      });
      const handleMove = (event: PointerEvent) => {
        const rect = button.getBoundingClientRect();
        x.target = (event.clientX - (rect.left + rect.width / 2)) * strength;
        y.target = (event.clientY - (rect.top + rect.height / 2)) * strength;
        loop.wake();
      };
      const handleLeave = () => {
        x.target = 0;
        y.target = 0;
        loop.wake();
      };
      button.addEventListener("pointermove", handleMove);
      button.addEventListener("pointerleave", handleLeave);
      cleanups.push(() => {
        loop.stop();
        button.style.translate = "";
        button.removeEventListener("pointermove", handleMove);
        button.removeEventListener("pointerleave", handleLeave);
      });
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [ref, reduced, selector, strength]);
}

/**
 * 进场显现：容器内 [data-reveal] 元素首次进入视口时加 .is-revealed。
 * 容器先加 .fx-armed 才隐藏未显现的元素——脚本未运行时内容始终可见。
 */
export function useReveal<T extends HTMLElement>(ref: RefObject<T | null>) {
  useEffect(() => {
    const container = ref.current;
    if (!container || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add("is-revealed");
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: "0px 0px -12% 0px", threshold: 0.08 }
    );
    container.querySelectorAll("[data-reveal]").forEach((node) => observer.observe(node));
    container.classList.add("fx-armed");
    return () => observer.disconnect();
  }, [ref]);
}

/** 读取 CSS 解析后的颜色（light-dark() 只在计算值里才会落成具体色）。 */
export function resolveColor(element: Element, cssValue: string) {
  const probe = document.createElement("span");
  probe.style.color = cssValue;
  probe.style.display = "none";
  element.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

export const prefersDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

/** 元素在 ancestor 内的布局位置（offset 链累加，忽略 transform）。 */
export function layoutBox(element: HTMLElement, ancestor: HTMLElement) {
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

/** 系统浅/深色切换时回调（画布需要重新取色）。 */
export function onColorSchemeChange(callback: () => void) {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

/** 把 rgb()/rgba() 字符串换成指定透明度，供画布逐元素调整 alpha。 */
export function withAlpha(color: string, alpha: number) {
  const match = color.match(/[\d.]+/g);
  if (!match || match.length < 3) return color;
  return `rgba(${match[0]}, ${match[1]}, ${match[2]}, ${alpha})`;
}
