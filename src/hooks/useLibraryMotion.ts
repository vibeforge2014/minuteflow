/**
 * 会议库列表的动效原语。所有逐帧写入都落在 DOM / CSS 自定义属性上，不触发 React 重渲染。
 *
 * - useListFlip：列表重排（收藏置顶、改主题、新会议插入、删掉一行）时，每个 [data-flip-key]
 *   从旧位置弹簧滑到新位置——还是那一行，只是换了位置（对象连续性）。换范围（切主题 / 搜索）
 *   时新出现的行依次显现；同一范围内新出现的行（新会议）放大淡入并扫过一道高光。
 * - useSelectionMorph：选中底板跟着选中项走——从上一次选中的矩形形变到新行，不是旧行熄灭新行亮起。
 * - useHoverPlate：一块悬停底板在行间弹簧滑动，底板里有一盏跟随指针的柔光。
 * - useStickyHeads：分组标题吸顶时补一条细分隔线，列表上下有更多内容时边缘渐隐。
 * - useRowSwipe：触控板双指横扫一行，行随手指移动；松手后按位移决定执行（收藏 / 移到最近删除）还是弹回。
 *
 * 一律尊重「减弱动态效果」：不做位移动画，横扫手势关闭（改用悬停按钮、右键菜单与快捷键）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { prefersReducedMotion, springToken } from "../lib/motion";
import { parseTranslate, resolveSwipe, staggerDelay, swipeDisplay, type SwipeAction } from "../lib/list-motion";

type Box = { x: number; y: number; stuck: boolean };

const flipAnimations = new WeakMap<HTMLElement, Animation>();

function finePointer() {
  return window.matchMedia?.("(hover: hover) and (pointer: fine)").matches === true;
}

/**
 * 元素相对滚动容器「内容」的布局坐标：沿 offsetParent 链累加，不受 transform（入场缩放、
 * 正在进行的 FLIP）影响；用户在两次提交之间滚动也不会被误判为位移。
 */
function contentBox(container: HTMLElement, containerRect: DOMRect, element: HTMLElement): Box {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = element;
  while (node && node !== container) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  const sticky = element.dataset.flipSticky !== undefined;
  const rect = sticky || node !== container ? element.getBoundingClientRect() : null;
  if (node !== container && rect) {
    x = rect.left - containerRect.left + container.scrollLeft;
    y = rect.top - containerRect.top + container.scrollTop;
  }
  return {
    x,
    y,
    stuck: Boolean(rect) && sticky && rect!.top - containerRect.top <= 1 && container.scrollTop > 0
  };
}

/** 正在进行的 FLIP 位移此刻的偏移量（与 useListFlip 写入的属性对应）。 */
function readOffset(element: HTMLElement) {
  const style = getComputedStyle(element);
  if (element.dataset.flipSticky !== undefined) return parseTranslate(style.translate);
  return { x: Number.parseFloat(style.left) || 0, y: Number.parseFloat(style.top) || 0 };
}

export function useListFlip(containerRef: RefObject<HTMLElement | null>, scope: string) {
  const previous = useRef<Map<string, Box> | null>(null);
  const previousScope = useRef(scope);
  const primed = useRef<Map<string, DOMRect> | null>(null);
  const suspendedUntil = useRef(0);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      previous.current = null;
      return;
    }
    const elements = Array.from(container.querySelectorAll<HTMLElement>("[data-flip-key]"));
    const reduced = prefersReducedMotion();
    const before = previous.current;
    const visualBefore = primed.current;
    primed.current = null;
    const scopeChanged = before !== null && previousScope.current !== scope;
    const animate = before !== null && !reduced && performance.now() >= suspendedUntil.current;

    // 被打断的位移动画：记下它此刻的偏移，作为新动画的起点，再取消它以量出真实布局位置。
    const carried = new Map<HTMLElement, { x: number; y: number }>();
    for (const element of elements) {
      const running = flipAnimations.get(element);
      if (!running) continue;
      if (running.playState === "running") carried.set(element, readOffset(element));
      running.cancel();
      flipAnimations.delete(element);
    }

    const containerRect = container.getBoundingClientRect();
    const next = new Map<string, Box>();
    const spring = animate ? springToken("snappy") : null;
    const settle = animate ? springToken("smooth") : null;
    let entering = 0;
    let moved = false;

    for (const element of elements) {
      const key = element.dataset.flipKey!;
      const box = contentBox(container, containerRect, element);
      next.set(key, box);
      if (!animate || !spring || !settle) continue;

      const old = visualBefore?.get(key);
      const prior = before.get(key);
      let dx = 0;
      let dy = 0;
      if (old) {
        const rect = element.getBoundingClientRect();
        dx = old.left - rect.left;
        dy = old.top - rect.top;
      } else if (prior) {
        if (prior.stuck || box.stuck) continue;
        const offset = carried.get(element) ?? { x: 0, y: 0 };
        dx = prior.x + offset.x - box.x;
        dy = prior.y + offset.y - box.y;
      } else if (element.dataset.flipEnter !== "off") {
        if (scopeChanged) {
          // 换范围：新出现的行像从纸面浮起，依次显现。
          element.animate(
            [
              { opacity: 0, transform: "translateY(7px) scale(.985)", filter: "blur(3px)" },
              { opacity: 1, transform: "none", filter: "none" }
            ],
            { duration: settle.duration, easing: settle.easing, delay: staggerDelay(entering), fill: "backwards" }
          );
          entering += 1;
        } else {
          // 同一范围内新出现（新会议）：放大淡入，再扫过一道高光交代「这是刚来的」。
          element.animate(
            [
              { opacity: 0, transform: "scale(.94)", filter: "blur(4px)" },
              { opacity: 1, transform: "none", filter: "none" }
            ],
            { duration: settle.duration, easing: settle.easing }
          );
          element.classList.add("is-fresh");
          window.setTimeout(() => element.classList.remove("is-fresh"), 1600);
        }
        continue;
      }
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      moved = true;
      if (Math.abs(dy) > container.clientHeight * 3) continue;
      // 普通行用相对定位的 top/left 位移：不新建层叠上下文，选中底板始终铺在所有行之下；
      // 吸顶标题的 top 被 sticky 占用，改用 translate。
      const frames = element.dataset.flipSticky === undefined
        ? [{ left: `${dx}px`, top: `${dy}px` }, { left: "0px", top: "0px" }]
        : [{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }];
      const animation = element.animate(frames, { duration: spring.duration, easing: spring.easing });
      flipAnimations.set(element, animation);
      // 跨越一行以上的位移：抬起这一行（CSS 给它底色与投影），落位后放下。
      const flying = Math.abs(dy) > element.offsetHeight * 1.2;
      element.classList.toggle("is-flying", flying);
      const land = () => {
        if (flipAnimations.get(element) !== animation) return;
        flipAnimations.delete(element);
        element.classList.remove("is-flying");
      };
      animation.onfinish = land;
      animation.oncancel = land;
    }

    // 行在指针下方移走了：悬停底板先隐去，等下一次指针移动再落到新的行上。
    if (moved) hideHoverPlate(container);
    previous.current = next;
    previousScope.current = scope;
  });

  return {
    /** 在一次会改变滚动/换行方式的状态切换前调用：下一次提交以屏幕坐标计算位移。 */
    prime: useCallback(() => {
      const container = containerRef.current;
      if (!container || prefersReducedMotion()) return;
      const map = new Map<string, DOMRect>();
      for (const element of container.querySelectorAll<HTMLElement>("[data-flip-key]")) {
        map.set(element.dataset.flipKey!, element.getBoundingClientRect());
      }
      primed.current = map;
    }, [containerRef]),
    /** 由 CSS 过渡驱动布局（折叠分组）期间暂停 FLIP，避免与过渡叠加。 */
    suspend: useCallback((ms: number) => {
      suspendedUntil.current = performance.now() + ms;
    }, [])
  };
}

type PlateRect = { x: number; y: number; width: number; height: number };

/**
 * 选中底板（.lib-plate）渲染在选中行内，随行一起滚动、折叠、FLIP；选中项变化时，
 * 新底板从上一块底板的矩形弹簧形变到自己的位置。指针/键盘按下时先记下当前底板，
 * 保证起点是用户此刻看到的位置。
 */
export function useSelectionMorph(containerRef: RefObject<HTMLElement | null>, selectedId: string | null) {
  const last = useRef<PlateRect | null>(null);
  const lastId = useRef(selectedId);

  const measure = useCallback((): PlateRect | null => {
    const container = containerRef.current;
    const plate = container?.querySelector<HTMLElement>(".lib-plate");
    if (!container || !plate || plate.closest("[inert]")) return null;
    const box = container.getBoundingClientRect();
    const rect = plate.getBoundingClientRect();
    return {
      x: rect.left - box.left + container.scrollLeft,
      y: rect.top - box.top + container.scrollTop,
      width: rect.width,
      height: rect.height
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const plate = container?.querySelector<HTMLElement>(".lib-plate");
    const now = measure();
    const from = last.current;
    if (plate && now && from && lastId.current !== selectedId && !prefersReducedMotion()) {
      const spring = springToken("snappy");
      plate.animate(
        [
          { transform: `translate(${from.x - now.x}px, ${from.y - now.y}px)`, width: `${from.width}px`, height: `${from.height}px` },
          { transform: "none", width: `${now.width}px`, height: `${now.height}px` }
        ],
        { duration: spring.duration, easing: spring.easing }
      );
    } else if (plate && !from && lastId.current !== selectedId) {
      plate.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
    }
    lastId.current = selectedId;
    last.current = now;
  }, [selectedId, measure, containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const record = () => {
      const rect = measure();
      if (rect) last.current = rect;
    };
    container.addEventListener("pointerdown", record, true);
    container.addEventListener("keydown", record, true);
    return () => {
      container.removeEventListener("pointerdown", record, true);
      container.removeEventListener("keydown", record, true);
    };
  }, [containerRef, measure]);
}

export function hideHoverPlate(container: HTMLElement | null) {
  const plate = container?.querySelector<HTMLElement>(".lib-hover-plate");
  if (plate) plate.dataset.state = "hidden";
}

/** 悬停底板：只在精确指针设备上启用；选中行自己有底板，悬停到它时悬停底板淡出。 */
export function useHoverPlate(containerRef: RefObject<HTMLElement | null>, plateRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const container = containerRef.current;
    const plate = plateRef.current;
    if (!container || !plate || !finePointer()) return;
    let frame = 0;
    let pointer: { x: number; y: number; target: Element | null } | null = null;
    let current: HTMLElement | null = null;

    const hide = () => {
      current = null;
      plate.dataset.state = "hidden";
    };

    const paint = () => {
      frame = 0;
      if (!pointer) return;
      const item = pointer.target?.closest<HTMLElement>(".lib-item");
      if (!item || !container.contains(item) || item.classList.contains("is-selected") || item.classList.contains("is-swiping") || item.closest("[inert]")) {
        hide();
        return;
      }
      const box = container.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      const x = rect.left - box.left + container.scrollLeft;
      const y = rect.top - box.top + container.scrollTop;
      const wasHidden = plate.dataset.state !== "shown";
      if (wasHidden) plate.dataset.state = "placing";
      plate.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      plate.style.width = `${rect.width}px`;
      plate.style.height = `${rect.height}px`;
      plate.style.setProperty("--mx", `${(pointer.x - rect.left).toFixed(1)}px`);
      plate.style.setProperty("--my", `${(pointer.y - rect.top).toFixed(1)}px`);
      if (wasHidden || current !== item) {
        current = item;
        if (wasHidden) {
          // 先无过渡落位，下一帧再开过渡淡入，避免从上一次的位置斜飞过来。
          requestAnimationFrame(() => {
            if (plate.dataset.state === "placing") plate.dataset.state = "shown";
          });
        }
      }
    };

    const onMove = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY, target: event.target as Element | null };
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onLeave = () => {
      pointer = null;
      cancelAnimationFrame(frame);
      frame = 0;
      hide();
    };
    const onScroll = () => {
      if (pointer) pointer = { ...pointer, target: document.elementFromPoint(pointer.x, pointer.y) };
      if (!frame) frame = requestAnimationFrame(paint);
    };
    container.addEventListener("pointermove", onMove);
    container.addEventListener("pointerleave", onLeave);
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("dragstart", onLeave);
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerleave", onLeave);
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("dragstart", onLeave);
    };
  }, [containerRef, plateRef]);
}

/** 吸顶标题与滚动边缘：data-stuck 给吸住的组标题，data-edge 告诉 CSS 上下是否还有内容。 */
export function useStickyHeads(containerRef: RefObject<HTMLElement | null>) {
  const update = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const top = container.scrollTop;
    for (const section of container.querySelectorAll<HTMLElement>(".lib-group")) {
      const head = section.querySelector<HTMLElement>(".lib-group__head");
      if (!head) continue;
      const stuck = top > section.offsetTop + 0.5 && top < section.offsetTop + section.offsetHeight - head.offsetHeight;
      if ((head.dataset.stuck === "true") !== stuck) head.dataset.stuck = String(stuck);
    }
    const atTop = top <= 1;
    const atBottom = top + container.clientHeight >= container.scrollHeight - 1;
    const edge = atTop && atBottom ? "none" : atTop ? "bottom" : atBottom ? "top" : "both";
    if (container.dataset.edge !== edge) container.dataset.edge = edge;
  }, [containerRef]);

  useLayoutEffect(() => update());

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    container.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [containerRef, update]);
}

const SWIPE_IDLE_MS = 150;

/**
 * 触控板横扫：横向分量占优的 wheel 事件驱动行的 .lib-item__slide 一比一跟手，越界橡皮筋；
 * 停止输入（含系统惯性滚动结束）即视为松手：越过阈值执行动作，否则以 bouncy 弹簧回位。
 * 删除时行继续沿手势方向飞出，交给 onCommit 收起高度并真正删除。
 */
export function useRowSwipe(
  containerRef: RefObject<HTMLElement | null>,
  onCommit: (id: string, action: SwipeAction, item: HTMLElement) => void
) {
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let gesture: { item: HTMLElement; slide: HTMLElement; width: number; raw: number; display: number } | null = null;
    let idle = 0;

    const cleanup = (item: HTMLElement, slide: HTMLElement) => {
      item.classList.remove("is-swiping");
      delete item.dataset.swipe;
      delete item.dataset.armed;
      slide.style.translate = "";
      item.style.removeProperty("--swipe-progress");
    };

    const release = () => {
      const current = gesture;
      gesture = null;
      if (!current) return;
      const { item, slide, width, display } = current;
      const action = resolveSwipe(display, width);
      const id = item.dataset.flipKey;
      if (action === "delete" && id) {
        const fly = slide.animate(
          [{ translate: `${display}px 0` }, { translate: `${-width - 24}px 0` }],
          { duration: 200, easing: "cubic-bezier(0.3, 0, 0.8, 0.15)", fill: "forwards" }
        );
        fly.onfinish = () => commitRef.current(id, action, item);
        return;
      }
      const bouncy = springToken("bouncy");
      const back = slide.animate(
        [{ translate: `${display}px 0` }, { translate: "0 0" }],
        { duration: bouncy.duration, easing: bouncy.easing }
      );
      slide.style.translate = "";
      if (action === "favorite" && id) commitRef.current(id, action, item);
      back.onfinish = () => cleanup(item, slide);
      back.oncancel = () => cleanup(item, slide);
    };

    const onWheel = (event: WheelEvent) => {
      if (prefersReducedMotion() || event.ctrlKey) return;
      if (!gesture) {
        if (Math.abs(event.deltaX) < 2 || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.2) return;
        const item = (event.target as Element | null)?.closest<HTMLElement>(".lib-item");
        const slide = item?.querySelector<HTMLElement>(".lib-item__slide");
        if (!item || !slide || item.closest("[inert]") || item.dataset.exiting) return;
        slide.getAnimations().forEach((animation) => animation.cancel());
        item.classList.add("is-swiping");
        gesture = { item, slide, width: slide.offsetWidth, raw: 0, display: 0 };
      }
      event.preventDefault();
      const deltaX = event.deltaMode === 1 ? event.deltaX * 16 : event.deltaX;
      gesture.raw -= deltaX;
      gesture.display = swipeDisplay(gesture.raw, gesture.width);
      const { item, slide, width, display } = gesture;
      slide.style.translate = `${display}px 0`;
      item.style.setProperty("--swipe-progress", Math.min(1, Math.abs(display) / (width * 0.36)).toFixed(3));
      item.dataset.swipe = display >= 0 ? "right" : "left";
      item.dataset.armed = String(resolveSwipe(display, width) !== null);
      window.clearTimeout(idle);
      idle = window.setTimeout(release, SWIPE_IDLE_MS);
    };

    container.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearTimeout(idle);
      container.removeEventListener("wheel", onWheel);
      if (gesture) cleanup(gesture.item, gesture.slide);
    };
  }, [containerRef]);
}
