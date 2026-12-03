/**
 * 应用更新提示与状态追踪：
 * 1. 发现新版本完全静默（不再弹「发现新版本」打扰），仅在下载校验就绪后弹一次轻量提示，
 *    附带「查看更新内容」与「立即重启」（录音/导入进行中仅保留「查看更新内容」，绝不打断任务）；
 * 2. 维护 updateReadyVersion 供侧栏「设置」按钮与设置导航展示轻量红点；
 * 3. 检测静默升级后的首次启动（currentVersion > lastLaunchedVersion），弹一次轻量
 *    「已更新至 vX.Y.Z · 查看更新内容」提示，并记住 upgradedFromVersion 供设置页展示跨版本变更。
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { compareSemver } from "../../lib/changelog";
import type { MeetingPreferences } from "../../types";
import type { SettingsTab } from "../../components/settings/profile-catalog";
import type { Notify } from "./useToast";

export function useUpdateNotices(
  notify: Notify,
  openSettings: (tab?: SettingsTab) => void,
  busy: boolean,
  preferences: MeetingPreferences,
  preferencesLoaded: boolean,
  updatePreferences: (preferences: MeetingPreferences) => Promise<void>
) {
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const versionCheckedRef = useRef(false);
  const [updateReadyVersion, setUpdateReadyVersion] = useState("");
  const [upgradedFromVersion, setUpgradedFromVersion] = useState<string | null>(null);

  // 启动水合：读取主进程已就绪版本 + 检测是否刚完成静默升级。
  useEffect(() => {
    if (!preferencesLoaded || versionCheckedRef.current) return;
    versionCheckedRef.current = true;
    let active = true;
    api.updates.getState().then((state) => {
      if (!active) return;
      if (state.readyVersion) setUpdateReadyVersion(state.readyVersion);
      const current = String(state.currentVersion || "").trim();
      const previous = String(preferences.lastLaunchedVersion || "").trim();
      // 仅对有效语义版本（桌面端真实版本）做静默升级检测，网页预览跳过。
      if (!compareSemver(current, current) && compareSemver(current, current) !== 0) return;
      if (previous && compareSemver(current, previous) === 1) {
        setUpgradedFromVersion(previous);
        void updatePreferences({ ...preferences, lastLaunchedVersion: current });
        notify(`已更新至 ${current}`, {
          label: "查看更新内容",
          run: () => openSettings("updates")
        });
      } else if (previous !== current) {
        void updatePreferences({ ...preferences, lastLaunchedVersion: current });
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [notify, openSettings, preferences, preferencesLoaded, updatePreferences]);

  useEffect(() => api.updates.onOpenSettings(() => openSettings("updates")), [openSettings]);

  useEffect(() => api.updates.onDownloadProgress((progress) => {
    if (progress.status === "ready" && progress.version) {
      setUpdateReadyVersion(progress.version);
    }
  }), []);

  useEffect(() => api.updates.onReady(({ version }) => {
    setUpdateReadyVersion(version);
    if (busyRef.current) {
      notify(`新版本 ${version} 已就绪，当前任务结束后可重启更新。`, {
        label: "查看更新内容",
        run: () => openSettings("updates")
      });
      return;
    }
    notify(
      `新版本 ${version} 已就绪，重启即可更新。`,
      {
        label: "立即重启",
        run: () => {
          void api.updates.restartToUpdate().catch(() => openSettings("updates"));
        }
      },
      {
        label: "查看更新内容",
        run: () => openSettings("updates")
      }
    );
  }), [notify, openSettings]);

  return { updateReadyVersion, upgradedFromVersion };
}
