/**
 * 会议列表的「选中底板」：整个列表只有一块底板，选中项变化时它沿列表弹簧滑到新行并改变高度，
 * 而不是旧行熄灭、新行凭空亮起——选中状态被读作同一个对象换了位置（对象连续性）。
 *
 * 底板绝对定位在滚动容器内（随内容滚动），由 JS 量出选中行相对容器的矩形；
 * 选中行自身的背景在 CSS 中让位给底板。行高的异步变化（概览文字出现、字体加载、侧栏宽度变化）
 * 由 ResizeObserver 跟随。首次出现或从隐藏恢复时直接落位再淡入，不从左上角滑过来。
 */
import { useLayoutEffect, useRef } from "react";

export function useSelectionPlate(selectedId: string | null, layoutKey: unknown) {
  const containerRef = useRef<HTMLDivElement>(null);
  const plateRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const plate = plateRef.current;
    if (!container || !plate) return;
    let row: HTMLElement | null = null;
    let frame = 0;

    const place = () => {
      row = selectedId
        ? container.querySelector<HTMLElement>(`.meeting-row[data-meeting-id="${CSS.escape(selectedId)}"]`)
        : null;
      if (!row || !row.offsetParent) {
        plate.dataset.state = "hidden";
        container.classList.remove("has-plate");
        return;
      }
      const box = container.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const x = rect.left - box.left + container.scrollLeft;
      const y = rect.top - box.top + container.scrollTop;
      const wasShown = plate.dataset.state === "shown";
      if (!wasShown) plate.dataset.state = "placing";
      plate.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      plate.style.width = `${rect.width}px`;
      plate.style.height = `${rect.height}px`;
      container.classList.add("has-plate");
      if (!wasShown) {
        // 先无过渡落位，下一帧再打开过渡并淡入。
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => { plate.dataset.state = "shown"; });
      }
    };

    place();
    const observer = new ResizeObserver(() => place());
    observer.observe(container);
    if (row) observer.observe(row);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [selectedId, layoutKey]);

  return { containerRef, plateRef };
}
