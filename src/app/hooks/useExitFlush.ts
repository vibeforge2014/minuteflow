/**
 * 退出前冲刷：编辑保存是渲染层内存态，主进程拿不到，只能在这里尽力落盘；
 * 主进程 before-quit 会等待握手回执，录音中关闭窗口时先停止录音保住最后一个音频块。
 */
import { useEffect } from "react";
import { api } from "../../lib/api";
import { useMeetingStore } from "../../store/meetingStore";

type Recorder = { phase: string; stop: () => unknown };

export function useExitFlush(recorder: Recorder) {
  useEffect(() => {
    const flushEdits = () => { void useMeetingStore.getState().flushPendingSaves(); };
    // pagehide 比 beforeunload 更可靠，两个时机都登记一次。
    window.addEventListener("pagehide", flushEdits);
    return () => window.removeEventListener("pagehide", flushEdits);
  }, []);

  useEffect(() => api.system.onFlushBeforeQuit((token) => {
    void useMeetingStore.getState().flushPendingSaves()
      .catch(() => {})
      .finally(() => api.system.notifyFlushComplete(token));
  }), []);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      void useMeetingStore.getState().flushPendingSaves();
      if (recorder.phase === "recording" || recorder.phase === "paused") {
        event.preventDefault();
        event.returnValue = "";
        void recorder.stop();
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [recorder]);
}
