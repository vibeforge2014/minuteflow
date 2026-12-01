/** window:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { trustedHandle } from "../app/guards.mjs";
import { runtime } from "../app/state.mjs";

export function registerWindowIpc() {
  // window:toggle-mini — 切换迷你悬浮条模式（置顶小窗），录音工具栏调用；状态变化经 window:mini-changed 广播。
  trustedHandle("window:toggle-mini", (_event, enabled) => {
    if (!runtime.mainWindow) return false;
    if (enabled) {
      runtime.mainWindow.setAlwaysOnTop(true, "floating");
      runtime.mainWindow.setMinimumSize(420, 104);
      runtime.mainWindow.setSize(420, 104, true);
    } else {
      runtime.mainWindow.setAlwaysOnTop(false);
      runtime.mainWindow.setMinimumSize(1080, 720);
      runtime.mainWindow.setSize(1440, 960, true);
    }
    runtime.mainWindow.webContents.send("window:mini-changed", enabled);
    return enabled;
  });
}
