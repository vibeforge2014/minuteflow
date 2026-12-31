/**
 * 拖放导入：根节点接管投放（侧栏也可导入），弹层在前台时一律拒绝；
 * 高亮遮罩只出现在中央工作区。dragDepth 抵消指针穿过子元素时成对的 enter/leave。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";

export function useFileDrop(options: { blocked: () => boolean; onDrop: (files: File[]) => void }) {
  const [dragActive, setDragActive] = useState(false);
  /** 拖着的全是图片：放进当前会议，而不是导入录音。 */
  const [dragImages, setDragImages] = useState(false);
  const dragDepth = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const reset = useCallback(() => { dragDepth.current = 0; setDragActive(false); }, []);

  // 拖出窗口或拖拽被取消时 enter/leave 可能不成对，兜底清掉高亮遮罩。
  useEffect(() => {
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, [reset]);

  const zoneProps = {
    onDragEnter: (event: React.DragEvent) => {
      if (!Array.from(event.dataTransfer.types).includes("Files")) return;
      event.preventDefault();
      if (optionsRef.current.blocked()) return;
      dragDepth.current += 1;
      const items = Array.from(event.dataTransfer.items).filter((item) => item.kind === "file");
      setDragImages(items.length > 0 && items.every((item) => item.type.startsWith("image/")));
      setDragActive(true);
    },
    onDragOver: (event: React.DragEvent) => { event.preventDefault(); },
    onDragLeave: (event: React.DragEvent) => {
      event.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragActive(false);
    }
  };

  const rootProps = {
    // 同时阻止浏览器把文件当导航打开。
    onDragOver: (event: React.DragEvent) => event.preventDefault(),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      reset();
      if (optionsRef.current.blocked()) return;
      const dropped = Array.from(event.dataTransfer.files);
      if (dropped.length) optionsRef.current.onDrop(dropped);
    }
  };

  return { dragActive, dragImages, zoneProps, rootProps };
}
