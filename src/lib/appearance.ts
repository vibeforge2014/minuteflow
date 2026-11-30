/**
 * 应用外观（浅色 / 深色 / 跟随系统）。
 *
 * 外观只由 <html data-appearance> 决定：tokens.css 据此设置 color-scheme，
 * 所有颜色令牌都是 light-dark()，原生控件与滚动条随之切换。
 * 上一次的选择缓存在 localStorage：入口模块在首帧渲染前恢复，避免偏好异步加载期间闪烁。
 */
import type { AppearanceMode } from "../types";

const STORAGE_KEY = "minuteflow:appearance";
const MODES: AppearanceMode[] = ["light", "dark", "system"];

const normalize = (value: unknown): AppearanceMode => MODES.includes(value as AppearanceMode) ? value as AppearanceMode : "system";

export function applyAppearance(mode: AppearanceMode | undefined) {
  const next = normalize(mode);
  document.documentElement.dataset.appearance = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 隐私模式或存储不可用：只影响下次启动的首帧，不影响当前外观。
  }
}

/** 入口模块调用：在 React 首次渲染前恢复上次的外观。 */
export function restoreAppearance() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    stored = null;
  }
  document.documentElement.dataset.appearance = normalize(stored);
}
