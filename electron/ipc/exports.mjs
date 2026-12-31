/** exports:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { listMeetingPages } from "../database.mjs";
import { exportMeeting } from "../services/exports.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { meetingExportAudioFiles } from "../app/library.mjs";
import { trustedHandle } from "../app/guards.mjs";
import { runtime } from "../app/state.mjs";

export function registerExportsIpc() {
  // exports:save — 导出会议为 md/txt/json/srt/vtt/docx/pdf/zip/audio（付费功能），导出对话框调用。
  // options 收敛到白名单：scope 三选一、三个布尔，避免渲染层把任意对象带进排版层。
  trustedHandle("exports:save", async (_event, meeting, format, options) => {
    await requireLicense();
    return exportMeeting(meeting, format, runtime.mainWindow, meetingExportAudioFiles(meeting.id), {
      scope: ["all", "summary", "transcript"].includes(options?.scope) ? options.scope : "all",
      includeTimestamps: options?.includeTimestamps !== false,
      includeSpeakers: options?.includeSpeakers !== false,
      includePages: options?.includePages === true
    }, listMeetingPages(meeting.id));
  });
}
