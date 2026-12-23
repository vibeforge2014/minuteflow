/**
 * 录音引擎（渲染层）：封装一次会议录音的完整生命周期——
 * 权限预检、双轨采集（麦克风 + 系统/屏幕音频）、MediaRecorder 分块归档、
 * 按停顿断句的独立转写块（5–12 秒）、实时电平表，以及「停止前等待所有音频块落盘」的安全收尾。
 * 供 hooks/useMeetingRecorder.ts 装配使用，通过 api 桥接主进程会话。
 *
 * 所属层：渲染层服务（音视频采集与转写调度）。
 * 主要导出：MeetingRecorder。
 */
import { shouldShowTranscriptionPlaceholder } from "./audio-activity";
import { resolveTranscriptionLanguage } from "../lib/transcription-presets";
import { isAppleOnDeviceUnsupported } from "../../shared/transcription-options.mjs";
import { api } from "../lib/api";
import { GATE_MAX_HOLD_MS, LiveTranscriptGate } from "../lib/live-transcript-gate";
import { LIVE_CHUNK_FALLBACK_MS, LIVE_CHUNK_MAX_MS, PauseEndpointer } from "../lib/pause-endpointer";
import {
  isMicrophonePermissionError,
  MICROPHONE_PERMISSION_REQUIRED,
  shouldRequestMicrophone,
  SYSTEM_AUDIO_PERMISSION_REQUIRED
} from "../lib/permissions";
import type { AudioTrackKind, Meeting, ModelProfile, TranscriptSegment, TranscriptionChunkResult, TranscriptionTimeRange } from "../types";

/** 可直接采集的轨道类型（"mixed" 仅用于已落盘的合成产物，不能采集）。 */
type CaptureTrack = Exclude<AudioTrackKind, "mixed">;
type LiveGap = TranscriptionTimeRange & { track: CaptureTrack; offsetMs: number };

/**
 * 停止录音时等待在途转写的宽限期。远程转录客户端超时是 330 秒，不能让它
 * 决定“停止”何时生效；超过宽限期先完成录音收尾，迟到结果直接丢弃
 * （音频已完整归档，可稍后从录音补转）。
 */
const STOP_TRANSCRIPTION_GRACE_MS = 8_000;

/** 实时转写连续失败的聚合状态；成功转写一块后自动恢复。 */
export interface LiveTranscriptionFailure {
  /** 最近一次失败的原因（已是可读中文，或网关原文）。 */
  message: string;
  /** 连续失败（重试耗尽）的音频块数。 */
  consecutive: number;
  /** 最近失败块在会议内的起始毫秒，用于提示「从第 N 分钟起未转写」。 */
  atMs: number;
}

/** 录音过程中向上层（UI/hook）回调的事件集合。 */
interface RecordingCallbacks {
  /** 每帧输入电平（0-1，麦克风/系统各一路），驱动录音条波形动画。 */
  onLevel(levels: { microphone: number; system: number }): void;
  /** 收到一段定稿转录（仅非空文本才回调），会取代对应的临时段。 */
  onTranscript(segment: TranscriptSegment): void;
  /** 某个音频块已送出转写，先显示一条临时（provisional）占位段。 */
  onProvisional(segment: TranscriptSegment): void;
  /** 临时占位段应当移除（该块转写失败或返回空文本），segmentId 为空时清空全部。 */
  onProvisionalSettled(segmentId: string): void;
  /** 在途转写任务数量变化（用于 UI 显示积压指示）。 */
  onTranscriptionQueue(size: number): void;
  /** 非致命告警（如系统音频不可用、写盘失败），UI 以 Toast 呈现但不中断录音。 */
  onWarning(message: string): void;
  /** 实时转写重试耗尽：UI 应展示可切换「本地 Whisper / 其他在线服务」的持久提示。 */
  onTranscriptionFailure?(failure: LiveTranscriptionFailure): void;
  /** 实时转写恢复成功（此前处于失败状态），UI 可收起失败提示。 */
  onTranscriptionRecovered?(): void;
  /** 系统/应用音频轨实际采集状态变化（开启 / 关闭 / 权限降级），驱动录音条实时开关与电平显示。 */
  onSystemAudioChange?(active: boolean): void;
}

/** 一条已绑定的采集轨道：流、归档录制器、块序号与在途落盘任务集合。 */
interface RecorderBinding {
  track: CaptureTrack;
  stream: MediaStream;
  /** 原始采集流（例如 getDisplayMedia 返回的含静默视频轨的流），收尾时一并释放防止轨道泄漏。 */
  sourceStream?: MediaStream;
  archive: MediaRecorder;
  offsetMs: number;
  coveredThroughMs: number;
  /** 归档块序号：主进程按 (track, sequence) 排序拼接，乱序会破坏音频。 */
  sequence: number;
  /** 在途的 recordings.append 任务集合；stop() 必须等它们全部落盘后才能收尾。 */
  pendingWrites: Set<Promise<void>>;
  /** 归档单独暂停过或采集中断过：文件时间轴与录音时间轴不再一致，会后精修不能整条替换。 */
  timelineDrift?: boolean;
}

interface CompletedTranscription {
  provisionalId: string;
  segments: TranscriptSegment[];
  /** 该块覆盖到的会议时间；双轨上屏闸门据此判断两条音轨是否已对齐。 */
  endMs?: number;
}

/** 模型未就绪时挂起待补转的音频块；音频已在内存，模型就绪后按签发顺序补转。 */
interface PendingBacklogChunk {
  sequence: number;
  provisionalId: string;
  data: ArrayBuffer;
  fileName: string;
  startMs: number;
  endMs: number;
  track: CaptureTrack;
  /** 补转尝试次数：驱动 4s/8s/15s 循环节奏。 */
  attempts: number;
  /** 签发该块时最近已定稿的文本；补转重发时沿用，避免用更新的文本串味。 */
  previousText?: string;
}

/** 每条采集轨独立按签发序号提交，网络返回顺序不会改变段落顺序或稳定 id。 */
interface TrackTranscriptionState {
  issued: number;
  nextCommit: number;
  completed: Map<number, CompletedTranscription>;
  /** 未就绪期间挂起的块（含签发时直接失败的与超限被挤掉的补位逻辑）。 */
  backlog: PendingBacklogChunk[];
}

/** 按优先级挑一个当前浏览器支持的编码（Chromium 优先 Opus/WebM），保证归档可被 FFmpeg 解码。 */
const supportedMimeType = () => [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4"
].find((type) => MediaRecorder.isTypeSupported(type)) ?? "";

/** 主进程标记「转录模型未就绪/未配置」的错误前缀：这类块要挂起补转，而不是放弃。 */
const STT_NOT_READY_MARKER = "[STT_NOT_READY]";

/** 转录模型未就绪（本地模型缺失/仍在下载、尚未选择档案）——按可恢复失败处理。 */
function isTranscriptionNotReadyFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes(STT_NOT_READY_MARKER) ||
    message.includes("本地模型尚未就绪") ||
    message.includes("尚未配置转录模型")
  );
}

/** 面向用户的未就绪提示：剥掉机器标记，附上「会自动补转」的预期说明。 */
function notReadyFailureMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  const readable = raw.split(STT_NOT_READY_MARKER).pop()?.trim() || "转录模型尚未就绪。";
  return `${readable}录音将继续，模型就绪后这段内容会自动补转。`;
}

/**
 * 4xx 配置类失败（密钥错误、端点不存在、模型名无效、文件被拒）重试也不会成功：
 * 主进程的错误文案带「转录模型请求失败：<status>」，据此跳过 1.5s/5s/15s 退避，
 * 让用户尽快看到「改用本地 Whisper」的提示。模型未就绪不在此列——它走补转队列。
 * Apple 语音识别不能在本机识别所选语言时同样如此：音频已归档，漏段在停录后补转。
 */
function isTerminalTranscriptionFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (isAppleOnDeviceUnsupported(message)) return true;
  const status = Number(/转录模型请求失败：(\d{3})/.exec(message)?.[1] ?? 0);
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** 补转队列上限（≈8 分钟音频/轨）：超过后放弃最旧的块，音频已归档可会后补转。 */
const MAX_BACKLOG_CHUNKS = 60;

/** 补转重试节奏：4s/8s/15s 循环，模型下载/配置期间不用高频请求空转。 */
const BACKLOG_RETRY_DELAYS_MS = [4_000, 8_000, 15_000];

/** 用统一编码与码率创建录制器（归档 96kbps / 转写块 64kbps 由调用方指定）。 */
function createAudioRecorder(stream: MediaStream, audioBitsPerSecond: number) {
  const mimeType = supportedMimeType();
  return new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    audioBitsPerSecond
  });
}

/**
 * 单场会议的录音会话对象。
 * 关键设计：
 * - 归档与转写解耦：归档用长时 MediaRecorder 每 15s 落一块保证文件完整；
 *   转写用独立的短时录制器每 8s 产一个自包含块，避免切割长 WebM 导致的解码错位。
 * - 停止语义：stop() 先停录制器，再等全部在途 append 落盘，最后才调 recordings.stop 收尾，
 *   确保不会丢最后一块或留下无法保存的录音。
 */
export class MeetingRecorder {
  private meeting: Meeting;
  /** 当前转写档案；未配置时暂存待识别的块。 */
  private sttProfile: ModelProfile | undefined;
  private glossary: string[];
  private callbacks: RecordingCallbacks;
  /** 用户配置的转写语言（zh / en / auto），来自全局偏好。 */
  private configuredLanguage: string;
  /** 主进程录音会话 id，append/stop 都要带上。 */
  private sessionId = "";
  private timelineBaseMs = 0;
  private startedAt: number | undefined;
  private pausedAt: number | undefined;
  private pausedMs = 0;
  private resumeListeners = new Set<() => void>();
  private uncoveredChunks = new Map<string, LiveGap>();
  private captureGaps: LiveGap[] = [];
  private bindings: RecorderBinding[] = [];
  /** 每条轨道的转写循环 Promise；stop 时等待它们退出。 */
  private transcriptionLoops: Array<Promise<void>> = [];
  private stopTranscription = false;
  private paused = false;
  private audioContext: AudioContext | null = null;
  /** 各轨道的电平分析器：录音中途动态挂接系统音频轨时直接注册进来，无需重建 rAF 采样循环。 */
  private analysers = new Map<CaptureTrack, AnalyserNode>();
  /** 电平表 rAF 句柄，stop 时取消。 */
  private analyserFrame = 0;
  /** 系统/应用音频轨当前是否处于有效采集状态。 */
  private systemAudioActive = false;
  /** 用户在录音中手动暂停系统音频轨时为 true：保留既有容器句柄避免 WebM 拼接损坏。 */
  private systemAudioMuted = false;
  private systemAudioToggling = false;
  private transcriptionQueue = 0;
  /** 在途转录请求；停止时只在有限宽限期内等待，网关挂起不能拖住录音收尾。 */
  private pendingTranscriptions = new Set<Promise<void>>();
  /** 停止时仍有转写请求未返回：随后到达的结果直接丢弃，避免写入已收尾的会议。 */
  private discardLateTranscriptions = false;
  /** 每条轨道的停顿断句器：底噪与音量估计跨块保留。 */
  private pauseEndpointers = new Map<CaptureTrack, PauseEndpointer>([
    ["microphone", new PauseEndpointer()],
    ["system", new PauseEndpointer()]
  ]);
  /** 正在采集的独立转写块（按轨分组）；停止或关闭系统音时可定点立即结束。 */
  private standaloneRecorders = new Map<CaptureTrack, Set<() => void>>([
    ["microphone", new Set()],
    ["system", new Set()]
  ]);
  private transcriptionStates = new Map<CaptureTrack, TrackTranscriptionState>();
  /**
   * 每条轨道最近已定稿的文本尾部。Whisper 系引擎的 initial_prompt 带上前文后，
   * 专有名词与断句风格会跨块保持一致；两条轨道分开存，避免把远端发言人的话
   * 塞进麦克风轨的上下文。
   */
  private transcriptTails = new Map<CaptureTrack, string>();
  /** 双轨上屏闸门：两条音轨都转写到同一时间点后才上屏，新内容始终追加在末尾。 */
  private liveGate = new LiveTranscriptGate();
  private liveGateTimer: number | null = null;
  /** 补转队列的顺序重试定时器；积压清空或停止时不再续期。 */
  private backlogTimer: number | null = null;
  /** 连续失败块数；任一块成功即归零，用于避免整场录音只弹一次或每块都弹。 */
  private transcriptionFailureStreak = 0;
  /** 用户在启动过程中取消（start 会被 reject）。 */
  private startCancelled = false;
  /** 挂起的 getUserMedia/getDisplayMedia 的取消句柄。 */
  private rejectStart: ((error: Error) => void) | null = null;

  constructor(
    meeting: Meeting,
    sttProfile: ModelProfile | undefined,
    glossary: string[],
    callbacks: RecordingCallbacks,
    options: { transcriptionLanguage?: string } = {}
  ) {
    this.meeting = meeting;
    this.sttProfile = sttProfile;
    this.glossary = glossary;
    this.callbacks = callbacks;
    this.configuredLanguage = options.transcriptionLanguage || "zh";
  }

  private effectiveLanguage() {
    return resolveTranscriptionLanguage(undefined, this.sttProfile?.options, this.configuredLanguage);
  }

  /**
   * 会议时间轴上的当前位置。继续录音时从已有内容的末尾（timelineBaseMs）接着往后排，
   * 新旧段落的时间戳不会重叠；各音轨的 offsetMs 也是这条时间轴上的位置。
   */
  private positionMs() {
    const now = this.pausedAt ?? performance.now();
    return this.timelineBaseMs + Math.max(0, Math.round(now - (this.startedAt ?? now) - this.pausedMs));
  }

  /** 本次录音在会议时间轴上的起点（start() 成功后有效）。 */
  get timelineStartMs() {
    return this.timelineBaseMs;
  }

  private noteCaptureGap(binding: RecorderBinding, throughMs: number) {
    const startMs = binding.coveredThroughMs;
    if (throughMs - startMs >= 150) {
      this.captureGaps.push({ track: binding.track, offsetMs: binding.offsetMs, startMs, endMs: throughMs });
    }
  }

  /**
   * 启动录音：权限预检 → 建主进程会话 → 采集麦克风（线上会议再叠加系统音频轨）→ 启动电平表。
   * 任何一步失败都会停止已开的轨道/录制器并 abort 会话，不留半启动状态。
   * 麦克风状态可能滞后：未显示 granted 时先请求一次，但最终以真实 getUserMedia 结果为准。
   * macOS 系统音频仍只在首run流程准备，正常录音不主动重开系统权限选择器。
   */
  async start() {
    const permissions = await api.system.getPermissions();
    if (shouldRequestMicrophone(permissions.microphone)) {
      // macOS 由主进程触发系统请求；Windows/未知状态仍会继续走 getUserMedia，
      // 让 Chromium 用实际采集结果纠正可能过期的 systemPreferences 状态。
      await api.system.requestMicrophone().catch(() => undefined);
    }
    const systemPermissionMissing = this.meeting.mode === "online"
      && permissions.systemAudioRequired
      && permissions.screen !== "granted";
    const session = await api.recordings.start(this.meeting.id);
    this.sessionId = session.sessionId;
    this.timelineBaseMs = Math.max(0, Math.round(Number(session.timelineBaseMs) || 0));
    try {
      let microphone: MediaStream;
      try {
        microphone = await this.requestMedia({
          audio: {
            // 线上会议开启回声消除，避免扬声器里的远端声音被麦克风重复录到。
            echoCancellation: this.meeting.mode === "online",
            // 两种模式都关闭 WebRTC 降噪/自动增益：实测远场多人 + 背景媒体音频
            // 会被降噪压制变形，pyannote 漏检大部分语音、声纹聚类塌缩成 1 人，
            // 转写也会吞字。与导入链路「Whisper 级前端不加滤镜」同口径；
            // 音量差异由主进程转写前的统一音质增强（响度归一）处理。
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1
          }
        }, 30_000, "等待麦克风授权超时，请在系统设置中允许录音后重试。");
      } catch (error) {
        if (isMicrophonePermissionError(error)) {
          throw new Error(`${MICROPHONE_PERMISSION_REQUIRED} 麦克风权限未允许，请授权后重试。`);
        }
        throw error;
      }
      await this.bindStream("microphone", microphone);

      if (this.meeting.mode === "online") {
        if (systemPermissionMissing) {
          // 系统音频权限尚未开启时顺滑降级为先录麦克风，绝不阻断开会也不私自弹出系统权限框。
          this.setSystemAudioActive(false);
          this.callbacks.onWarning(`${SYSTEM_AUDIO_PERMISSION_REQUIRED} 系统音频权限未开启，当前仅录制麦克风。`);
        } else {
          await this.attachSystemAudioStream();
        }
      } else {
        this.setSystemAudioActive(false);
      }
      if (this.startCancelled) throw new Error("录音启动已取消。");
      this.startLevelMeter();
      return session;
    } catch (error) {
      for (const binding of this.bindings) {
        if (binding.archive.state !== "inactive") binding.archive.stop();
        this.stopBindingTracks(binding);
      }
      await api.recordings.abort({
        meetingId: this.meeting.id,
        sessionId: this.sessionId
      }).catch(() => {});
      throw error;
    }
  }

  private setSystemAudioActive(active: boolean) {
    this.systemAudioActive = active;
    this.callbacks.onSystemAudioChange?.(active);
    // 重新开启时从当前时刻起算，不去等关闭期间本就不存在的远端内容；
    // 关闭时麦克风不再需要等它，立即放行被压住的内容。
    if (active) this.liveGate.resumeTrack("system", this.positionMs());
    else this.releaseLiveGate();
  }

  private stopBindingTracks(binding: RecorderBinding) {
    for (const track of binding.stream.getTracks()) track.stop();
    if (binding.sourceStream) {
      for (const track of binding.sourceStream.getTracks()) track.stop();
    }
  }

  /** 请求系统音频回环流并绑定到 "system" 采集轨（启动与录音中动态开启共用）。 */
  private async attachSystemAudioStream(): Promise<boolean> {
    try {
      // 屏幕采集只为了拿到系统音频轨：请求最小规格视频（部分平台强制要求视频轨）后立即禁用。
      const display = await this.requestDisplayMedia({
        video: { width: { ideal: 2 }, height: { ideal: 2 }, frameRate: { ideal: 1, max: 1 } },
        audio: true
      }, 30_000);
      const audioTracks = display.getAudioTracks();
      if (audioTracks.length) {
        const audioStream = new MediaStream(audioTracks);
        for (const videoTrack of display.getVideoTracks()) videoTrack.enabled = false;
        this.systemAudioMuted = false;
        const binding = await this.bindStream("system", audioStream, display);
        if (this.paused && binding.archive.state === "recording") {
          binding.archive.pause();
        }
        this.attachAnalyser(binding);
        this.setSystemAudioActive(true);
        audioTracks[0]?.addEventListener("ended", () => {
          if (this.stopTranscription) return;
          binding.timelineDrift = true;
          this.analysers.delete("system");
          this.setSystemAudioActive(false);
          this.callbacks.onWarning("系统音频采集已中断，将继续录制麦克风。");
        }, { once: true });
        return true;
      }
      this.setSystemAudioActive(false);
      this.callbacks.onWarning("系统音频流为空，将继续录制麦克风。请检查系统录音权限。");
      for (const track of display.getTracks()) track.stop();
      return false;
    } catch (error) {
      if (this.startCancelled) throw error;
      this.setSystemAudioActive(false);
      this.callbacks.onWarning(
        error instanceof Error && error.name === "NotAllowedError"
          ? `${SYSTEM_AUDIO_PERMISSION_REQUIRED} 未授权系统音频，将继续录制麦克风。`
          : "系统音频启动失败，将继续录制麦克风。"
      );
      return false;
    }
  }

  /** 录音中动态开启系统/应用音频采集（无需停止重录）。 */
  async enableSystemAudio(): Promise<boolean> {
    if (this.stopTranscription || this.systemAudioToggling) return this.systemAudioActive;
    const existing = this.bindings.find((binding) => binding.track === "system");
    if (existing && existing.stream.active) {
      this.systemAudioMuted = false;
      for (const track of existing.stream.getAudioTracks()) track.enabled = true;
      if (!this.paused && existing.archive.state === "paused") {
        existing.archive.resume();
      }
      this.setSystemAudioActive(true);
      this.wakeCaptureLoops();
      return true;
    }
    this.systemAudioToggling = true;
    try {
      const permissions = await api.system.getPermissions();
      if (permissions.systemAudioRequired && permissions.screen !== "granted") {
        this.setSystemAudioActive(false);
        this.callbacks.onWarning(`${SYSTEM_AUDIO_PERMISSION_REQUIRED} 系统音频权限未开启，请在系统设置中授权后再开启。`);
        return false;
      }
      const attached = await this.attachSystemAudioStream();
      if (attached) this.meeting = { ...this.meeting, mode: "online" };
      return attached;
    } finally {
      this.systemAudioToggling = false;
    }
  }

  /** 录音中关闭系统/应用音频采集：暂停系统轨归档与转写循环，保持 WebM 容器连续可随时重新开启。 */
  disableSystemAudio() {
    if (this.stopTranscription) return;
    this.systemAudioMuted = true;
    this.stopStandaloneRecorders("system");
    const existing = this.bindings.find((binding) => binding.track === "system");
    if (existing) {
      existing.timelineDrift = true;
      if (existing.archive.state === "recording") existing.archive.pause();
      for (const track of existing.stream.getAudioTracks()) track.enabled = false;
    }
    this.setSystemAudioActive(false);
  }

  /** 用户主动取消启动：标记取消、reject 挂起的授权请求，并停掉已开的轨道。 */
  cancelStart() {
    this.startCancelled = true;
    this.rejectStart?.(new Error("录音启动已取消。"));
    for (const binding of this.bindings) {
      if (binding.archive.state !== "inactive") binding.archive.stop();
      this.stopBindingTracks(binding);
    }
  }

  private requestMedia(constraints: MediaStreamConstraints, timeoutMs: number, timeoutMessage: string) {
    return this.withStartDeadline(
      navigator.mediaDevices.getUserMedia(constraints),
      timeoutMs,
      timeoutMessage
    );
  }

  private requestDisplayMedia(constraints: DisplayMediaStreamOptions, timeoutMs: number) {
    return this.withStartDeadline(
      navigator.mediaDevices.getDisplayMedia(constraints),
      timeoutMs,
      "等待系统音频授权超时，将继续录制麦克风。"
    );
  }

  /**
   * 给授权请求加「用户取消 + 超时」双保险：Promise.race 原始请求/取消/超时三者。
   * 输掉的那路拿到的流必须立刻 stop，防止轨道泄漏（常见于用户先取消后授权弹窗才返回）。
   */
  private withStartDeadline(request: Promise<MediaStream>, timeoutMs: number, timeoutMessage: string) {
    let settled = false;
    const cancellation = new Promise<MediaStream>((_resolve, reject) => {
      this.rejectStart = reject;
    });
    const timeout = new Promise<MediaStream>((_resolve, reject) => {
      window.setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    });
    request.then((stream) => {
      if (settled || this.startCancelled) {
        for (const track of stream.getTracks()) track.stop();
      }
    }).catch(() => {});
    return Promise.race([request, cancellation, timeout]).then((stream) => {
      settled = true;
      this.rejectStart = null;
      if (this.startCancelled) {
        for (const track of stream.getTracks()) track.stop();
        throw new Error("录音启动已取消。");
      }
      return stream;
    }, (error) => {
      settled = true;
      this.rejectStart = null;
      throw error;
    });
  }

  /**
   * 绑定一条采集轨道：创建 15s 分块的归档录制器，dataavailable 时把块经 IPC 追加到主进程；
   * 若配置了 stt 档案，同时为该轨道启动独立的转写循环。
   */
  private async bindStream(track: CaptureTrack, stream: MediaStream, sourceStream?: MediaStream) {
    const archive = createAudioRecorder(stream, 96_000);
    this.startedAt ??= performance.now();
    const offsetMs = this.positionMs();
    const binding: RecorderBinding = {
      track,
      stream,
      sourceStream,
      archive,
      offsetMs,
      coveredThroughMs: offsetMs,
      sequence: 0,
      pendingWrites: new Set()
    };
    archive.addEventListener("dataavailable", (event) => {
      if (!event.data.size) return;
      // 归档块写入：登记到 pendingWrites，让 stop() 能等它真正落盘后再收尾。
      const write = (async () => {
        try {
          const data = await event.data.arrayBuffer();
          await api.recordings.append({
            meetingId: this.meeting.id,
            sessionId: this.sessionId,
            track,
            sequence: binding.sequence++,
            data,
            mimeType: event.data.type || archive.mimeType
          });
        } catch (error) {
          this.callbacks.onWarning(
            error instanceof Error ? error.message : "录音块写入失败，请检查磁盘空间。"
          );
          throw error;
        }
      })();
      binding.pendingWrites.add(write);
      // 写完（无论成败）即从集合移除；错误已在上面回调过 onWarning。
      void write.catch(() => {}).finally(() => binding.pendingWrites.delete(write));
    });
    // 15 秒一块：兼顾落盘及时性与块数量（IPC 传输次数）。
    archive.start(15_000);
    this.bindings.push(binding);

    this.transcriptionStates.set(track, { issued: 0, nextCommit: 0, completed: new Map(), backlog: [] });
    this.liveGate.startTrack(track, offsetMs);
    this.transcriptionLoops.push(this.runTranscriptionLoop(binding));
    return binding;
  }

  /**
   * 转写循环：每轮独立录一个自包含块（录满 5 秒后在说话停顿处结束，最长 12 秒），
   * 立刻送主进程转写（不落盘、用完即弃）。
   * 块送出时先经 onProvisional 显示“转写中”占位段，定稿结果到达后被合并逻辑取代；
   * 瞬时失败按 1.5s/5s/15s 退避多轮重试，仍失败才告警并留空该块（按序提交不受影响）。
   * 暂停期间只休眠不采集；块时间戳换算为相对会议起点，供转写段落排序与播放器同步。
   */
  private async runTranscriptionLoop(binding: RecorderBinding) {
    const { track, stream, offsetMs } = binding;
    const state = this.transcriptionStates.get(track)!;
    while (!this.stopTranscription && stream.active) {
      if (this.paused || (track === "system" && this.systemAudioMuted)) {
        await new Promise<void>((resolve) => this.resumeListeners.add(resolve));
        continue;
      }
      const startMs = this.positionMs();
      const chunk = await this.captureStandaloneChunk(track, stream);
      if (this.discardLateTranscriptions) break;
      if (!chunk.blob?.size || chunk.endMs <= startMs) continue;
      this.noteCaptureGap(binding, startMs);
      const { blob, endMs } = chunk;
      binding.coveredThroughMs = endMs;
      const sequence = state.issued++;
      // 占位临时段：与最终段落共享时间区间与轨道，mergeTranscriptSegments 会用定稿结果替换它。
      const provisional: TranscriptSegment = {
        id: `provisional-${track}-${sequence}-${startMs}`,
        startMs,
        endMs,
        speakerId: track === "microphone" ? "me" : "remote",
        speakerName: track === "microphone" ? "我" : "远端发言人",
        text: "……",
        status: "provisional",
        track
      };
      this.uncoveredChunks.set(provisional.id, { track, offsetMs, startMs, endMs });
      const profileId = this.sttProfile?.id;
      const language = this.effectiveLanguage();
      const fileName = `${track}-${startMs}.${blob.type.includes("mp4") ? "m4a" : "webm"}`;
      const previousText = this.transcriptTails.get(track) ?? "";
      this.transcriptionQueue += 1;
      this.callbacks.onTranscriptionQueue(this.transcriptionQueue);
      const transcription = (async () => {
        const data = await blob.arrayBuffer();
        if (this.discardLateTranscriptions) return;
        if (!profileId) {
          this.parkChunkForBacklog(state, {
            sequence, provisionalId: provisional.id, data, fileName, startMs, endMs, track, attempts: 0, previousText
          });
          this.ensureBacklogDrain();
          return;
        }

        // Decode in parallel with the next capture. During stop the tail goes
        // straight to recognition, since there is no need to animate a placeholder.
        if (!this.stopTranscription && !this.paused) {
          void shouldShowTranscriptionPlaceholder(data, (copy) =>
            this.audioContext?.decodeAudioData(copy) ?? Promise.reject(new Error("音频解码未就绪"))
          ).then((visible) => {
            if (visible && !this.stopTranscription && !this.paused
              && this.uncoveredChunks.has(provisional.id) && sequence >= state.nextCommit
              && !state.completed.has(sequence)) this.callbacks.onProvisional(provisional);
          });
        }
        const request = () => api.transcription.processChunk({
          profileId, data, fileName, language, startMs, endMs, track,
          meetingId: this.meeting.id, glossary: this.glossary, previousText
        });
        // 网关/本地运行时偶发失败：按 1.5s/5s/15s 退避多轮重试（每次请求内部还会再重试
        // 瞬时 5xx/网络抖动），仍失败才告警并以空结果提交——该块留空，已归档音频可在
        // 会后通过导入流程补转录；按序提交机制保证后续块不会被卡住。
        const retryDelaysMs = [1_500, 5_000, 15_000];
        let result: TranscriptionChunkResult = { segments: [] };
        let failure: unknown;
        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
          if (attempt > 0) {
            // 停止录音/切换档案时不再等待退避，避免拖慢收尾；本次失败按告警处理。
            if (this.stopTranscription || this.sttProfile?.id !== profileId) break;
            await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt - 1]));
            if (this.stopTranscription || this.sttProfile?.id !== profileId) break;
          }
          try {
            result = await request();
            failure = undefined;
            break;
          } catch (error) {
            failure = error;
            // 4xx 配置错误（密钥/端点/模型名）不会因重试恢复，立即触发失败提示；
            // 模型未就绪同样不退避——它走下面的补转队列，等模型就绪后重发。
            if (isTerminalTranscriptionFailure(error) || isTranscriptionNotReadyFailure(error)) break;
          }
        }
        // 停止时宽限期已过：这次请求的结果不再写回会议（录音文件已完整归档）。
        if (this.discardLateTranscriptions) return;
        if (failure !== undefined) {
          if (isTranscriptionNotReadyFailure(failure)) {
            // 模型未就绪：块挂入补转队列，占位段保留；模型就绪后自动按序补转。
            this.parkChunkForBacklog(state, {
              sequence,
              provisionalId: provisional.id,
              data,
              fileName,
              startMs,
              endMs,
              track,
              attempts: 0,
              previousText
            });
            this.transcriptionFailureStreak += 1;
            this.callbacks.onTranscriptionFailure?.({
              message: notReadyFailureMessage(failure),
              consecutive: this.transcriptionFailureStreak,
              atMs: startMs
            });
            this.ensureBacklogDrain();
            return;
          }
          this.transcriptionFailureStreak += 1;
          this.callbacks.onTranscriptionFailure?.({
            message: failure instanceof Error ? failure.message : "转录任务失败",
            consecutive: this.transcriptionFailureStreak,
            atMs: startMs
          });
        } else {
          const recognized = result.segments.some((segment) => segment.text.trim());
          if (recognized || result.outcome === "silent") this.uncoveredChunks.delete(provisional.id);
          if (recognized && this.transcriptionFailureStreak > 0) {
            this.transcriptionFailureStreak = 0;
            this.callbacks.onTranscriptionRecovered?.();
          }
        }
        state.completed.set(sequence, {
          provisionalId: provisional.id,
          segments: result.segments.filter((segment) => segment.text.trim()),
          endMs
        });
        this.commitCompletedTranscriptions(track);
      })();
      this.pendingTranscriptions.add(transcription);
      void transcription.catch(() => {
        if (this.discardLateTranscriptions) return;
        state.completed.set(sequence, { provisionalId: provisional.id, segments: [], endMs });
        this.commitCompletedTranscriptions(track);
      }).finally(() => {
        this.pendingTranscriptions.delete(transcription);
        this.transcriptionQueue = Math.max(0, this.transcriptionQueue - 1);
        if (!this.discardLateTranscriptions) this.callbacks.onTranscriptionQueue(this.transcriptionQueue);
      });
    }
  }

  /**
   * 录音进行中切换转写档案：下一个 8 秒块即用新档案，无需中断录音。
   * 已有补转积压时立即唤醒排空循环（profileId 在发送时重新解析，新档案即刻生效）。
   */
  updateSttProfile(profile: ModelProfile | undefined) {
    this.sttProfile = profile;
    if (this.hasBacklogChunks()) this.ensureBacklogDrain();
  }

  // MARK: 补转队列 —— 模型未就绪期间的块挂起排队，模型就绪后按签发顺序自动补转。

  /** 是否还有待补转的块。 */
  private hasBacklogChunks() {
    for (const state of this.transcriptionStates.values()) {
      if (state.backlog.length) return true;
    }
    return false;
  }

  /** 时间轴上最早的挂起块（各轨内部仍按签发顺序排空，跨轨只影响先后不影响顺序保证）。 */
  private oldestBacklogChunk() {
    let oldest: PendingBacklogChunk | undefined;
    for (const state of this.transcriptionStates.values()) {
      const candidate = state.backlog[0];
      if (candidate && (!oldest || candidate.startMs < oldest.startMs)) {
        oldest = candidate;
      }
    }
    return oldest;
  }

  /** 块入队；超限时放弃最旧的块（音频已归档，可会后补转），保持内存有界。 */
  private parkChunkForBacklog(state: TrackTranscriptionState, entry: PendingBacklogChunk) {
    if (state.backlog.length >= MAX_BACKLOG_CHUNKS) {
      const dropped = state.backlog[0];
      if (dropped) this.settleBacklogChunk(dropped, { provisionalId: dropped.provisionalId, segments: [] });
    }
    state.backlog.push(entry);
    state.backlog.sort((left, right) => left.sequence - right.sequence);
    this.transcriptionQueue += 1;
    this.callbacks.onTranscriptionQueue(this.transcriptionQueue);
  }

  /** 挂起块落定：从队列移除、归还在途计数，并按序提交（占位段在此被替换或清除）。 */
  private settleBacklogChunk(entry: PendingBacklogChunk, result: CompletedTranscription) {
    const state = this.transcriptionStates.get(entry.track);
    const index = state?.backlog.indexOf(entry) ?? -1;
    if (!state || index < 0) return;
    state.backlog.splice(index, 1);
    this.transcriptionQueue = Math.max(0, this.transcriptionQueue - 1);
    this.callbacks.onTranscriptionQueue(this.transcriptionQueue);
    state.completed.set(entry.sequence, { endMs: entry.endMs, ...result });
    this.commitCompletedTranscriptions(entry.track);
  }

  /** 补转在途互斥锁：防止定时器与 updateSttProfile 并发重发同一个最旧挂起块。 */
  private drainingBacklog = false;

  /** 补转队列非空时安排下一次重试；节奏随最旧块的尝试次数在 4s/8s/15s 间循环。 */
  private ensureBacklogDrain() {
    if (this.backlogTimer !== null || this.drainingBacklog || this.stopTranscription || !this.sttProfile?.id) return;
    const oldest = this.oldestBacklogChunk();
    if (!oldest) return;
    const delay = BACKLOG_RETRY_DELAYS_MS[oldest.attempts % BACKLOG_RETRY_DELAYS_MS.length];
    this.backlogTimer = window.setTimeout(() => {
      this.backlogTimer = null;
      const pending = this.drainBacklogOnce();
      this.pendingTranscriptions.add(pending);
      void pending.finally(() => this.pendingTranscriptions.delete(pending));
    }, delay);
  }

  /**
   * 补转一轮：取最旧的挂起块用当前档案重发。成功则按序提交（顺带放行
   * 之后已成功的块）；仍不就绪或网络失败则留在队列按节奏继续，模型
   * 就绪后首个成功块（含静音块）会触发 onTranscriptionRecovered 收起提示。
   */
  private async drainBacklogOnce() {
    if (this.drainingBacklog || this.stopTranscription || this.discardLateTranscriptions || this.paused) return;
    const entry = this.oldestBacklogChunk();
    if (!entry) return;
    if (!this.sttProfile?.id) {
      // 档案尚未配置：不发请求、不空转定时器；配置/切换档案时 updateSttProfile 会再次唤醒。
      return;
    }
    this.drainingBacklog = true;
    entry.attempts += 1;
    try {
      const result = await api.transcription.processChunk({
        profileId: this.sttProfile.id,
        data: entry.data,
        fileName: entry.fileName,
        language: this.effectiveLanguage(),
        startMs: entry.startMs,
        endMs: entry.endMs,
        track: entry.track,
        meetingId: this.meeting.id,
        glossary: this.glossary,
        previousText: entry.previousText ?? ""
      });
      if (this.discardLateTranscriptions || !this.transcriptionStates.get(entry.track)?.backlog.includes(entry)) return;
      const recognized = result.segments.some((segment) => segment.text.trim());
      const recovered = recognized || result.outcome === "silent";
      if (recovered) this.uncoveredChunks.delete(entry.provisionalId);
      if (recovered && this.transcriptionFailureStreak > 0) {
        this.transcriptionFailureStreak = 0;
        this.callbacks.onTranscriptionRecovered?.();
      }
      this.settleBacklogChunk(entry, {
        provisionalId: entry.provisionalId,
        segments: result.segments.filter((segment) => segment.text.trim())
      });
    } catch (error) {
      if (this.discardLateTranscriptions) return;
      if (isTranscriptionNotReadyFailure(error)) {
        this.transcriptionFailureStreak += 1;
        this.callbacks.onTranscriptionFailure?.({
          message: notReadyFailureMessage(error),
          consecutive: this.transcriptionFailureStreak,
          atMs: entry.startMs
        });
      } else if (isTerminalTranscriptionFailure(error)) {
        // 配置类错误（密钥/端点）重试也不会成功：放弃该块，让后续块按序放行。
        this.settleBacklogChunk(entry, { provisionalId: entry.provisionalId, segments: [] });
        this.transcriptionFailureStreak += 1;
        this.callbacks.onTranscriptionFailure?.({
          message: error instanceof Error ? error.message : "转录任务失败",
          consecutive: this.transcriptionFailureStreak,
          atMs: entry.startMs
        });
      }
      // 其余错误（网络/5xx）留在队列按节奏重试；持续失败由既有 banner 呈现。
    } finally {
      this.drainingBacklog = false;
      if (this.hasBacklogChunks() && this.sttProfile?.id) this.ensureBacklogDrain();
    }
  }

  /** 只提交从 nextCommit 开始的连续完成结果；较晚窗口先返回时暂存在 completed 中。 */
  private commitCompletedTranscriptions(track: CaptureTrack) {
    if (this.discardLateTranscriptions) return;
    const state = this.transcriptionStates.get(track);
    if (!state) return;
    while (state.completed.has(state.nextCommit)) {
      const completed = state.completed.get(state.nextCommit)!;
      state.completed.delete(state.nextCommit);
      state.nextCommit += 1;
      this.liveGate.push({
        track,
        endMs: completed.endMs ?? 0,
        provisionalId: completed.provisionalId,
        segments: completed.segments
      }, performance.now());
      // 只在按顺序定稿后推进上下文：乱序返回的块不会把后文提前喂给前一块。
      const text = completed.segments.map((segment) => segment.text ?? "").join("");
      if (text) {
        const tail = `${this.transcriptTails.get(track) ?? ""}${text}`;
        this.transcriptTails.set(track, tail.slice(-240));
      }
    }
    this.releaseLiveGate();
  }

  /** 仍在采集、需要等它对齐的音轨：暂停中的系统音频或已断开的音轨不参与等待。 */
  private gatedTracks(): CaptureTrack[] {
    return [...this.transcriptionStates.keys()].filter((track) => track !== "system" || this.systemAudioActive);
  }

  /**
   * 放行已对齐的转写：先撤掉对应的「转写中」占位，再按时间顺序上屏。
   * 某条音轨迟迟不前进时，闸门最多压 10 秒，到点后由定时器复查放行。
   */
  private releaseLiveGate({ flush = false } = {}) {
    if (this.discardLateTranscriptions) return;
    const now = performance.now();
    const { segments, settledProvisionalIds } = this.liveGate.release(this.gatedTracks(), now, { flush });
    for (const id of settledProvisionalIds) this.callbacks.onProvisionalSettled(id);
    for (const segment of segments) this.callbacks.onTranscript(segment);
    if (this.liveGateTimer !== null) {
      window.clearTimeout(this.liveGateTimer);
      this.liveGateTimer = null;
    }
    if (this.liveGate.pending && !flush) {
      const wait = Math.max(250, this.liveGate.oldestHeldAt() + GATE_MAX_HOLD_MS - now);
      this.liveGateTimer = window.setTimeout(() => {
        this.liveGateTimer = null;
        this.releaseLiveGate();
      }, wait);
    }
  }

  /**
   * 单独录一个自包含块（起止各产生一次事件），避免切割长录制流导致的时间戳错位。
   * 有电平分析器时由 PauseEndpointer 决定何时结束（切在停顿里）；没有时按 8 秒定长。
   */
  private captureStandaloneChunk(track: CaptureTrack, stream: MediaStream) {
    return new Promise<{ blob: Blob | null; endMs: number }>((resolve) => {
      let endMs: number | undefined;
      if (this.stopTranscription || !stream.active) return resolve({ blob: null, endMs: this.positionMs() });
      const chunks: BlobPart[] = [];
      const recorder = createAudioRecorder(stream, 64_000);
      const trackSet = this.standaloneRecorders.get(track);
      const finish = () => {
        if (recorder.state === "inactive") return;
        endMs = this.positionMs();
        recorder.stop();
      };
      let poll: number | undefined;
      let timeout: number | undefined;
      trackSet?.add(finish);
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener("stop", () => {
        if (timeout !== undefined) window.clearTimeout(timeout);
        if (poll !== undefined) window.clearInterval(poll);
        trackSet?.delete(finish);
        const blob = chunks.length ? new Blob(chunks, { type: recorder.mimeType }) : null;
        resolve({ blob, endMs: endMs ?? this.positionMs() });
      }, { once: true });
      recorder.start();
      const analyser = this.analysers.get(track);
      const endpointer = this.pauseEndpointers.get(track);
      if (analyser && endpointer && typeof analyser.getFloatTimeDomainData === "function") {
        const startedAt = performance.now();
        const samples = new Float32Array(analyser.fftSize);
        endpointer.startChunk();
        poll = window.setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          let energy = 0;
          for (const sample of samples) energy += sample * sample;
          if (endpointer.push(Math.sqrt(energy / samples.length), performance.now() - startedAt)) finish();
        }, 50);
      }
      // 定时器兜底：断句器在上限处自己会结束；没有分析器时这里就是 8 秒定长。
      timeout = window.setTimeout(finish, poll === undefined ? LIVE_CHUNK_FALLBACK_MS : LIVE_CHUNK_MAX_MS + 500);
    });
  }

  private attachAnalyser(binding: RecorderBinding) {
    if (!this.audioContext || this.audioContext.state === "closed") return;
    try {
      const analyser = this.audioContext.createAnalyser();
      // 2048 点（48 kHz 下约 43 毫秒）：停顿断句每 50 毫秒读一次，窗口基本首尾相接不漏音。
      analyser.fftSize = 2048;
      this.audioContext.createMediaStreamSource(binding.stream).connect(analyser);
      this.analysers.set(binding.track, analyser);
    } catch {
      // 某些无音频帧的虚拟流在部分环境下可能无法建源，忽略即可不影响录音。
    }
  }

  /** 启动 rAF 电平表：每条轨接一个 AnalyserNode，按 RMS 计算输入电平（×4.5 增益后截断到 1）。 */
  private startLevelMeter() {
    if (!this.audioContext || this.audioContext.state === "closed") this.audioContext = new AudioContext();
    this.analysers.clear();
    for (const binding of this.bindings) this.attachAnalyser(binding);
    const sample = () => {
      const levels = { microphone: 0, system: 0 };
      for (const [track, analyser] of this.analysers.entries()) {
        if (track === "system" && this.systemAudioMuted) {
          levels.system = 0;
          continue;
        }
        const values = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(values);
        const rms = Math.sqrt(values.reduce((sum, value) => {
          const centered = (value - 128) / 128;
          return sum + centered * centered;
        }, 0) / values.length);
        levels[track] = Math.min(1, rms * 4.5);
      }
      this.callbacks.onLevel(levels);
      this.analyserFrame = requestAnimationFrame(sample);
    };
    sample();
  }

  /** 暂停：归档录制器 pause，转写循环进入休眠（轨道保持打开，快速恢复不断流）。 */
  pause() {
    if (this.paused || this.stopTranscription) return;
    this.pausedAt = performance.now();
    this.paused = true;
    this.stopStandaloneRecorders();
    for (const binding of this.bindings) {
      if (binding.archive.state === "recording") binding.archive.pause();
    }
  }

  /** 恢复：归档录制器 resume，转写循环恢复采集；有补转积压时一并唤醒排空。 */
  resume() {
    if (!this.paused || this.stopTranscription) return;
    this.pausedMs += performance.now() - (this.pausedAt ?? performance.now());
    this.pausedAt = undefined;
    this.paused = false;
    for (const binding of this.bindings) {
      if (binding.track === "system" && this.systemAudioMuted) continue;
      if (binding.archive.state === "paused") binding.archive.resume();
    }
    this.wakeCaptureLoops();
    if (this.hasBacklogChunks()) this.ensureBacklogDrain();
  }

  /**
   * 放弃录音并回收资源（不产出文件）：停转写循环与电平表、等归档录制器停止、
   * 关轨道与 AudioContext，最后 recordings.abort 让主进程删除 .partial 并把会议退回草稿。
   * 供启动过程中用户取消（stop 晚于最后一次取消检查的窄竞态）时兜底使用。
   */
  async abort() {
    this.stopTranscription = true;
    this.discardLateTranscriptions = true;
    this.stopStandaloneRecorders();
    this.wakeCaptureLoops();
    cancelAnimationFrame(this.analyserFrame);
    const stops = this.bindings.map((binding) => new Promise<void>((resolve) => {
      if (binding.archive.state === "inactive") return resolve();
      binding.archive.addEventListener("stop", () => resolve(), { once: true });
      binding.archive.stop();
    }));
    await Promise.all(stops);
    for (const binding of this.bindings) {
      this.stopBindingTracks(binding);
    }
    this.analysers.clear();
    this.setSystemAudioActive(false);
    await this.audioContext?.close().catch(() => {});
    return api.recordings.abort({
      meetingId: this.meeting.id,
      sessionId: this.sessionId
    });
  }

  /**
   * 停止录音并安全收尾。顺序是关键：
   * 停转写 → 停归档录制器 → 等全部在途 append 落盘（Promise.allSettled）→ 关轨道与 AudioContext
   * → 等转写循环退出 → 最后 recordings.stop 让主进程合并/重命名产物文件。
   * 任何提前返回都可能丢最后一块音频或留下未完成的录音。
   */
  async stop(durationSeconds: number, flushTranscript?: () => Promise<void>) {
    this.pausedAt ??= performance.now();
    const endMs = this.positionMs();
    this.stopTranscription = true;
    this.wakeCaptureLoops();
    // 立即停掉正在采集的 8 秒转写块：否则收尾还要白等它自然结束。
    this.stopStandaloneRecorders();
    cancelAnimationFrame(this.analyserFrame);
    const stops = this.bindings.map((binding) => new Promise<void>((resolve) => {
      if (binding.archive.state === "inactive") return resolve();
      binding.archive.addEventListener("stop", () => resolve(), { once: true });
      binding.archive.stop();
    }));
    await Promise.all(stops);
    // 音频块必须先全部落盘（AGENTS.md 的硬性要求），这一等待不设上限。
    await Promise.allSettled(this.bindings.flatMap((binding) => Array.from(binding.pendingWrites)));
    for (const binding of this.bindings) {
      this.stopBindingTracks(binding);
    }
    this.analysers.clear();
    this.setSystemAudioActive(false);
    await this.audioContext?.close().catch(() => {});
    await Promise.allSettled(this.transcriptionLoops);
    // 转写请求不参与“录音是否保存成功”的判定：远程网关最长可挂 330 秒，
    // 停止操作只等一个短宽限期，过期就先收尾并丢弃迟到结果。
    await this.settlePendingTranscriptions(STOP_TRANSCRIPTION_GRACE_MS);
    // Release any recognized chunks held behind an unresolved sequence. Only
    // the unresolved intervals are handed off for archive recovery.
    for (const [track, state] of this.transcriptionStates) {
      for (let sequence = state.nextCommit; sequence < state.issued; sequence += 1) {
        if (!state.completed.has(sequence)) {
          state.completed.set(sequence, { provisionalId: "", segments: [] });
        }
      }
      this.commitCompletedTranscriptions(track);
    }
    this.releaseLiveGate({ flush: true });
    this.discardLateTranscriptions = true;
    if (this.liveGateTimer !== null) window.clearTimeout(this.liveGateTimer);
    this.callbacks.onTranscriptionQueue(0);
    if (this.backlogTimer !== null) window.clearTimeout(this.backlogTimer);
    for (const binding of this.bindings) this.noteCaptureGap(binding, endMs);
    const ranges = [...this.captureGaps, ...this.uncoveredChunks.values()]
      .sort((left, right) => left.startMs - right.startMs);
    await flushTranscript?.().catch((error: unknown) => {
      this.callbacks.onWarning(error instanceof Error ? error.message : "实时转写保存失败。");
    });
    return api.recordings.stop({
      meetingId: this.meeting.id,
      sessionId: this.sessionId,
      durationSeconds,
      endMs,
      refineTracks: this.refinableTracks(),
      ...(ranges.length ? {
        transcriptionBackfill: { sttProfileId: this.sttProfile?.id, language: this.effectiveLanguage(), ranges }
      } : {})
    });
  }

  /** 每条只绑定过一次、归档时间轴连续的音轨，会后精修可以整条重转替换。 */
  private refinableTracks() {
    return (["microphone", "system"] as const).flatMap((track) => {
      const bindings = this.bindings.filter((binding) => binding.track === track);
      const [binding] = bindings;
      return bindings.length === 1 && !binding.timelineDrift ? [{ track, offsetMs: binding.offsetMs }] : [];
    });
  }

  private stopStandaloneRecorders(track?: CaptureTrack) {
    if (track) {
      for (const finish of this.standaloneRecorders.get(track) ?? []) finish();
      return;
    }
    for (const set of this.standaloneRecorders.values()) {
      for (const finish of set) finish();
    }
  }

  private wakeCaptureLoops() {
    for (const wake of this.resumeListeners) wake();
    this.resumeListeners.clear();
  }

  /** 等待在途转写收尾，但最多等 timeoutMs；返回是否全部结束。 */
  private async settlePendingTranscriptions(timeoutMs: number) {
    const pending = Array.from(this.pendingTranscriptions);
    if (!pending.length) return true;
    let timer: number | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = window.setTimeout(() => resolve(false), timeoutMs);
    });
    const settled = Promise.allSettled(pending).then(() => true as const);
    const completed = await Promise.race([settled, timeout]);
    if (timer !== undefined) window.clearTimeout(timer);
    return completed;
  }
}
