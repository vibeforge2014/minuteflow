/**
 * 应用更新提示：发现新版本、系统通知直达、后台下载就绪。
 * 就绪提示在录音或导入进行中改为「查看」，绝不打断录音。
 * 订阅只建立一次：忙碌状态经 ref 读取，避免导入分段推送导致反复退订/重订而漏掉就绪事件。
 */
import { useEffect, useRef } from "react";
import { api } from "../../lib/api";
import type { SettingsTab } from "../../components/settings/profile-catalog";
import type { Notify } from "./useToast";

export function useUpdateNotices(notify: Notify, openSettings: (tab?: SettingsTab) => void, busy: boolean) {
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => api.updates.onAvailable((result) => {
    if (result.update) {
      notify(`发现新版本 ${result.update.version}。`, { label: "打开软件更新", run: () => openSettings("updates") });
    }
  }), [notify, openSettings]);

  useEffect(() => api.updates.onOpenSettings(() => openSettings("updates")), [openSettings]);

  useEffect(() => api.updates.onReady(({ version }) => {
    if (busyRef.current) {
      notify(`新版本 ${version} 已下载，当前任务结束后可重启安装。`, {
        label: "查看",
        run: () => openSettings("updates")
      });
      return;
    }
    notify(`新版本 ${version} 已下载，重启即可更新。`, {
      label: "立即重启并更新",
      run: () => {
        void api.updates.restartToUpdate().catch(() => openSettings("updates"));
      }
    });
  }), [notify, openSettings]);
}
