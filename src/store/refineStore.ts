import { create } from "zustand";
import type { RefineStatePayload } from "../types";

export interface RefineProgress {
  status: "queued" | "running";
  progress: number;
}

interface RefineState {
  /** 正在会后精修（排队或进行中）的会议 → 进度。结束后移除。 */
  byMeeting: Record<string, RefineProgress>;
  /** 刚刚完成替换的会议，驱动一次性的「新文字浮现」过渡。 */
  justRefined: Record<string, number>;
  apply(payload: Pick<RefineStatePayload, "meetingId" | "status" | "progress">): void;
}

export const useRefineStore = create<RefineState>((set) => ({
  byMeeting: {},
  justRefined: {},
  apply({ meetingId, status, progress }) {
    set((state) => {
      const byMeeting = { ...state.byMeeting };
      const justRefined = { ...state.justRefined };
      if (status === "queued" || status === "running") {
        byMeeting[meetingId] = { status, progress: Math.max(0, Math.min(1, progress)) };
      } else {
        delete byMeeting[meetingId];
        if (status === "done") justRefined[meetingId] = Date.now();
      }
      return { byMeeting, justRefined };
    });
  }
}));

export function useMeetingRefine(meetingId: string | undefined) {
  return useRefineStore((state) => (meetingId ? state.byMeeting[meetingId] : undefined));
}
