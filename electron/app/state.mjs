/**
 * 主进程共享的运行时状态。
 * 可变的单例引用（窗口、更新下载句柄、写队列等）集中挂在 runtime 上，
 * 各模块经 runtime.xxx 读写，避免跨模块的 live binding 与隐式全局。
 * 不可变引用（Map / Set 容器）直接导出。
 */
export const runtime = {
  mainWindow: undefined,
  permissionHelperWindow: undefined,
  latestUpdateCheck: undefined,
  // 应用内更新下载的取消句柄：同一时间只允许一个安装包在下载。
  activeUpdateDownload: null,
  // 偏好设置写入串行队列：并发触发 preferences:save 时按提交顺序落盘，避免相互覆盖。
  preferenceWriteQueue: Promise.resolve(),
  backgroundUpdateVersion: "",
  updateReadyNotifiedVersion: "",
  // Windows 后台下载就绪的安装包（已通过 SHA-256 校验），供立即重启或退出时静默安装使用。
  windowsReadyUpdate: null,
  // Windows 后台/手动下载进行中的进度快照，供设置页重开时水合。
  windowsDownloadSnapshot: null,
  windowsUpdateInstallLaunched: false,
  lastUpdateCheckAt: 0,
  isQuitting: false,
};

// 录音会话的运行时状态（文件句柄 + 串行写队列 + 首个错误），键为 `${sessionId}:${track}`。
// 仅存在于内存中；崩溃重启后由 database 的 markInterruptedRecordings 兜底为 interrupted 状态。
export const recordingFiles = new Map();

export const activeImportModelStatuses = new Set(["queued", "copying", "preparing", "transcribing", "diarizing", "summarizing"]);

// 进行中的总结请求（AbortController），键为 meetingId；summary:cancel 据此中止对应请求。
export const activeSummaryRequests = new Map();

// 视觉纪要与普通纪要分离跟踪，防止并发触发视觉版时静默中止正在跑的普通纪要。
export const activeVisualSummaryRequests = new Map();

// 录音结束后的后台说话人分离句柄（按 meetingId 互斥，续录或重跑时中止在途 worker）。
export const activePostRecordingDiarizations = new Map();

// 进行中的问答请求（AbortController），键为 streamId；chat:cancel 据此停止该次回答，
// 已生成的增量保留在渲染层，取消不是失败。
export const activeChatRequests = new Map();

// File paths the renderer obtained from a native dialog within this session.
// imports:enqueue may only read paths explicitly chosen or dropped this session.
export const recentImportPaths = new Set();

// 导入任务的上一状态：只在“完成/失败”这一次跃迁上发系统通知，避免重复打扰。
export const lastImportStatus = new Map();
