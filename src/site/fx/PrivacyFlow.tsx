/**
 * 隐私数据流：一个可以亲手拨动的开关，而不是一句承诺。
 *
 * 关闭时，会议数据（光点）只在本机资料库周围环绕，连接线是断开的虚线；
 * 打开「接入在线模型」后，闸门以弹簧开启，部分光点沿弧线流向你选择的模型、再返回结果。
 * 再次关闭，途中的光点走完当前行程，新的不再出发——与产品「只在你配置后才发送」一致。
 */
import { useEffect, useRef, useState } from "react";
import { BracketsCurly, HardDrive, LockKey, LockKeyOpen } from "@phosphor-icons/react";
import { Spring, createFrameLoop, onColorSchemeChange, prefersReducedMotion, resolveColor, withAlpha } from "../fx";

type Particle = {
  angle: number;
  radius: number;
  speed: number;
  size: number;
  travels: boolean;
  phase: "orbit" | "out" | "back";
  t: number;
  wait: number;
};

export function PrivacyFlow() {
  const [online, setOnline] = useState(false);
  const onlineRef = useRef(online);
  const diagramRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wakeRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    onlineRef.current = online;
    wakeRef.current();
  }, [online]);

  useEffect(() => {
    const diagram = diagramRef.current;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!diagram || !canvas || !context) return;
    const reduced = prefersReducedMotion();
    const gate = new Spring(0, 140, 22);
    let width = 0;
    let height = 0;
    let device = { x: 0, y: 0, r: 60 };
    let provider = { x: 0, y: 0, r: 60 };
    let accent = "rgb(239, 127, 97)";
    let base = "rgb(255, 255, 255)";

    const particles: Particle[] = Array.from({ length: 34 }, (_, i) => ({
      angle: (i / 34) * Math.PI * 2 + Math.random() * 0.4,
      radius: 0.8 + Math.random() * 0.38,
      speed: (0.25 + Math.random() * 0.35) * (i % 2 ? 1 : -1),
      size: 1.4 + Math.random() * 1.6,
      travels: i % 3 === 0,
      phase: "orbit",
      t: 0,
      wait: Math.random() * 2.5
    }));

    const resize = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      width = diagram.clientWidth;
      height = diagram.clientHeight;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const centerOf = (selector: string) => {
        const node = diagram.querySelector<HTMLElement>(selector);
        if (!node) return { x: 0, y: 0, r: 60 };
        return {
          x: node.offsetLeft + node.offsetWidth / 2,
          y: node.offsetTop + node.offsetHeight / 2,
          r: Math.min(node.offsetWidth, node.offsetHeight) * 0.5
        };
      };
      device = centerOf(".fx-node--device");
      provider = centerOf(".fx-node--provider");
      accent = resolveColor(diagram, "var(--fx-privacy-accent)");
      base = resolveColor(diagram, "var(--fx-privacy-dot)");
    };

    /** 设备 → 模型的弧线：在垂直方向上拱起，回程走下方，形成一个闭合往返。 */
    const arc = (t: number, back: boolean) => {
      const from = back ? provider : device;
      const to = back ? device : provider;
      const lift = (back ? 1 : -1) * Math.min(70, Math.abs(to.x - from.x) * 0.28 + Math.abs(to.y - from.y) * 0.1);
      const cx = (from.x + to.x) / 2 + (to.y - from.y) * 0.2;
      const cy = (from.y + to.y) / 2 + lift;
      const u = 1 - t;
      return {
        x: u * u * from.x + 2 * u * t * cx + t * t * to.x,
        y: u * u * from.y + 2 * u * t * cy + t * t * to.y
      };
    };

    const draw = (dt: number) => {
      gate.target = onlineRef.current ? 1 : 0;
      const g = reduced ? (gate.value = gate.target) : gate.step(dt);
      context.clearRect(0, 0, width, height);

      // 设备与模型之间的连接：关闭时是暗淡的断开虚线，开启时连成实线并点亮。
      context.save();
      context.lineWidth = 1.5;
      context.setLineDash(g > 0.98 ? [] : [3, 7]);
      context.strokeStyle = withAlpha(g > 0.02 ? accent : base, 0.14 + g * 0.4);
      context.beginPath();
      for (let s = 0; s <= 1.0001; s += 0.04) {
        const point = arc(s, false);
        if (s === 0) context.moveTo(point.x, point.y);
        else context.lineTo(point.x, point.y);
      }
      context.stroke();
      context.restore();

      let moving = g > 0.001 && g < 0.999;
      for (const particle of particles) {
        let x: number;
        let y: number;
        let alpha = 0.75;
        let color = particle.travels ? accent : base;
        if (particle.phase === "orbit") {
          particle.angle += particle.speed * dt;
          particle.wait -= dt;
          if (particle.travels && onlineRef.current && particle.wait <= 0) {
            particle.phase = "out";
            particle.t = 0;
          }
          const r = device.r * particle.radius;
          x = device.x + Math.cos(particle.angle) * r;
          y = device.y + Math.sin(particle.angle) * r * 0.78;
          if (!particle.travels) alpha = 0.32;
        } else {
          particle.t += dt / 1.5;
          const eased = particle.t < 0.5 ? 2 * particle.t * particle.t : 1 - Math.pow(-2 * particle.t + 2, 2) / 2;
          ({ x, y } = arc(Math.min(1, eased), particle.phase === "back"));
          if (particle.phase === "back") color = base;
          if (particle.t >= 1) {
            if (particle.phase === "out") {
              particle.phase = "back";
              particle.t = 0;
            } else {
              particle.phase = "orbit";
              particle.wait = 1.2 + Math.random() * 2.8;
              particle.angle = Math.atan2(y - device.y, x - device.x);
            }
          }
          moving = true;
        }
        context.fillStyle = withAlpha(color, alpha);
        context.beginPath();
        context.arc(x, y, particle.size, 0, Math.PI * 2);
        context.fill();
      }
      return moving || !reduced;
    };

    const loop = createFrameLoop((dt) => draw(dt));
    wakeRef.current = () => (reduced ? draw(1) : loop.wake());

    resize();
    draw(0);
    const resizeObserver = new ResizeObserver(() => {
      resize();
      draw(0);
    });
    resizeObserver.observe(diagram);
    const stopScheme = onColorSchemeChange(() => {
      resize();
      draw(0);
    });
    const intersection = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !reduced) loop.wake();
      else loop.stop();
    });
    intersection.observe(diagram);

    return () => {
      loop.stop();
      resizeObserver.disconnect();
      intersection.disconnect();
      stopScheme();
      wakeRef.current = () => undefined;
    };
  }, []);

  return (
    <div className="fx-privacy">
      <div ref={diagramRef} className={`fx-privacy__diagram ${online ? "is-online" : ""}`}>
        <canvas ref={canvasRef} aria-hidden="true" />
        <div className="fx-node fx-node--device">
          <HardDrive size={30} weight="duotone" />
          <strong>本机资料库</strong>
          <span>录音 · 转写 · 声纹 · 笔记</span>
        </div>
        <div className="fx-gate" aria-hidden="true">
          {online ? <LockKeyOpen size={18} weight="bold" /> : <LockKey size={18} weight="bold" />}
        </div>
        <div className="fx-node fx-node--provider">
          <BracketsCurly size={28} weight="duotone" />
          <strong>你选择的模型</strong>
          <span>Ollama 或自有 API 密钥</span>
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={online}
        className="fx-switch"
        onClick={() => setOnline((value) => !value)}
      >
        <span className="fx-switch__track"><span className="fx-switch__thumb" /></span>
        接入在线模型
      </button>
    </div>
  );
}
