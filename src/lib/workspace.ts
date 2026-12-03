/**
 * 桌面工作区的阶段模型。
 *
 * 会议数据只保存业务状态；界面阶段由持久化状态与当前渲染进程里的录音 phase
 * 共同推导，避免为了 UI 再新增数据库字段。
 */
import type {
  ImportJob,
  Meeting,
  MeetingMode,
  MeetingStatus,
  SystemPermissionValue,
  TranscriptSegment
} from "../types";

export type RecorderPhase = "idle" | "starting" | "recording" | "paused" | "stopping";
export type WorkspaceStage = "prepare" | "live" | "review";

export function isImportedMeeting(meeting: Pick<Meeting, "tags">, job?: Pick<ImportJob, "retranscribe" | "recordingBackfill">) {
  return Boolean(job && !job.retranscribe && !job.recordingBackfill) || meeting.tags.includes("导入");
}

/** 本地 Whisper 的四种运行时（whisper.cpp / Python / CT2 / MLX）在 UI 上统一为一个选项。 */
export function isLocalTranscriptionTransport(transport: string | undefined) {
  return transport === "whisper-cpp"
    || transport === "whisper-python"
    || transport === "faster-whisper"
    || transport === "mlx-whisper";
}

export interface RecordingReadinessItem {
  id: "capture" | "microphone" | "transcription";
  label: string;
  value: string;
  /** 只在权限或能力受限时解释原因；正常态由值本身说明。 */
  detail?: string;
  tone: "ready" | "attention" | "neutral";
}

export interface RecordingReadiness {
  items: RecordingReadinessItem[];
  hasTranscription: boolean;
  microphoneNeedsAttention: boolean;
  systemAudioNeedsAttention: boolean;
}

/**
 * 阶段切换时是否自动打开独立的 AI 问答侧栏。会中问答嵌入实时总结，
 * 会后只有确有逐字稿或后台处理状态时才默认打开侧栏。
 */
export function shouldAutoOpenRightPanel(input: {
  stage: WorkspaceStage;
  transcriptCount: number;
  hasProcessingStatus?: boolean;
}) {
  if (input.stage === "prepare") return false;
  if (input.stage === "live") return false;
  return input.transcriptCount > 0 || Boolean(input.hasProcessingStatus);
}

/**
 * 导入会议是否仍停留在转写工作台三列布局。
 *
 * 转写一完成就回到会后整理布局：会议状态已经结束，说话人识别与纪要生成只是
 * 后台加工，不应继续把用户留在「实时转写」形态里。
 */
export function shouldUseTranscriptionWorkspace(input: {
  stage: WorkspaceStage | null;
  imported: boolean;
  job?: Pick<ImportJob, "status" | "transcriptionComplete">;
  jobsLoaded: boolean;
}) {
  if (!input.stage) return false;
  if (input.stage === "live") return true;
  if (!input.imported) return false;
  // 队列尚未回填时保持旧布局，避免首帧在两版布局之间闪动。
  if (!input.jobsLoaded) return true;
  if (!input.job) return false;
  return input.job.transcriptionComplete !== true && input.job.status !== "complete";
}

/**
 * 回放位置 → 正在播放的转写段落（歌词式同步的定位核心）。
 *
 * 二分找最后一个 startMs ≤ 播放位置的段落；段落区间内的间隙（沉默）
 * 保留上一段高亮直到下一段开始，避免高亮在段落之间闪烁消失。
 * 播放位置早于首段或转写为空时返回 null。
 */
export function findPlayingSegment(
  segments: TranscriptSegment[],
  playbackMs: number
): TranscriptSegment | null {
  if (playbackMs <= 0 || segments.length === 0) return null;
  let low = 0;
  let high = segments.length - 1;
  let index = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (segments[mid].startMs <= playbackMs) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (index < 0) return null;
  const candidate = segments[index];
  if (playbackMs < candidate.endMs) return candidate;
  const next = segments[index + 1];
  return !next || playbackMs < next.startMs ? candidate : null;
}

/**
 * starting/stopping 属于会中：此时必须持续显示录音状态与取消/保存反馈。
 * renderer 刚恢复时 meeting 可能仍是 recording/paused，短暂归入 live，随后录音
 * hook 会将不可恢复的会话标记为 interrupted 并自然回到 prepare。
 */
export function deriveWorkspaceStage(
  meetingStatus: MeetingStatus,
  recorderPhase: RecorderPhase
): WorkspaceStage {
  if (recorderPhase !== "idle" || meetingStatus === "recording" || meetingStatus === "paused") {
    return "live";
  }
  if (meetingStatus === "complete") return "review";
  return "prepare";
}

/**
 * 把已有权限/模型信息整理成会前可读状态。这里只读系统状态，不触发权限申请。
 */
export function buildRecordingReadiness(input: {
  mode: MeetingMode;
  microphone: SystemPermissionValue | null;
  screen?: SystemPermissionValue | null;
  systemAudioRequired?: boolean;
  transcriptionProfileName?: string;
}): RecordingReadiness {
  const microphone = describeMicrophone(input.microphone);
  const transcriptionReady = Boolean(input.transcriptionProfileName);
  const systemAudioNeedsAttention = Boolean(
    input.mode === "online"
    && input.systemAudioRequired
    && input.screen
    && input.screen !== "granted"
  );

  return {
    hasTranscription: transcriptionReady,
    microphoneNeedsAttention: microphone.tone === "attention",
    systemAudioNeedsAttention,
    items: [
      {
        id: "capture",
        label: "录音范围",
        value: input.mode === "online" ? "麦克风 + 系统音频" : "仅麦克风",
        detail: systemAudioNeedsAttention ? "系统音频尚未授权，开始时将先录麦克风。" : undefined,
        tone: systemAudioNeedsAttention ? "attention" : "ready"
      },
      {
        id: "microphone",
        label: "麦克风权限",
        value: microphone.value,
        detail: microphone.detail,
        tone: microphone.tone
      },
      {
        id: "transcription",
        label: "实时转写",
        value: input.transcriptionProfileName || "尚未配置",
        detail: transcriptionReady ? undefined : "仍可录音，但本次不会产生实时转写。",
        tone: transcriptionReady ? "ready" : "attention"
      }
    ]
  };
}

function describeMicrophone(value: SystemPermissionValue | null): Pick<RecordingReadinessItem, "value" | "detail" | "tone"> {
  if (value === "granted") {
    return { value: "已允许", tone: "ready" };
  }
  if (value === "denied" || value === "restricted") {
    return { value: "需要处理", detail: "系统已阻止访问。", tone: "attention" };
  }
  if (value === "not-determined") {
    return { value: "开始时确认", detail: "点击开始录音后，系统会请求麦克风权限。", tone: "neutral" };
  }
  return { value: "正在检查", tone: "neutral" };
}
