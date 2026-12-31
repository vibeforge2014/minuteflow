/**
 * 只读会议服务：应用带 --mcp 启动时走这里，由外部助手拉起。
 * 不开窗口、不占单实例锁、不出现在程序坞；数据库只读打开，和正在运行的主应用互不影响。
 */
import { app } from "electron";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { accessPath, readsPath, stopPath } from "./app/assistant-paths.mjs";
import { libraryStore, openDatabaseReadOnly } from "./database.mjs";
import { limitLibrary, loadAccess, recordReads } from "./services/assistant-access.mjs";
import { createMcpServer, serveStdio } from "./services/mcp-server.mjs";

// 标准输出只能有协议内容，日志一律走标准错误。
console.log = console.info = console.debug = console.warn = console.error;
app.setActivationPolicy?.("prohibited");
app.disableHardwareAcceleration();
// 浏览器内核自己的缓存放到临时目录，不和主应用抢同一份。
app.setPath("sessionData", path.join(tmpdir(), `minuteflow-mcp-${process.pid}`));

const STOP_CHECK_MS = 2_000;
const startedAt = Date.now();
setInterval(() => {
  void stat(stopPath()).then(({ mtimeMs }) => { if (mtimeMs > startedAt) app.exit(0); }, () => {});
}, STOP_CHECK_MS).unref();

/** 停用授权后同样不能读。开发版没有授权文件，与主应用的规则一致。 */
async function licensed() {
  if (!app.isPackaged) return true;
  const state = JSON.parse(await readFile(path.join(app.getPath("userData"), "config", "license.json"), "utf8").catch(() => "{}"));
  return state.status === "licensed";
}

const handle = createMcpServer({
  version: app.getVersion(),
  async openLibrary() {
    const access = await loadAccess(accessPath());
    if (!access.enabled) return { refusal: "用户没有打开这项功能。请到 MinuteFlow 的「设置 → 隐私与权限 → 外部助手」里打开。" };
    if (!access.topicIds.length) return { refusal: "用户还没有选择可以读的主题。请到 MinuteFlow 的「设置 → 隐私与权限 → 外部助手」里选择。" };
    if (!(await licensed())) return { refusal: "MinuteFlow 还没有激活。" };
    openDatabaseReadOnly();
    return { store: limitLibrary(libraryStore, access) };
  },
  onRead: (meetingIds, client) => recordReads(readsPath(), meetingIds, client)
});

void serveStdio(handle, process.stdin, process.stdout).finally(() => app.exit(0));
