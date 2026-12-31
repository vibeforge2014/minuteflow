/** assistant:* IPC 通道（让外部助手只读会议）。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { app, shell } from "electron";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { accessPath, readsPath } from "../app/assistant-paths.mjs";
import { trustedHandle } from "../app/guards.mjs";
import { loadMeeting } from "../database.mjs";
import { listReads, loadAccess, saveAccess } from "../services/assistant-access.mjs";
import { assistantCommands, buildClaudeExtension } from "../services/assistant-setup.mjs";
import { requireLicense } from "../services/licensing.mjs";

const supported = process.platform === "darwin";
const launch = () => [process.execPath, ...(app.isPackaged ? [] : [app.getAppPath()]), "--mcp"];

/** 直接从下载目录打开时，系统给的是一个用完就换的临时路径，写进别的助手里下次就失效。 */
function requireStablePath() {
  if (process.execPath.includes("/AppTranslocation/")) throw new Error("请先把 MinuteFlow 移到「应用程序」文件夹，重新打开后再设置。");
}

async function status() {
  const reads = (await listReads(readsPath())).flatMap((read) => {
    const meeting = loadMeeting(read.meetingId);
    return meeting ? [{ ...read, title: meeting.title }] : [];
  });
  return { supported, access: await loadAccess(accessPath()), commands: assistantCommands(launch()), reads };
}

export function registerAssistantIpc() {
  trustedHandle("assistant:status", status);

  trustedHandle("assistant:save", async (_event, access) => {
    if (access.enabled) {
      if (!supported) throw new Error("这项功能目前只支持 macOS。");
      await requireLicense();
      requireStablePath();
    }
    await saveAccess(accessPath(), access);
    return status();
  });

  // assistant:install-claude — 生成安装包并交给 Claude 桌面版，由用户在它的界面里确认安装。
  trustedHandle("assistant:install-claude", async () => {
    requireStablePath();
    const icon = await readFile(path.join(app.getAppPath(), "assets", "app-icon.png")).catch(() => null);
    const file = path.join(app.getPath("temp"), "minuteflow", "MinuteFlow.mcpb");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, await buildClaudeExtension({ launch: launch(), version: app.getVersion(), icon }));
    if (await shell.openPath(file)) throw new Error("没有找到 Claude 桌面版。装好后再点一次，或在下面复制命令。");
  });
}
