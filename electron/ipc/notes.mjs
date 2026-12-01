/** notes:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { dialog } from "electron";
import { readFile, stat } from "node:fs/promises";
import { trustedHandle } from "../app/guards.mjs";
import { runtime } from "../app/state.mjs";

export function registerNotesIpc() {
  // notes:import-markdown — 选择并读入 Markdown 笔记（限 5MB），个人笔记导入入口调用。
  trustedHandle("notes:import-markdown", async () => {
    const result = await dialog.showOpenDialog(runtime.mainWindow, {
      title: "导入 Markdown 笔记",
      properties: ["openFile"],
      filters: [
        { name: "Markdown", extensions: ["md", "markdown", "mdown", "txt"] }
      ]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const filePath = result.filePaths[0];
    const fileStat = await stat(filePath).catch(() => null);
    if (fileStat && fileStat.size > 5 * 1024 * 1024) {
      throw new Error("Markdown 文件过大（超过 5MB），请拆分后再导入。");
    }
    return { filePath, content: await readFile(filePath, "utf8") };
  });
}
