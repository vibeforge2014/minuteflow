/** 各场会议收录的画面。画面不在会议对象里：整场保存会互相覆盖，单独存取、单独更新。 */
import { useEffect } from "react";
import { create } from "zustand";
import type { AddPageInput, AddPageResult, MeetingPage } from "../types";
import { api } from "../lib/api";
import { rememberMorphOrigin } from "../lib/motion";
import { comparePages } from "../../shared/meeting-pages.mjs";

interface PagesState {
  byMeeting: Record<string, MeetingPage[]>;
  /** 刚出现的一页：驱动一次性的飞入动画，用过即清。 */
  arrived: { pageId: string; from: DOMRect | null } | null;
  /** 正在放大查看的一页。statement 是引用它的那句话，用来在图上圈出对应位置。 */
  viewer: { meetingId: string; pageId: string; statement?: string } | null;
  /** 正在确认要让模型看哪几页；省略 pageIds 时预选文字说不清的那些。 */
  readingRequest: { meetingId: string; pageIds?: string[] } | null;
  openReading(meetingId: string, pageIds?: string[]): void;
  closeReading(): void;
  openViewer(page: { meetingId: string; id: string }, options?: { statement?: string; from?: Element | null }): void;
  showInViewer(pageId: string): void;
  closeViewer(): void;
  load(meetingId: string): Promise<void>;
  add(input: AddPageInput, from?: Element | null): Promise<AddPageResult>;
  upsert(page: MeetingPage): void;
  remove(page: MeetingPage): Promise<void>;
  clearArrived(pageId: string): void;
}

const EMPTY: MeetingPage[] = [];

export const usePagesStore = create<PagesState>((set, get) => ({
  byMeeting: {},
  arrived: null,
  viewer: null,
  readingRequest: null,
  openReading(meetingId, pageIds) {
    set({ readingRequest: { meetingId, pageIds }, viewer: null });
  },
  closeReading() {
    set({ readingRequest: null });
  },
  openViewer(page, { statement, from } = {}) {
    rememberMorphOrigin("page-viewer", from ?? null);
    set({ viewer: { meetingId: page.meetingId, pageId: page.id, statement } });
  },
  showInViewer(pageId) {
    set((state) => (state.viewer ? { viewer: { meetingId: state.viewer.meetingId, pageId } } : state));
  },
  closeViewer() {
    set({ viewer: null });
  },
  async load(meetingId) {
    const pages = await api.pages.list(meetingId);
    set((state) => ({ byMeeting: { ...state.byMeeting, [meetingId]: [...pages].sort(comparePages) } }));
  },
  async add(input, from) {
    const result = await api.pages.add(input);
    if (result.page) {
      if (result.outcome === "new") set({ arrived: { pageId: result.page.id, from: from?.isConnected ? from.getBoundingClientRect() : null } });
      get().upsert(result.page);
    }
    return result;
  },
  upsert(page) {
    set((state) => ({
      byMeeting: {
        ...state.byMeeting,
        [page.meetingId]: [...(state.byMeeting[page.meetingId] ?? []).filter((item) => item.id !== page.id), page].sort(comparePages)
      }
    }));
  },
  async remove(page) {
    await api.pages.delete(page.id);
    set((state) => ({ byMeeting: { ...state.byMeeting, [page.meetingId]: (state.byMeeting[page.meetingId] ?? []).filter((item) => item.id !== page.id) } }));
  },
  clearArrived(pageId) {
    set((state) => (state.arrived?.pageId === pageId ? { arrived: null } : state));
  }
}));

/** 当前会议的画面，切换会议时读取一次。 */
export function useMeetingPages(meetingId: string | undefined): MeetingPage[] {
  const load = usePagesStore((state) => state.load);
  useEffect(() => {
    if (meetingId) void load(meetingId).catch((error) => console.error("读取画面失败：", error));
  }, [load, meetingId]);
  return usePagesStore((state) => (meetingId ? state.byMeeting[meetingId] : undefined) ?? EMPTY);
}
