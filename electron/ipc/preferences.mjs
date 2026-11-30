/** preferences:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { trustedHandle } from "../app/guards.mjs";
import { loadPreferences, persistPreferences } from "../app/preferences.mjs";
import { runtime } from "../app/state.mjs";

export function registerPreferencesIpc() {
  // preferences:get — 读取偏好设置，设置页加载时调用。
  trustedHandle("preferences:get", () => loadPreferences());

  // preferences:save — 保存偏好：写入进入串行队列避免并发覆盖（原子写盘在 persistPreferences 内）。
  trustedHandle("preferences:save", (_event, preferences) => {
    runtime.preferenceWriteQueue = runtime.preferenceWriteQueue.then(
      () => persistPreferences(preferences),
      () => persistPreferences(preferences)
    );
    return runtime.preferenceWriteQueue;
  });
}
