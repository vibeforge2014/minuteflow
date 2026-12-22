/**
 * 声音全景轨道：在 canvas 上画整场会议的响度波形，颜色是发言人，已播放部分是实色。
 * 每根柱子是一根独立弹簧：指针靠近时隆起，划过后依次回落；波形解码完成时从播放点向两侧长出来。
 * 只在有东西在动时才请求动画帧，停稳后零开销；减弱动态效果时直接画终态，也不隆起。
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { prefersReducedMotion } from "../lib/motion";
import {
  barHeights,
  createSpringField,
  NO_SPEAKER,
  speakerBins,
  type SoundscapeMarker
} from "../lib/soundscape";
import { SPEAKER_COLORS } from "../lib/speaker-color";
import type { AudioWaveform, TranscriptSegment } from "../types";
import { useElementWidth } from "../hooks/useElementWidth";

const PITCH = 3;
const BAR = 2;
/** 透镜半径（像素）与最大隆起。 */
const LENS_RADIUS = 34;
const LENS_LIFT = 0.5;
/** 静止时最响的柱子只用到轨道的七成，余下留给隆起。 */
const REST_SCALE = 0.7;
/** 波形长出来时，每远离播放点一根柱子晚多少秒，整体不超过 REVEAL_SPREAD。 */
const REVEAL_SPREAD = 0.38;
const MARKER_BAND = 7;

interface SoundscapeTrackProps {
  speech: TranscriptSegment[];
  waveform: AudioWaveform | null;
  markers: SoundscapeMarker[];
  durationMs: number;
  /** 播放进度 0–1。 */
  progress: number;
  /** 指针位置 0–1，不在轨道上为 null。 */
  pointer: number | null;
  /** 正在拖动：播放线一比一跟手，不走弹簧。 */
  scrubbing: boolean;
}

export function SoundscapeTrack({ speech, waveform, markers, durationMs, progress, pointer, scrubbing }: SoundscapeTrackProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const width = useElementWidth(canvasRef);
  const count = Math.floor(width / PITCH);
  const bins = useMemo(() => speakerBins(speech, durationMs, count), [speech, durationMs, count]);
  const heights = useMemo(() => barHeights(waveform, bins, durationMs), [waveform, bins, durationMs]);

  const live = useRef({ bins, heights, markers, durationMs, progress, pointer, scrubbing });
  const painter = useRef<{ wake(): void; reveal(): void } | null>(null);
  /** 上一次布局下的柱高：窗口或侧栏改变宽度时接着画，不重新出场。 */
  const carried = useRef<Float32Array | null>(null);

  // 与下面的画布重建同在布局阶段提交：动画帧不会读到柱数对不上的数组。
  useLayoutEffect(() => {
    live.current = { bins, heights, markers, durationMs, progress, pointer, scrubbing };
  });

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || count <= 0) return;
    const field = createSpringField(count);
    const previous = carried.current;
    if (previous?.length) {
      for (let bar = 0; bar < count; bar += 1) field.value[bar] = previous[Math.floor((bar * previous.length) / count)];
      field.target.set(field.value);
    }
    // 播放线临界阻尼：timeupdate 每秒只来四次，短录音里直接跳会一顿一顿。
    const head = createSpringField(1, 400, 40);
    head.value[0] = head.target[0] = live.current.progress;
    const height = canvas.clientHeight;
    let frame = 0;
    let last = 0;
    let revealStart: number | null = null;
    let palette = readPalette(canvas);

    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };

    /** 更新每根弹簧的目标；返回是否还有柱子在等待出场。 */
    const aim = (now: number, still: boolean) => {
      const { heights: rest, pointer: at, progress: played } = live.current;
      const center = at === null ? null : at * width;
      const since = revealStart === null ? Infinity : (now - revealStart) / 1000;
      for (let bar = 0; bar < count; bar += 1) {
        const delay = still ? 0 : Math.abs(bar / count - played) * REVEAL_SPREAD;
        if (since < delay) continue;
        let goal = rest[bar] * REST_SCALE;
        if (center !== null && !still) {
          const distance = (bar * PITCH + BAR / 2 - center) / LENS_RADIUS;
          if (Math.abs(distance) < 3) goal += LENS_LIFT * Math.exp(-distance * distance) * (0.2 + goal);
        }
        field.target[bar] = goal;
      }
      if (since > REVEAL_SPREAD) revealStart = null;
      return revealStart !== null;
    };

    const paint = () => {
      const { bins: speakers, markers: points, durationMs: total } = live.current;
      const playedX = head.value[0] * width;
      const middle = MARKER_BAND + (height - MARKER_BAND) / 2;
      const reach = height - MARKER_BAND - 2;
      context.clearRect(0, 0, width, height);
      // 同色的柱子合成一条路径再填充：几百根柱子每帧最多十次绘制调用。
      for (let color = 0; color <= NO_SPEAKER; color += 1) {
        for (const past of [true, false]) {
          context.beginPath();
          for (let bar = 0; bar < count; bar += 1) {
            const x = bar * PITCH;
            if (speakers[bar] !== color || (x + BAR / 2 <= playedX) !== past) continue;
            const size = Math.max(2, Math.min(1, field.value[bar]) * reach);
            context.roundRect(x, middle - size / 2, BAR, size, BAR / 2);
          }
          context.fillStyle = palette.bars[color];
          context.globalAlpha = past ? 1 : 0.46;
          context.fill();
        }
      }
      context.globalAlpha = 1;
      context.fillStyle = palette.marker;
      context.beginPath();
      for (const point of points) {
        const x = Math.max(2.5, Math.min(width - 2.5, (point.ms / total) * width));
        context.moveTo(x + 2.5, 3);
        context.arc(x, 3, 2.5, 0, Math.PI * 2);
      }
      context.fill();
      context.fillStyle = palette.playhead;
      context.beginPath();
      context.roundRect(Math.max(0, Math.min(width - 2, playedX - 1)), MARKER_BAND, 2, height - MARKER_BAND, 1);
      context.fill();
    };

    const step = (now: number) => {
      frame = 0;
      const waiting = aim(now, false);
      const elapsed = (now - last) / 1000;
      const swaying = field.advance(elapsed);
      head.target[0] = live.current.progress;
      // 拖动和远距离跳转立即到位，只有正常播放的小步前进才平滑。
      if (live.current.scrubbing || Math.abs(head.target[0] - head.value[0]) * width > 40) head.settle();
      const gliding = head.advance(elapsed);
      last = now;
      paint();
      if (swaying || gliding || waiting) frame = requestAnimationFrame(step);
    };
    const wake = () => {
      if (prefersReducedMotion()) {
        cancelAnimationFrame(frame);
        frame = 0;
        revealStart = null;
        aim(0, true);
        field.settle();
        head.target[0] = live.current.progress;
        head.settle();
        paint();
        return;
      }
      if (frame) return;
      last = performance.now();
      frame = requestAnimationFrame(step);
    };

    resize();
    paint();
    painter.current = {
      wake,
      reveal() {
        revealStart = performance.now();
        wake();
      }
    };
    if (previous?.some((value) => value > 0)) wake();
    else painter.current.reveal();

    // 深浅色切换后颜色要重取；过渡结束时再取一次，避免停在中间色。
    const repaint = () => {
      palette = readPalette(canvas);
      wake();
    };
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", repaint);
    const appearance = new MutationObserver(repaint);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    return () => {
      cancelAnimationFrame(frame);
      scheme.removeEventListener("change", repaint);
      appearance.disconnect();
      carried.current = field.value;
      painter.current = null;
    };
  }, [count, width]);

  // 波形到达：柱子从占位高度长成真实响度，由播放点向两侧传开。
  useEffect(() => {
    if (waveform) painter.current?.reveal();
  }, [waveform]);
  useEffect(() => {
    painter.current?.wake();
  }, [bins, heights, markers, progress, pointer, scrubbing]);

  return <canvas ref={canvasRef} className="meeting-player__soundscape" aria-hidden="true" />;
}

/** canvas 不认 light-dark() 与 CSS 变量：借一个探针元素让浏览器算出当前外观下的实际颜色。 */
function readPalette(host: HTMLElement) {
  const probe = document.createElement("i");
  probe.hidden = true;
  host.parentElement?.append(probe);
  const resolve = (value: string) => {
    probe.style.color = value;
    return getComputedStyle(probe).color;
  };
  const palette = {
    bars: [...SPEAKER_COLORS.map((name) => resolve(`var(--speaker-${name})`)), resolve("var(--ink-faint)")],
    marker: resolve("var(--accent-strong)"),
    playhead: resolve("var(--ink)")
  };
  probe.remove();
  return palette;
}
