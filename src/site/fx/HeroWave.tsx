/**
 * Hero 声波带：一条持续「说话」的波形，从右向左流过产品窗口上方——
 * 声音先出现，窗口随后从波形中升起并放平，表达「声音 → 文档」的来处。
 *
 * - 波形是确定性的伪语音包络（音节簇 + 停顿），不是随机抖动；
 * - 指针靠近处振幅隆起（弹簧平滑），像对着它说话；
 * - 随 Hero 滚动进度（父级写入的 --p）逐渐收声，把注意力交给窗口；
 * - 离开视口停帧；减弱动态效果时只绘制一帧静态波形。
 */
import { useEffect, useRef } from "react";
import { Spring, createFrameLoop, onColorSchemeChange, prefersReducedMotion, resolveColor, withAlpha } from "../fx";

/** 整数哈希 → [0,1)：同一位置永远得到同一个值，波形才不会闪烁。 */
function hash(n: number) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/** 第 n 个采样的语音能量：慢包络决定「词」与「停顿」，哈希决定音节起伏。 */
function speechSample(n: number) {
  const envelope =
    Math.sin(n * 0.083) * 0.55 +
    Math.sin(n * 0.029 + 1.7) * 0.5 +
    Math.sin(n * 0.191 + 0.4) * 0.22 +
    0.18;
  const syllable = 0.35 + hash(n) * 0.65;
  return Math.max(0, Math.min(1, envelope)) * syllable;
}

export function HeroWave({ progressHost }: { progressHost: React.RefObject<HTMLElement | null> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    let width = 0;
    let height = 0;
    let color = "rgb(231, 111, 81)";
    const pointer = { x: -1, active: new Spring(0, 90, 16) };
    const reduced = prefersReducedMotion();
    let time = 0;

    const resize = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      color = resolveColor(canvas, "var(--site-accent)");
    };

    const draw = () => {
      context.clearRect(0, 0, width, height);
      const host = progressHost.current;
      const progress = host ? parseFloat(host.style.getPropertyValue("--p")) || 0 : 0;
      // 窗口放平的过程中声波逐渐收声，最低保留 18%，像会议仍在继续。
      const loudness = 1 - progress * 0.82;
      const gap = width < 640 ? 5 : 6;
      const barWidth = gap * 0.5;
      const count = Math.floor(width / gap);
      const speed = 9; // 每秒流过的采样数
      const offset = time * speed;
      const center = height / 2;
      const lift = pointer.active.value;

      for (let i = 0; i < count; i += 1) {
        const k = i + offset;
        const base = Math.floor(k);
        const frac = k - base;
        // 相邻采样线性插值，让波形连续流动而不是逐格跳动。
        let energy = speechSample(base) * (1 - frac) + speechSample(base + 1) * frac;
        const x = i * gap + gap / 2;
        if (lift > 0.001 && pointer.x >= 0) {
          const distance = (x - pointer.x) / 110;
          energy = Math.min(1, energy + Math.exp(-distance * distance) * 0.75 * lift);
        }
        // 两端渐隐：波形从画面外流入、再流出画面。
        const edge = Math.min(x / (width * 0.22), (width - x) / (width * 0.22), 1);
        const barHeight = Math.max(2, energy * (height * 0.86) * loudness * (0.35 + edge * 0.65));
        context.fillStyle = withAlpha(color, (0.16 + energy * 0.6) * edge);
        const top = center - barHeight / 2;
        context.beginPath();
        context.roundRect(x - barWidth / 2, top, barWidth, barHeight, barWidth / 2);
        context.fill();
      }
    };

    const loop = createFrameLoop((dt) => {
      time += dt;
      pointer.active.step(dt);
      draw();
    });

    resize();
    draw();

    const resizeObserver = new ResizeObserver(() => {
      resize();
      draw();
    });
    resizeObserver.observe(canvas);
    const stopScheme = onColorSchemeChange(() => {
      resize();
      draw();
    });

    const intersection = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !reduced) loop.wake();
      else loop.stop();
    });
    intersection.observe(canvas);

    // 指针监听挂在整个 Hero 上：在标题附近移动也能「对着说话」。
    const zone = canvas.closest("section") ?? canvas;
    const handleMove = (event: Event) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = (event as PointerEvent).clientX - rect.left;
      pointer.active.target = 1;
    };
    const handleLeave = () => {
      pointer.active.target = 0;
    };
    zone.addEventListener("pointermove", handleMove);
    zone.addEventListener("pointerleave", handleLeave);

    return () => {
      loop.stop();
      resizeObserver.disconnect();
      intersection.disconnect();
      stopScheme();
      zone.removeEventListener("pointermove", handleMove);
      zone.removeEventListener("pointerleave", handleLeave);
    };
  }, [progressHost]);

  return <canvas ref={canvasRef} className="fx-wave" aria-hidden="true" />;
}
