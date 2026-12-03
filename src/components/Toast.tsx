/**
 * 全局提示条：操作结果（导出完成、导入完成等）与错误/警告的轻量反馈。
 * 位置：工作区顶部居中悬浮；由 App 持有状态统一调度（成功提示与错误分通道叠放）。
 * 可选 action / secondaryAction：附带直达入口（如「查看更新内容」「立即重启」），点击后执行并关闭。
 */
import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

/** 单条 Toast：message 变化后自动关闭（普通 5 秒/警告 8 秒/带动作 15 秒），也可手动点 X 关闭。 */
export function Toast({
  message,
  onClose,
  tone = "info",
  action,
  secondaryAction
}: {
  message: string;
  onClose(): void;
  tone?: "info" | "warning";
  action?: { label: string; run(): void };
  secondaryAction?: { label: string; run(): void };
}) {
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(onClose, 140);
  }, [closing, onClose]);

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
  // 依赖 message：新提示弹出时重置计时器。
  // 带直达动作的提示（撤销、打开更新页等）给足 15 秒；普通成功提示 5 秒、警告 8 秒。
  useEffect(() => {
    if (closing) return;
    const timeout = action || secondaryAction ? 15_000 : tone === "warning" ? 8_000 : 5_000;
    const timer = window.setTimeout(requestClose, timeout);
    return () => window.clearTimeout(timer);
  }, [action, secondaryAction, closing, message, requestClose, tone]);
  return (
    <div className={`toast ${tone === "warning" ? "toast--warning" : ""} ${closing ? "is-closing" : ""}`} role={tone === "warning" ? "alert" : "status"}>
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
