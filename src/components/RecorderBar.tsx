/**
 * 底部悬浮录音条：录音状态灯、计时、麦克风/系统双轨电平表、转录队列徽标，
 * 以及开始/暂停/继续/停止/标记/取消操作。支持折叠为迷你模式（联动主进程迷你窗）。
 * phase 状态机由 useMeetingRecorder 驱动：idle → starting → recording ⇄ paused → stopping。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowsOutSimple,
  BookmarkSimple,
  CheckCircle,
  Gear,
  Microphone,
  Pause,
  PencilSimple,
  Play,
  SpeakerHigh,
  SpeakerSlash,
  Stop,
  WarningCircle,
  Waveform
} from "@phosphor-icons/react";
import type { Meeting, ModelProfile } from "../types";
import type { AudioLevels, LevelSource } from "../hooks/useMeetingRecorder";
import { api } from "../lib/api";
import { formatDuration } from "../lib/format";
import { morphFromOrigin, takeMorphOrigin } from "../lib/motion";

interface RecorderBarProps {
  meeting: Meeting;
  /** 录音状态机：空闲/启动中/录制中/已暂停/收尾中。 */
  phase: "idle" | "starting" | "recording" | "paused" | "stopping";
  /** 已录制秒数（录制中实时更新）。 */
  elapsed: number;
  /** 双轨实时电平（0-1）：订阅式外部存储，60fps 更新不触发 React 重渲染。 */
  levels: LevelSource;
  /** 在途转写任务数。 */
  queue: number;
  /** 本次会议是否配置了可用的实时转写档案。 */
  transcriptionReady: boolean;
  /** 已保存的转写档案（智谱式多可用：全部可勾选）。 */
  sttProfiles: ModelProfile[];
  /** 本场实际使用的转写档案（勾选 > 默认档 > 第一条可用）：id 用于菜单勾选态，名用于徽标。 */
  activeSttProfileId?: string;
  activeSttProfileName?: string;
  /** 任务开启时勾选转写模型；录音中切换从下一个 8 秒块生效。 */
  onSelectSttProfile(profileId: string): void;
  /** 打开设置 → 转录（未配置/异常时的去设置入口）。 */
  onManageTranscription(): void;
  /** 当前会话是否正在采集系统/应用声音（支持录音中动态开关）。 */
  systemAudioActive?: boolean;
  systemAudioBusy?: boolean;
  onToggleSystemAudio?(): void;
  /** 「收录画面」：按钮与窗口选择。 */
  screenControl?: ReactNode;
  /** 「3 项没定」：散会前还没落定的事。 */
  openItems?: ReactNode;
  /** 正在分清谁在说话的音轨，以及代替它电平表的颜色带。 */
  speakerTrack?: "microphone" | "system";
  speakerRibbons?: ReactNode;
  /** 实时转写连续失败：徽标转为「转写异常 · 去修复」，点击直达本地 Whisper 配置。 */
  transcriptionFailed?: boolean;
  onFixTranscription?(): void;
  onStart(): Promise<void>;
  onPause(): Promise<void>;
  onStop(): Promise<void>;
  onOpenNotes(): void;
  /** 在当前播放位置打一个笔记标记。 */
  onMark(): void;
}

export function RecorderBar({
  meeting,
  phase,
  elapsed,
  levels,
  queue,
  transcriptionReady,
  sttProfiles,
  activeSttProfileId,
  activeSttProfileName,
  onSelectSttProfile,
  onManageTranscription,
  systemAudioActive = false,
  systemAudioBusy = false,
  onToggleSystemAudio,
  screenControl,
  openItems,
  speakerTrack,
  speakerRibbons,
  transcriptionFailed = false,
  onFixTranscription,
  onStart,
  onPause,
  onStop,
  onOpenNotes,
  onMark
}: RecorderBarProps) {
  const [mini, setMini] = useState(false);
  // 麦克风静音检测：真实电平持续 6 秒为 0 时提示“未检测到声音”，
  // 让“麦克风被静音/选错设备”在录音中就能被发现，而不是录完才发现空音频。
  const [silentMic, setSilentMic] = useState(false);
  const lastSoundAt = useRef(Date.now());
  // live=会话进行中（含启动/收尾过渡态）；active=已实际在录（显示暂停/停止）。
  const live = ["recording", "paused", "starting", "stopping"].includes(phase);
  const active = phase === "recording" || phase === "paused";
  // 录制中显示实时计时，空闲时回退为该会议已保存的时长。
  const visualElapsed = live ? elapsed : meeting.durationSeconds;
  const status = phase === "starting" ? "正在启动录音"
    : phase === "paused" ? "已暂停"
    : phase === "stopping" ? "正在保存"
    : phase === "recording" ? "录制中"
    : "准备录音";

  // 记录最后一次“听到声音”的时刻（真实电平 > 阈值才算）。电平以 60fps 到达，
  // 这里只更新 ref，不 setState，避免整个 App 跟着每帧重渲染。
  useEffect(() => levels.subscribe((next: AudioLevels) => {
    if (next.microphone > 0.01) lastSoundAt.current = Date.now();
  }), [levels]);

  // 录制中每秒检查一次静音时长；非录制态（含暂停）不提示。
  useEffect(() => {
    if (phase !== "recording") {
      setSilentMic(false);
      return;
    }
    lastSoundAt.current = Date.now();
    const timer = window.setInterval(() => {
      setSilentMic(Date.now() - lastSoundAt.current > 6_000);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [phase]);

  // 从「开始录音」按钮的形状展开（同一对象的形变）；没有起点时（继续录音、恢复）直接出现。
  const barRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const origin = takeMorphOrigin("recorder");
    if (origin && barRef.current) morphFromOrigin(barRef.current, origin);
  }, []);

  return (
    <div className="recorder-area">
      {!mini && silentMic && (
        <span className="recorder-warning" role="alert">
          <WarningCircle size={14} weight="fill" />未检测到麦克风声音，请检查输入设备
        </span>
      )}
      <div ref={barRef} className={`recorder-bar ${mini ? "is-mini" : ""}`}>
        {!mini && active && speakerRibbons}
        <div className="record-state">
          <span className={`record-dot ${phase === "recording" ? "is-live" : ""}`} aria-hidden="true" />
          <strong>{formatDuration(visualElapsed)}</strong>
          <span className={phase === "paused" || phase === "starting" ? undefined : "sr-only"} role="status">{status}</span>
        </div>

        {!mini && (
          <>
            {phase === "recording" && (speakerTrack !== "microphone" || systemAudioActive) && <div className="recorder-levels">
              {speakerTrack !== "microphone" && <Level label="麦克风" icon={<Microphone size={14} />} levels={levels} track="microphone" />}
              {systemAudioActive && speakerTrack !== "system" && <Level label="系统声音" icon={<SpeakerHigh size={14} />} levels={levels} track="system" />}
            </div>}
            {active && onToggleSystemAudio && (
              <button
                type="button"
                className={`system-audio-toggle ${systemAudioActive ? "is-active" : ""}`}
                aria-pressed={systemAudioActive}
                aria-label={systemAudioActive ? "已开启收录应用声音，点击关闭" : "未收录应用声音，点击开启"}
                title={systemAudioActive
                  ? "正在收录系统/应用声音（点击关闭，改为仅录麦克风）"
                  : "开启收录系统/应用声音（腾讯会议、飞书、Zoom 等）"}
                disabled={systemAudioBusy}
                onClick={onToggleSystemAudio}
              >
                {systemAudioActive ? <SpeakerHigh size={16} weight="fill" /> : <SpeakerSlash size={16} />}
                <span>应用声音</span>
              </button>
            )}
            {active && screenControl}
            {transcriptionFailed && transcriptionReady ? (
              <button
                type="button"
                className="transcription-status is-error"
                aria-live="polite"
                aria-label="转写异常，去修复"
                title="转写异常，去修复"
                onClick={onFixTranscription}
              >
                <WarningCircle size={14} weight="fill" />
              </button>
            ) : sttProfiles.length > 0 ? (
              <SttModelPicker
                profiles={sttProfiles}
                activeId={activeSttProfileId}
                activeName={activeSttProfileName}
                queue={queue}
                recording={phase === "recording"}
                onSelect={onSelectSttProfile}
                onManage={onManageTranscription}
              />
            ) : (
              <button
                type="button"
                className="transcription-status is-limited"
                aria-live="polite"
                aria-label="配置转写模型"
                title="未配置转写模型，去设置"
                onClick={onManageTranscription}
              >
                <WarningCircle size={14} weight="fill" />
              </button>
            )}
          </>
        )}

        <div className="recorder-actions">
          {!live ? (
            <button className="record-action record-action--start" onClick={onStart}>
              <Play size={18} weight="fill" />开始录音
            </button>
          ) : phase === "starting" ? (
            <button className="record-action record-action--stop" onClick={onStop}>
              <Stop size={18} weight="fill" />取消
            </button>
          ) : phase === "stopping" ? (
            <button className="record-action" disabled>
              正在保存…
            </button>
          ) : active ? (
            <>
              {!mini && <button className="record-action record-action--icon" aria-label="打开笔记" title="打开笔记" onClick={onOpenNotes}><PencilSimple size={18} /></button>}
              <button className="record-action record-action--icon" aria-label="添加重点标记" title="添加重点标记" onClick={onMark}><BookmarkSimple size={19} /></button>
              <button className="record-action record-action--icon" aria-label={phase === "paused" ? "继续录音" : "暂停录音"} title={phase === "paused" ? "继续录音" : "暂停录音"} onClick={onPause}>
                {phase === "paused" ? <Play size={18} weight="fill" /> : <Pause size={18} weight="fill" />}
              </button>
              {!mini && openItems}
              {/* 停止是单步操作：音频/转录始终已自动保存，误触可在停止后的
                  「继续录音」提示里一键无损恢复，无需二次确认打断收尾时刻。 */}
              <button className="record-action record-action--stop" onClick={() => void onStop()}>
                结束
              </button>
            </>
          ) : null}
          <button
            className="icon-button recorder-mini"
            aria-label="切换迷你录音窗口"
            aria-pressed={mini}
            title="切换迷你录音窗口"
            onClick={async () => {
              // 本地立即切换视图 + 通知主进程开/关系统级迷你窗（置顶小窗）。
              const next = !mini;
              setMini(next);
              await api.window.toggleMini(next);
            }}
          >
            <ArrowsOutSimple size={17} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** 转写模型勾选器：智谱式多可用语义——开启任务（录音）时直接勾选具体模型，
 *  勾选即本场生效（录音中切换从下一个 8 秒块开始），默认档用于一键快速录音。 */
function SttModelPicker({
  profiles,
  activeId,
  activeName,
  queue,
  recording,
  onSelect,
  onManage
}: {
  profiles: ModelProfile[];
  activeId?: string;
  activeName?: string;
  queue: number;
  recording: boolean;
  onSelect(profileId: string): void;
  onManage(): void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="stt-picker" ref={rootRef}>
      <button
        type="button"
        className={`transcription-status ${open ? "is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={activeName ? `转写模型：${activeName}` : "选择转写模型"}
        title={activeName ? `转写模型：${activeName}` : "选择转写模型"}
        onClick={() => setOpen((value) => !value)}
      >
        <Waveform size={17} />
        {queue > 0 && <em className="stt-picker__queue" aria-hidden="true">{queue > 9 ? "9+" : queue}</em>}
      </button>
      {open && (
        <div className="stt-picker__menu" role="menu" aria-label="选择转写模型">
          {recording && (
            <small className="stt-picker__hint">切换从下一个 8 秒音频块生效，无需停止录音</small>
          )}
          {profiles.map((profile) => (
            <button
              key={profile.id}
              role="menuitemradio"
              aria-checked={profile.id === activeId}
              className="stt-picker__option"
              onClick={() => {
                onSelect(profile.id!);
                setOpen(false);
              }}
            >
              <span className="stt-picker__name">
                {profile.name}
                {profile.isDefault && <em>默认</em>}
              </span>
              <small>{[profile.model, TRANSPORT_HINTS[profile.transport]].filter(Boolean).join(" · ")}</small>
              {profile.id === activeId && <CheckCircle size={15} weight="fill" />}
            </button>
          ))}
          <button role="menuitem" className="stt-picker__option stt-picker__option--manage" onClick={() => { setOpen(false); onManage(); }}>
            <Gear size={15} />管理转写服务…
          </button>
        </div>
      )}
    </div>
  );
}

const TRANSPORT_HINTS: Partial<Record<ModelProfile["transport"], string>> = {
  "apple-speech": "macOS 内置",
  "openai-audio": "在线服务",
  "whisper-cpp": "whisper.cpp",
  "whisper-python": "Python Whisper",
  "faster-whisper": "CTranslate2",
  "mlx-whisper": "MLX"
};

/**
 * 单轨电平表：把 0-1 的 RMS 值点亮为 6 格中的若干格。
 * 订阅电平后直接改 class 与 aria 属性，60fps 更新完全绕过 React 渲染。
 */
function Level({ label, icon, levels, track }: {
  label: string;
  icon: React.ReactNode;
  levels: LevelSource;
  track: keyof AudioLevels;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const barsRef = useRef<(HTMLElement | null)[]>([]);
  const initialActive = Math.round((levels.current[track] ?? 0) * 6);
  useEffect(() => levels.subscribe((next) => {
    const active = Math.round((next[track] ?? 0) * 6);
    rootRef.current?.setAttribute("aria-valuenow", String(active));
    barsRef.current.forEach((bar, index) => bar?.classList.toggle("is-active", index < active));
  }), [levels, track]);
  return (
    <div ref={rootRef} className="audio-level" title={label} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={6} aria-valuenow={initialActive}>
      {icon}
      <div className="level-bars" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => (
          <i key={index} ref={(element) => { barsRef.current[index] = element; }} className={index < initialActive ? "is-active" : ""} />
        ))}
      </div>
    </div>
  );
}
