/**
 * 录音预览的外部存储。每秒更新一次，只有显示预览的几行订阅它，
 * 不经过会议 store：预览文字不能被保存、搜索或发给模型。
 */
import { useSyncExternalStore } from "react";
import type { LivePreviewEntry } from "../lib/live-preview";

export interface LivePreviewState {
  /** 正在预览的会议；没有预览时为空。 */
  meetingId: string;
  entries: LivePreviewEntry[];
}

const IDLE: LivePreviewState = { meetingId: "", entries: [] };
let state = IDLE;
const listeners = new Set<() => void>();

function set(next: LivePreviewState) {
  state = next;
  for (const listener of listeners) listener();
}

export const livePreviewStore = {
  /** 更新这场会议的预览；传 null 表示不再预览。 */
  publish(meetingId: string, entries: LivePreviewEntry[] | null) {
    if (entries) set({ meetingId, entries });
    else if (state.meetingId === meetingId) set(IDLE);
  }
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const NO_ENTRIES: LivePreviewEntry[] = [];

/** 这场会议当前的预览；没有预览时返回同一个空数组。 */
export function useLivePreviewEntries(meetingId: string) {
  const read = () => (state.meetingId === meetingId ? state.entries : NO_ENTRIES);
  return useSyncExternalStore(subscribe, read, read);
}

/** 这场会议有没有预览文字可显示；只在有无之间变化时通知。 */
export function useHasLivePreviewText(meetingId: string) {
  const read = () => state.meetingId === meetingId && state.entries.length > 0;
  return useSyncExternalStore(subscribe, read, read);
}

/** 这场会议是否正在边说边出字。 */
export function useLivePreviewActive(meetingId: string) {
  const read = () => state.meetingId === meetingId && meetingId !== "";
  return useSyncExternalStore(subscribe, read, read);
}
