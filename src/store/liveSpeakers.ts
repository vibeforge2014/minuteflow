/**
 * 录音时谁在说话的外部存储。只有录音条上的颜色带订阅它，不经过会议 store。
 */
import { useSyncExternalStore } from "react";
import type { SpeakerPerson } from "../../shared/speakers.mjs";
import { api } from "../lib/api";
import type { SpeakerActivity } from "../types";

/** 颜色带画得到的时长之外不留。 */
const KEEP_MS = 70_000;

export interface LiveSpeakers {
  meetingId: string;
  track: "microphone" | "system";
  people: SpeakerPerson[];
  /** 最近一分钟里谁在什么时候说过话。 */
  turns: { id: string; startMs: number; endMs: number }[];
  throughMs: number;
  /** 每个人累计说了多久。 */
  spokenMs: Record<string, number>;
  /** 会议时间轴上的当前位置，暂停时停住。 */
  now(): number;
}

let state: LiveSpeakers | null = null;
const listeners = new Set<() => void>();

function set(next: LiveSpeakers | null) {
  state = next;
  for (const listener of listeners) listener();
}

export const liveSpeakersStore = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  begin(meetingId: string, track: LiveSpeakers["track"], now: () => number) {
    set({ meetingId, track, people: [], turns: [], throughMs: now(), spokenMs: {}, now });
  },
  apply({ meetingId, people = [], turns = [], throughMs = 0 }: SpeakerActivity) {
    if (state?.meetingId !== meetingId) return;
    const spokenMs = { ...state.spokenMs };
    for (const turn of turns) {
      // 一句话会跨过两次判断，第二次带着完整的起止，只加新增的部分。
      const from = Math.max(turn.startMs, state.throughMs);
      if (turn.endMs > from) spokenMs[turn.id] = (spokenMs[turn.id] ?? 0) + turn.endMs - from;
    }
    set({
      ...state,
      people,
      turns: [...state.turns, ...turns].filter((turn) => turn.endMs > throughMs - KEEP_MS),
      throughMs,
      spokenMs
    });
  },
  end(meetingId: string) {
    if (state?.meetingId === meetingId) set(null);
  },
  /** 会上给一个人写了名字：颜色带立即用上，并让主进程给之后的转写也用它。 */
  rename(meetingId: string, speakerId: string, name: string, remember: boolean) {
    if (state?.meetingId !== meetingId) return;
    set({ ...state, people: state.people.map((person) => (person.id === speakerId ? { ...person, name } : person)) });
    void api.transcription.nameSpeaker({ meetingId, speakerId, name, remember }).catch(() => {});
  }
};

/** 正在分清谁在说话的音轨；只在开始和结束时变化。 */
export function useLiveSpeakerTrack(meetingId: string | undefined) {
  const read = () => (state?.meetingId === meetingId ? state?.track : undefined);
  return useSyncExternalStore(liveSpeakersStore.subscribe, read, read);
}

/** 这场会正在分清谁在说话时的状态，否则为 null。 */
export function useLiveSpeakers(meetingId: string) {
  const read = () => (state?.meetingId === meetingId ? state : null);
  return useSyncExternalStore(liveSpeakersStore.subscribe, read, read);
}
