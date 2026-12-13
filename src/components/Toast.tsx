/**
 * 全局提示条：操作结果（导出完成、导入完成等）与错误/警告的轻量反馈。
 * 位置：工作区顶部居中悬浮（带直达动作的贴近底部）；由 App 持有状态统一调度。
 * 可选 action / secondaryAction：附带直达入口（如「查看更新内容」「立即重启」），点击后执行并关闭。
 *
 * 交互：可沿来处方向（顶部向上、底部向下）或水平甩走，拖动 1:1 跟手、松手按速度决定；
 * 指针悬停、键盘聚焦或拖动期间暂停自动关闭，离开后按剩余时间继续（WCAG 2.2.1 可调时限）。
 */
import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSwipeDismiss } from "../hooks/useSwipeDismiss";

/** 单条 Toast：message 变化后自动关闭（普通 5 秒/警告 8 秒/带动作 15 秒），也可手动点 X 或甩走关闭。 */
export function Toast({
  message,
  onClose,
  tone = "info",
  action,
  secondaryAction,
  placement = "top"
}: {
  message: string;
  onClose(): void;
  tone?: "info" | "warning";
  action?: { label: string; run(): void };
  secondaryAction?: { label: string; run(): void };
  placement?: "top" | "bottom";
}) {
  const [closing, setClosing] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(onClose, 140);
  }, [closing, onClose]);
  const swipe = useSwipeDismiss<HTMLDivElement>(onClose, placement === "top" ? "up" : "down");
  const paused = hovered || focused || swipe.dragging;

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setClosing(false);
  }, [message]);
  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  // 带直达动作的提示（撤销、打开更新页等）给足 15 秒；普通成功提示 5 秒、警告 8 秒。
  // 剩余时间跨暂停保留；新消息到达时重置。
  const totalMs = action || secondaryAction ? 15_000 : tone === "warning" ? 8_000 : 5_000;
  const remainingRef = useRef(totalMs);
  useEffect(() => { remainingRef.current = totalMs; }, [message, totalMs]);
  useEffect(() => {
    if (closing || paused) return;
    const startedAt = performance.now();
    const timer = window.setTimeout(requestClose, remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(1_200, remainingRef.current - (performance.now() - startedAt));
    };
  }, [closing, paused, message, requestClose]);

  return (
    <div
      ref={swipe.ref}
      className={`toast ${tone === "warning" ? "toast--warning" : ""} ${closing ? "is-closing" : ""} ${swipe.dragging ? "is-dragging" : ""}`}
      role={tone === "warning" ? "alert" : "status"}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
    >
      {tone === "warning" ? <WarningCircle size={19} weight="fill" /> : <CheckCircle size={19} weight="fill" />}
      <span>{message}</span>
      {secondaryAction && (
        <button className="toast__action toast__action--secondary" onClick={() => { secondaryAction.run(); requestClose(); }}>
          {secondaryAction.label}
        </button>
      )}
      {action && (
        <button className="toast__action" onClick={() => { action.run(); requestClose(); }}>{action.label}</button>
      )}
      <button aria-label="关闭提示" onClick={requestClose}><X size={15} /></button>
    </div>
  );
}
