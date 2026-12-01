/** IPC 安全边界：受信任渲染页面判定、发送方校验与参数格式校验。 */
import { ipcMain } from "electron";
import { validateIpcArgs } from "../../shared/ipc-contract.mjs";
import { isTrustedRendererUrl } from "../services/permissions.mjs";
import { trustedRendererFileUrl } from "./paths.mjs";

// 未处理异常与渲染进程崩溃统一由 crash-guard 落盘、提示并决定是否安全退出，
// 见 electron/services/crash-guard.mjs（在 app.whenReady 中尽早安装）。

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 校验字符串是否为标准 UUID 格式，不合法立即抛错。
 * 安全边界：防止渲染层传入任意字符串后被拼进文件路径或数据库查询。
 * @param {unknown} value 待校验值
 * @param {string} label 出错提示中使用的字段名
 */
export function assertUuid(value, label) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(`${label}格式无效。`);
  }
}

/**
 * 判断 URL 是否属于受信任的渲染页面：开发环境匹配 Vite dev server 前缀，
 * 生产环境只信任 file: 协议（本地打包产物）。IPC 调用与系统权限申请均以此做白名单。
 */
export function isTrustedRenderer(url) {
  return isTrustedRendererUrl(url, process.env.VITE_DEV_SERVER_URL, trustedRendererFileUrl);
}

/** 校验 IPC 事件的发送帧是否为受信任页面，防止被 iframe 等非信任上下文冒用通道。 */
export function senderIsTrusted(event) {
  return Boolean(event.senderFrame?.url && isTrustedRenderer(event.senderFrame.url));
}

/**
 * 注册带发送方校验的 ipcMain.handle：非受信任来源直接拒绝，参数先按
 * shared/ipc-contract.mjs 的契约校验，再交给业务处理函数。
 * 所有业务通道统一经它注册，构成主进程侧的 IPC 安全边界。
 * @param {string} channel 通道名（prefixed，如 "meetings:list"）
 * @param {(event: Electron.IpcMainInvokeEvent, ...args: any[]) => any} handler 业务处理函数
 */
export function trustedHandle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!senderIsTrusted(event)) throw new Error("拒绝来自非信任页面的请求。");
    validateIpcArgs(channel, args);
    return handler(event, ...args);
  });
}
