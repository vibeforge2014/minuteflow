/**
 * 结尾呼应首屏：同一片声谱地形在滚到页尾时升起、凝成 MinuteFlow 标志，
 * 一部分粒子留在地面继续流动。指针经过会拨开标志，移开后复原。
 * 不支持 WebGL2 或减弱动态效果时，直接显示标志图。
 */
import { useRef, useState } from "react";
import { BrandMark } from "../../components/BrandMark";
import { clamp, layoutBox, useInView, useReducedMotion } from "../fx";
import { supportsVoiceField } from "../gl/VoiceField";
import { useVoiceField } from "../gl/useVoiceField";
import "../voice-field.css";

/**
 * 标志升到视口上部时正好成形；屏幕太高、滚不到那里时，以页面底部为终点。
 * 这样无论页脚多高，访客都能看到完整的标志。
 */
function closingProgress(slot: HTMLElement) {
  const root = document.documentElement;
  const top = slot.getBoundingClientRect().top;
  const remaining = Math.max(0, root.scrollHeight - window.innerHeight - window.scrollY);
  const end = Math.max(window.innerHeight * 0.24, top - remaining);
  return clamp(1 - (top - end) / (window.innerHeight * 0.55));
}

export function ClosingField() {
  const hostRef = useRef<HTMLDivElement>(null);
  const near = useInView(hostRef, "600px 0px");
  const reduced = useReducedMotion();
  const [lost, setLost] = useState(false);
  const field = !reduced && !lost && supportsVoiceField();
  return (
    <>
      <div ref={hostRef} className="fx-closing-mark" data-field={field || undefined}>
        {!field && <BrandMark size={128} />}
      </div>
      {field && near && <ClosingCanvas onLost={() => setLost(true)} />}
    </>
  );
}

function ClosingCanvas({ onLost }: { onLost: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const slotRef = useRef<HTMLElement | null>(null);
  const compact = window.innerWidth < 720;
  const mark = `${(import.meta.env.BASE_URL ?? "/").replace(/\/+$/, "")}/brand-mark.png`;

  useVoiceField(canvasRef, {
    columns: compact ? 200 : 340,
    rows: compact ? 150 : 230,
    keep: 0.42,
    image: { light: mark, dark: mark },
    layout: (canvas) => {
      const section = canvas.parentElement!;
      const slot = section.querySelector<HTMLElement>(".fx-closing-mark")!;
      slotRef.current = slot;
      const height = canvas.clientHeight;
      return {
        rect: layoutBox(slot, section),
        terrain: { far: height * 0.8, near: height * 1.04, amplitude: height * 0.14 }
      };
    },
    motion: () => ({ morph: slotRef.current ? closingProgress(slotRef.current) : 0, alpha: 1 }),
    onLost
  });

  return <canvas ref={canvasRef} className="fx-field fx-field--closing" aria-hidden="true" />;
}
