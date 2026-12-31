/** 外部助手用到的几个文件，主应用和只读服务两个进程共用。 */
import { app } from "electron";
import path from "node:path";

export const accessPath = () => path.join(app.getPath("userData"), "config", "assistant-access.json");
export const readsPath = () => path.join(app.getPath("userData"), "data", "assistant-reads.jsonl");
/** 主应用要装更新时改一下这个文件，只读服务看到就退出，不挡着替换程序。 */
export const stopPath = () => path.join(app.getPath("userData"), "config", "assistant-stop");
