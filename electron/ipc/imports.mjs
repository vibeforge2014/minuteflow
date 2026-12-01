/** imports:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import path from "node:path";
import { chooseImportFiles } from "../services/exports.mjs";
import { requireLicense } from "../services/licensing.mjs";
import {
  cancelImport,
  describeImportFiles,
  enqueueImports,
  enqueueRetranscription,
  listImportJobs,
  removeImportJob,
  retryImport,
  skipImportDiarization
} from "../services/import-queue.mjs";
import { recentImportPaths, runtime } from "../app/state.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";
import { loadPreferences } from "../app/preferences.mjs";

export function registerImportsIpc() {
  // imports:choose — 打开多选文件对话框选择音视频导入源，并把所选路径
  // 记入本会话白名单 recentImportPaths（后续 enqueue 只放行这些路径）。
  trustedHandle("imports:choose", async () => {
    const files = await chooseImportFiles(runtime.mainWindow);
    for (const filePath of files) recentImportPaths.add(filePath);
    return describeImportFiles(files);
  });

  // imports:describe-dropped — 描述拖拽进窗口的文件（仅接受绝对路径），同样登记进会话白名单。
  trustedHandle("imports:describe-dropped", async (_event, files) => {
    const allowed = Array.isArray(files) ? files.filter((filePath) => typeof filePath === "string" && path.isAbsolute(filePath)) : [];
    for (const filePath of allowed) recentImportPaths.add(filePath);
    return describeImportFiles(allowed);
  });

  // imports:enqueue — 确认导入（付费功能）：只接受本会话内选择/拖拽过的路径，
  // 入队成功后即从白名单移除，防止重放任意路径读取用户文件。
  trustedHandle("imports:enqueue", async (_event, items, options) => {
    await requireLicense();
    if (!Array.isArray(items) || !items.length) throw new Error("没有可导入的文件。");
    // 安全边界：导入源必须来自本会话内对话框选择或拖拽登记的路径，拒绝任意路径注入。
    for (const item of items) {
      if (!item?.sourcePath || !recentImportPaths.has(item.sourcePath)) {
        throw new Error("文件路径无效，请重新选择要导入的文件。");
      }
    }
    for (const item of items) recentImportPaths.delete(item.sourcePath);
    const preferences = await loadPreferences();
    return enqueueImports(items, {
      ...options,
      defaultLanguage: preferences.transcriptionLanguage
    });
  });

  // imports:list — 列出导入任务及状态，导入中心/队列面板调用。
  trustedHandle("imports:list", () => listImportJobs());

  // imports:retry — 重试失败的导入任务（付费功能）。
  trustedHandle("imports:retry", async (_event, id, sttProfileId, llmProfileId) => {
    await requireLicense();
    assertUuid(id, "任务 ID");
    if (sttProfileId) assertUuid(sttProfileId, "转录模型 ID");
    if (llmProfileId) assertUuid(llmProfileId, "总结模型 ID");
    return retryImport(id, sttProfileId, await loadPreferences(), llmProfileId);
  });

  // imports:cancel — 取消进行中/排队的导入任务（付费功能）：中止 AbortController 并杀掉子进程。
  trustedHandle("imports:cancel", async (_event, id) => { await requireLicense(); assertUuid(id, "任务 ID"); return cancelImport(id); });

  // imports:skip-diarization — 跳过说话人识别，保留已完成的转写并继续生成纪要（付费功能）。
  trustedHandle("imports:skip-diarization", async (_event, id) => { await requireLicense(); assertUuid(id, "任务 ID"); return skipImportDiarization(id); });

  // imports:retranscribe — 对已归档录音的会议重新转写并重建纪要（付费功能），如在线转写失败后改用本地模型。
  trustedHandle("imports:retranscribe", async (_event, meetingId) => {
    await requireLicense();
    assertUuid(meetingId, "会议 ID");
    // 重新转写也要沿用当前语言偏好，否则换个入口就又变成逐块重新猜语种。
    const preferences = await loadPreferences();
    return enqueueRetranscription(meetingId, { defaultLanguage: preferences.transcriptionLanguage || "zh" });
  });

  // imports:remove — 从队列移除终态/等待态任务记录（付费功能）；进行中任务需先取消。
  trustedHandle("imports:remove", async (_event, id) => { await requireLicense(); assertUuid(id, "任务 ID"); return removeImportJob(id); });
}
