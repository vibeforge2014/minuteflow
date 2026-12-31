/** 把照片或截图放进会议：拖入、粘贴、菜单选取走同一条路，图片只存在本机。 */
import { useCallback, useEffect, useRef } from "react";
import type { Notify } from "../app/hooks/useToast";
import { encodePhoto, isImageFile } from "../services/screen-capture";
import { usePagesStore } from "../store/pagesStore";

export function useMeetingPhotos({ meetingId, position, blocked, notify }: {
  meetingId: string | undefined;
  /** 照片落在时间轴的哪里：录音中是现在，回放中是播放位置，其余放在末尾。 */
  position(): number;
  blocked(): boolean;
  notify: Notify;
}) {
  const live = useRef({ meetingId, position, blocked, notify });
  live.current = { meetingId, position, blocked, notify };

  const addPhotos = useCallback(async (files: File[]) => {
    const { meetingId: target, position: at, notify: say } = live.current;
    const images = files.filter(isImageFile);
    if (!target || !images.length) return;
    const start = at();
    let last = null;
    let added = 0;
    try {
      for (const file of images) {
        const { page } = await usePagesStore.getState().add({ meetingId: target, source: "photo", image: await encodePhoto(file), startMs: start + added, seenMs: start + added });
        if (page) last = page;
        added += 1;
      }
    } catch (error) {
      say(error instanceof Error ? error.message : "图片没有添加成功。");
      return;
    }
    const page = last;
    if (page) say(added > 1 ? `已添加 ${added} 张图片。` : "已添加图片。", { label: "查看", run: () => usePagesStore.getState().openViewer(page) });
  }, []);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const element = event.target as HTMLElement | null;
      // 输入框里的粘贴归输入框；弹层在前台时也不动会议。
      if (element?.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(element?.tagName ?? "") || live.current.blocked()) return;
      const files = [...(event.clipboardData?.files ?? [])].filter(isImageFile);
      if (!files.length) return;
      event.preventDefault();
      void addPhotos(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [addPhotos]);

  return addPhotos;
}
