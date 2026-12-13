/**
 * 可交互的「甩走」手势：拖多少，元素就跟多少；松手后按位置 + 速度投影决定飞走还是弹回。
 *
 * - 只在 dismissDirection 方向（向上 / 向下）及水平方向上跟手；反方向用橡皮筋阻尼，越拉越难。
 * - 投影距离 = 当前位移 + 速度 × 0.2s（iOS 式惯性投影），超过阈值才算甩走，轻轻一拨也能甩出。
 * - 飞走沿松手时的方向与速度继续运动并淡出，弹回使用 tokens 中的 bouncy 弹簧。
 * - 从按钮上按下不启动拖拽，点击行为保持原样。拖动用 translate 属性，不与 CSS 里 transform 的入场动画冲突。
 * - 减弱动态效果时：不跟手位移，交给原有的关闭按钮与计时。
 */
import { useEffect, useRef, useState } from "react";
import { prefersReducedMotion, springToken } from "../lib/motion";

type Direction = "up" | "down";

const START_SLOP = 4;
const DISMISS_DISTANCE = 56;
const PROJECTION_SECONDS = 0.2;

function rubberBand(offset: number, limit = 80) {
  // 与 UIScrollView 相同的阻尼曲线：越拉阻力越大，永远拉不到 limit。
  const sign = Math.sign(offset);
  const distance = Math.abs(offset);
  return sign * (1 - 1 / ((distance * 0.55) / limit + 1)) * limit;
}

export function useSwipeDismiss<T extends HTMLElement>(onDismiss: () => void, dismissDirection: Direction) {
  const ref = useRef<T>(null);
  const [dragging, setDragging] = useState(false);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const sign = dismissDirection === "up" ? -1 : 1;
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let active = false;
    let offsetX = 0;
    let offsetY = 0;
    let samples: { t: number; x: number; y: number }[] = [];
    let settling: Animation | null = null;

    const apply = () => { element.style.translate = `${offsetX}px ${offsetY}px`; };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || prefersReducedMotion()) return;
      if ((event.target as Element).closest("button, a, input, textarea")) return;
      settling?.cancel();
      settling = null;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      active = false;
      samples = [{ t: event.timeStamp, x: 0, y: 0 }];
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!active) {
        if (Math.hypot(dx, dy) < START_SLOP) return;
        active = true;
        try { element.setPointerCapture(pointerId!); } catch { /* 指针已失活：仍按普通 move 跟随 */ }
        setDragging(true);
      }
      // 甩走方向 1:1 跟手；反方向橡皮筋。水平方向两侧都可甩走。
      offsetY = dy * sign >= 0 ? dy : rubberBand(dy, 40);
      offsetX = dx;
      samples.push({ t: event.timeStamp, x: dx, y: dy });
      if (samples.length > 6) samples.shift();
      apply();
    };

    const finish = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      if (!active) return;
      active = false;
      setDragging(false);
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = Math.max(1, last.t - first.t) / 1000;
      const vx = (last.x - first.x) / dt;
      const vy = (last.y - first.y) / dt;
      const projectedX = offsetX + vx * PROJECTION_SECONDS;
      const projectedY = offsetY + vy * PROJECTION_SECONDS;
      const horizontal = Math.abs(projectedX) > DISMISS_DISTANCE * 1.4;
      const vertical = projectedY * sign > DISMISS_DISTANCE;
      const from = `${offsetX}px ${offsetY}px`;

      if (horizontal || vertical) {
        // 沿松手方向继续飞出：距离至少 160px，速度越快飞得越远、越快消失。
        // 主方向保留，次方向压低，避免斜着飞出读作「掉落」。
        const angle = horizontal
          ? Math.atan2(projectedY * 0.4, projectedX)
          : Math.atan2(projectedY, projectedX * 0.4);
        const distance = Math.max(160, Math.hypot(vx, vy) * 0.18);
        const toX = offsetX + Math.cos(angle) * distance;
        const toY = offsetY + Math.sin(angle) * distance;
        const animation = element.animate(
          [{ translate: from, opacity: 1 }, { translate: `${toX}px ${toY}px`, opacity: 0 }],
          { duration: 220, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" }
        );
        animation.onfinish = () => dismissRef.current();
        return;
      }

      const { easing, duration } = springToken("bouncy");
      element.style.translate = "";
      settling = element.animate([{ translate: from }, { translate: "0px 0px" }], { duration, easing });
      settling.onfinish = () => { settling = null; };
      offsetX = 0;
      offsetY = 0;
    };

    element.addEventListener("pointerdown", onPointerDown);
    element.addEventListener("pointermove", onPointerMove);
    element.addEventListener("pointerup", finish);
    element.addEventListener("pointercancel", finish);
    return () => {
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerup", finish);
      element.removeEventListener("pointercancel", finish);
      settling?.cancel();
    };
  }, [dismissDirection]);

  return { ref, dragging };
}
