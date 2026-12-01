/**
 * 全局操作反馈：一条可附带直达动作的提示（与 store 的错误提示分开，两条通道互不吞没）。
 */
import { useCallback, useState } from "react";

export type ToastAction = { label: string; run: () => void };
export type ToastState = { message: string; action?: ToastAction } | null;
export type Notify = (message: string, action?: ToastAction) => void;

export function useToast() {
  const [toast, setToast] = useState<ToastState>(null);
  const notify = useCallback<Notify>((message, action) => {
    setToast(action ? { message, action } : { message });
  }, []);
  // 关闭回调必须稳定：录音中电平更新让 App 高频重渲染，内联函数会不断重置 Toast 的自动关闭计时器。
  const dismissToast = useCallback(() => setToast(null), []);
  return { toast, notify, dismissToast };
}
