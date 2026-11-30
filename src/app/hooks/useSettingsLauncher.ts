/**
 * 设置对话框的打开意图：初始标签页、直达表单、是否引导模式，以及「从导入抽屉进入后回到抽屉」。
 */
import { useCallback, useRef, useState } from "react";
import type { SettingsFocus, SettingsTab } from "../../components/settings/profile-catalog";

export function useSettingsLauncher() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 打开时的初始页（如更新提示直达「软件更新」）；undefined 表示沿用上次页。 */
  const [settingsTab, setSettingsTab] = useState<SettingsTab>();
  /** 打开时的定位意图：直达本地 Whisper 或在线转写表单，而不是让用户自己找。 */
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus>();
  const [guidedSettings, setGuidedSettings] = useState(false);
  /** 从导入抽屉去配置模型：关闭设置后回到原流程，而不是让用户重新找入口。 */
  const settingsReturnRef = useRef<"import" | null>(null);

  const openSettings = useCallback((tab?: SettingsTab, focus?: SettingsFocus, guided = false) => {
    setGuidedSettings(guided);
    setSettingsTab(tab);
    setSettingsFocus(focus);
    setSettingsOpen(true);
  }, []);

  return { settingsOpen, setSettingsOpen, settingsTab, settingsFocus, guidedSettings, settingsReturnRef, openSettings };
}
