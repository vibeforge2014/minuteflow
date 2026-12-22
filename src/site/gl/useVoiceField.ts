/** 把粒子声场接到页面：取色、测量、可见时才运行、指针弹簧与涟漪、深浅色切换。 */
import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { Spring, createFrameLoop, finePointer, onColorSchemeChange, prefersDark, resolveColor } from "../fx";
import { VoiceField } from "./VoiceField";
import type { FieldLayout, FieldPalette } from "./VoiceField";
import type { Tone } from "./spectrum";

interface Config {
  columns: number;
  rows: number;
  keep?: number;
  image: { light: string; dark: string };
  /** 尺寸变化时重新测量目标矩形与地形范围。 */
  layout: (canvas: HTMLCanvasElement) => FieldLayout;
  /** 每帧读取：粒子走到哪一步、整体透明度。 */
  motion: () => { morph: number; alpha: number };
  onSpeaker?: (tone: Tone) => void;
  onVisibility?: (visible: boolean) => void;
  onLost?: () => void;
}

function toRgb(color: string): [number, number, number] {
  const parts = (color.match(/[\d.]+/g) ?? ["0", "0", "0"]).map(Number);
  // light-dark() 可能解析成 color(srgb 0–1) 或 rgb(0–255)。
  const scale = color.startsWith("color(") ? 1 : 255;
  return [parts[0] / scale, parts[1] / scale, parts[2] / scale];
}

function readPalette(element: Element): FieldPalette {
  const read = (value: string) => toRgb(resolveColor(element, value));
  return {
    dark: prefersDark(),
    base: read("light-dark(#b9a89c, #8a7b70)"),
    bar: read("light-dark(#f3eee9, rgb(25 21 18))"),
    tones: { a: read("var(--tone-a)"), b: read("var(--tone-b)"), c: read("var(--tone-c)") }
  };
}

export function useVoiceField(canvasRef: RefObject<HTMLCanvasElement | null>, config: Config) {
  const fieldRef = useRef<VoiceField | null>(null);
  const latest = useRef(config);
  latest.current = config;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    if (!canvas || !host) return;
    // canvas 不能有子节点参与取色，用父元素解析变量。
    let field: VoiceField;
    try {
      field = new VoiceField(canvas, readPalette(host), {
        columns: config.columns,
        rows: config.rows,
        keep: config.keep,
        onSpeaker: (tone) => latest.current.onSpeaker?.(tone),
        onLost: () => latest.current.onLost?.()
      });
    } catch (error) {
      console.warn(error);
      latest.current.onLost?.();
      return;
    }
    fieldRef.current = field;

    const loadImage = () => void field.setImage(prefersDark() ? latest.current.image.dark : latest.current.image.light);
    loadImage();

    const measure = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      field.resize(canvas.clientWidth, canvas.clientHeight, ratio);
      field.setLayout(latest.current.layout(canvas));
    };
    measure();
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(canvas);
    void document.fonts?.ready.then(measure).catch(() => undefined);

    const strength = new Spring(0, 90, 16);
    const loop = createFrameLoop((dt) => {
      field.pointer.strength = strength.step(dt);
      const { morph, alpha } = latest.current.motion();
      field.morph = morph;
      field.alpha = alpha;
      field.frame(dt);
    });
    const intersection = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loop.wake();
      else loop.stop();
      latest.current.onVisibility?.(entry.isIntersecting);
    });
    intersection.observe(canvas);

    const zone = canvas.closest("section") ?? canvas;
    const locate = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const handleMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || !finePointer()) return;
      Object.assign(field.pointer, locate(event));
      strength.target = 1;
    };
    const handleLeave = () => { strength.target = 0; };
    const handleDown = (event: PointerEvent) => {
      const point = locate(event);
      field.pulse(point.x, point.y);
    };
    zone.addEventListener("pointermove", handleMove);
    zone.addEventListener("pointerleave", handleLeave);
    zone.addEventListener("pointerdown", handleDown);

    const stopScheme = onColorSchemeChange(() => {
      field.setPalette(readPalette(host));
      loadImage();
    });

    return () => {
      loop.stop();
      resizeObserver.disconnect();
      intersection.disconnect();
      stopScheme();
      zone.removeEventListener("pointermove", handleMove);
      zone.removeEventListener("pointerleave", handleLeave);
      zone.removeEventListener("pointerdown", handleDown);
      field.dispose();
      fieldRef.current = null;
    };
    // 配置通过 latest 读取；粒子数只在挂载时决定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasRef]);

  return fieldRef;
}
