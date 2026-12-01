/**
 * 会议录音回放状态：播放器开合、播放位置、跳转请求，以及纪要 → 原文的定位跳转。
 * 转写段落与 AI 回答里的 [mm:ss] 回链共用同一个 seekTo 入口。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Notify } from "./useToast";

export type MinutesJump = { meetingId: string; ms: number; segmentId?: string; nonce: number };

export function usePlayback(meetingId: string | undefined, notify: Notify) {
  const [playbackMs, setPlaybackMs] = useState(0);
  const [playbackPlaying, setPlaybackPlaying] = useState(false);
  const [seekToMs, setSeekToMs] = useState<number | null>(null);
  const [minutesJump, setMinutesJump] = useState<MinutesJump | null>(null);
  const [playerAvailable, setPlayerAvailable] = useState(false);
  const [playerOpen, setPlayerOpen] = useState(false);
  // 有音频的会议首次进入时自动展开一次回放条；用户主动收起后不再弹出打扰。
  const autoOpenedPlayerRef = useRef<string | null>(null);

  useEffect(() => {
    setPlayerOpen(false);
    setPlayerAvailable(false);
    setPlaybackPlaying(false);
    setPlaybackMs(0);
    setSeekToMs(null);
  }, [meetingId]);

  /** 没有可用音频（未录制/文件缺失）时不打开播放器，避免出现必然报错的空播放器。 */
  const seekTo = useCallback((ms: number) => {
    if (!playerAvailable) {
      notify("这场会议没有可回放的音频文件；时间戳仍可作为内容定位使用。");
      return;
    }
    setPlayerOpen(true);
    setSeekToMs(null);
    requestAnimationFrame(() => setSeekToMs(ms));
  }, [notify, playerAvailable]);

  const jumpToMinutesSource = useCallback((targetMeetingId: string, ms: number, segmentId?: string) => {
    setMinutesJump((previous) => ({ meetingId: targetMeetingId, ms, segmentId, nonce: (previous?.nonce ?? 0) + 1 }));
    if (playerAvailable) seekTo(ms);
  }, [playerAvailable, seekTo]);

  const handlePlayerAvailability = useCallback((available: boolean) => {
    setPlayerAvailable(available);
    if (available && meetingId && autoOpenedPlayerRef.current !== meetingId) {
      autoOpenedPlayerRef.current = meetingId;
      setPlayerOpen(true);
    }
  }, [meetingId]);

  /** 收起播放器时同步清除回放高亮位置，转写视图不再指向已停止的播放点。 */
  const closePlayer = useCallback(() => {
    setPlayerOpen(false);
    setPlaybackMs(0);
  }, []);

  return {
    playbackMs, setPlaybackMs,
    playbackPlaying, setPlaybackPlaying,
    seekToMs,
    minutesJump,
    playerAvailable,
    playerOpen, setPlayerOpen,
    seekTo,
    jumpToMinutesSource,
    handlePlayerAvailability,
    closePlayer
  };
}
