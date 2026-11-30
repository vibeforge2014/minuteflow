/** 主进程路径常量：electron/ 目录与唯一受信任的渲染页面 URL。 */
import { app } from "electron";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// electron/ 目录：用于定位 preload.cjs 与打包后的前端产物（本文件位于 electron/app/）。
export const currentDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 打包后唯一受信任的渲染页面：任意 file:// 页面都算可信会让磁盘上别的 HTML
// 借 preload 调用全部 IPC。桌面工作台使用独立的 desktop.html 入口（官网
// index.html 不随主窗口加载）。开发环境改用 Vite dev server 的 origin 校验。
export const trustedRendererFileUrl = pathToFileURL(
  path.join(app.getAppPath(), "dist", "client", "desktop.html")
).href;
