/**
 * 会议库的上下文菜单（右键、⋯ 按钮、Shift+F10 / 菜单键共用）。
 *
 * - 空间连续：菜单从触发点（指针位置或按钮）弹簧展开，transform-origin 就是那个点；收起时缩回去。
 * - 子菜单采用 iOS 式「钻入」：同一个菜单横向滑到下一层，高度弹簧形变到新内容，
 *   而不是在旁边再弹出一个浮层；「返回」再滑回来。
 * - 键盘：↑↓ / Home / End 移动，Enter / 空格 / → 执行或进入子菜单，← / Esc 返回上一层或关闭，Tab 关闭；
 *   关闭后焦点回到触发它的元素。
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CaretLeft, CaretRight, Check } from "@phosphor-icons/react";
import { prefersReducedMotion, springToken } from "../lib/motion";

export type MenuEntry =
  | { kind: "item"; id: string; label: string; icon?: ReactNode; tone?: "danger"; checked?: boolean; onSelect: () => void }
  | { kind: "submenu"; id: string; label: string; icon?: ReactNode; items: MenuEntry[] }
  | { kind: "separator"; id: string };

export interface MenuAnchor {
  x: number;
  y: number;
}

interface LibraryMenuProps {
  label: string;
  anchor: MenuAnchor;
  items: MenuEntry[];
  returnFocus: HTMLElement | null;
  onClose: () => void;
}

const MENU_WIDTH = 212;
const VIEWPORT_GAP = 8;

/** 由触发事件推出菜单锚点：键盘触发（无坐标）时落在元素左下角。 */
export function menuAnchorFrom(event: { clientX: number; clientY: number }, element: Element): MenuAnchor {
  if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY };
  const rect = element.getBoundingClientRect();
  return { x: rect.left + 12, y: rect.bottom - 4 };
}

export function LibraryMenu({ label, anchor, items, returnFocus, onClose }: LibraryMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const panelRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [path, setPath] = useState<string[]>([]);
  const [position, setPosition] = useState<{ left: number; top: number; origin: string } | null>(null);
  const closing = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const submenu = path.length
    ? items.find((entry): entry is Extract<MenuEntry, { kind: "submenu" }> => entry.kind === "submenu" && entry.id === path[0])
    : undefined;
  const panels: Array<{ id: string; label: string; entries: MenuEntry[] }> = [{ id: "root", label, entries: items }];
  if (submenu) panels.push({ id: submenu.id, label: submenu.label, entries: submenu.items });
  const depth = panels.length - 1;

  function dismiss(restoreFocus = true) {
    if (closing.current) return;
    closing.current = true;
    const finish = () => {
      if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
      closeRef.current();
    };
    const menu = menuRef.current;
    if (!menu || prefersReducedMotion()) {
      finish();
      return;
    }
    const exit = menu.animate(
      [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.94)" }],
      { duration: 130, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" }
    );
    exit.onfinish = finish;
  }

  function choose(entry: Extract<MenuEntry, { kind: "item" }>) {
    if (closing.current) return;
    closing.current = true;
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    closeRef.current();
    entry.onSelect();
  }

  // 首次挂载：量出尺寸后夹进视口（下方放不下就翻到上方），origin 指向触发点。
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const height = menu.offsetHeight;
    const left = Math.min(Math.max(VIEWPORT_GAP, anchor.x), window.innerWidth - MENU_WIDTH - VIEWPORT_GAP);
    const below = anchor.y + height + VIEWPORT_GAP <= window.innerHeight;
    const top = below ? anchor.y : Math.max(VIEWPORT_GAP, anchor.y - height);
    setPosition({ left, top, origin: `${anchor.x - left}px ${below ? 0 : height}px` });
  }, [anchor.x, anchor.y]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !position) return;
    if (!prefersReducedMotion()) {
      const spring = springToken("snappy");
      menu.animate(
        [{ opacity: 0, transform: "scale(.86)" }, { opacity: 1, transform: "none" }],
        { duration: spring.duration, easing: spring.easing }
      );
    }
  }, [position]);

  // 层级切换：高度形变到当前面板，焦点落到当前面板的第一项（返回时落回进入的那一项）。
  const previousDepth = useRef(0);
  const lastSubmenu = useRef<string | null>(null);
  if (path[0]) lastSubmenu.current = path[0];
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const panel = panelRefs.current[depth];
    if (!menu || !panel || !position) return;
    const height = panel.offsetHeight;
    const from = menu.offsetHeight;
    menu.style.height = `${height}px`;
    if (previousDepth.current !== depth && !prefersReducedMotion()) {
      const spring = springToken("snappy");
      menu.animate([{ height: `${from}px` }, { height: `${height}px` }], { duration: spring.duration, easing: spring.easing });
    }
    const returning = previousDepth.current > depth;
    previousDepth.current = depth;
    const target = returning
      ? panel.querySelector<HTMLElement>(`[data-entry="${CSS.escape(lastSubmenu.current ?? "")}"]`) ?? null
      : null;
    (target ?? firstItem(panel))?.focus({ preventScroll: true });
  }, [depth, position]); // eslint-disable-line react-hooks/exhaustive-deps

  // 点击菜单外、窗口失焦或缩放：关闭（点外面时焦点交给被点的东西，不强行拉回）。
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) dismiss(false);
    };
    const onBlur = () => dismiss(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onBlur);
    };
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const panel = panelRefs.current[depth];
    if (!panel) return;
    const entries = Array.from(panel.querySelectorAll<HTMLElement>("[role^='menuitem']"));
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const move = (next: number) => {
      event.preventDefault();
      entries[(next + entries.length) % entries.length]?.focus();
    };
    switch (event.key) {
      case "ArrowDown": move(index + 1); break;
      case "ArrowUp": move(index <= 0 ? entries.length - 1 : index - 1); break;
      case "Home": move(0); break;
      case "End": move(entries.length - 1); break;
      case "ArrowRight": {
        const id = (document.activeElement as HTMLElement | null)?.dataset.submenu;
        if (id) {
          event.preventDefault();
          setPath([id]);
        }
        break;
      }
      case "ArrowLeft":
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        if (depth > 0) setPath([]);
        else if (event.key === "Escape") dismiss();
        break;
      case "Tab":
        event.preventDefault();
        dismiss();
        break;
      default:
        break;
    }
  }

  function renderEntry(entry: MenuEntry) {
    if (entry.kind === "separator") return <div key={entry.id} role="separator" className="lib-menu__separator" />;
    if (entry.kind === "submenu") {
      return (
        <button
          key={entry.id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-haspopup="menu"
          aria-expanded={path[0] === entry.id}
          data-entry={entry.id}
          data-submenu={entry.id}
          className="lib-menu__item"
          onClick={() => setPath([entry.id])}
        >
          <span className="lib-menu__icon" aria-hidden="true">{entry.icon}</span>
          <span className="lib-menu__label">{entry.label}</span>
          <CaretRight className="lib-menu__trail" size={12} weight="bold" aria-hidden="true" />
        </button>
      );
    }
    const checkable = entry.checked !== undefined;
    return (
      <button
        key={entry.id}
        type="button"
        role={checkable ? "menuitemradio" : "menuitem"}
        aria-checked={checkable ? entry.checked : undefined}
        tabIndex={-1}
        data-entry={entry.id}
        data-tone={entry.tone}
        className="lib-menu__item"
        onClick={() => choose(entry)}
      >
        <span className="lib-menu__icon" aria-hidden="true">{entry.icon}</span>
        <span className="lib-menu__label">{entry.label}</span>
        {entry.checked && <Check className="lib-menu__trail" size={13} weight="bold" aria-hidden="true" />}
      </button>
    );
  }

  return createPortal(
    <div
      ref={menuRef}
      className="lib-menu"
      data-depth={depth}
      style={{
        left: position?.left ?? anchor.x,
        top: position?.top ?? anchor.y,
        width: MENU_WIDTH,
        transformOrigin: position?.origin,
        visibility: position ? undefined : "hidden"
      }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="lib-menu__track" style={{ transform: `translateX(${-100 * depth}%)` }}>
        {panels.map((panel, index) => (
          <div
            key={panel.id}
            ref={(node) => { panelRefs.current[index] = node; }}
            role="menu"
            aria-label={panel.label}
            className="lib-menu__panel"
            inert={index !== depth}
          >
            {index > 0 && (
              <button type="button" role="menuitem" tabIndex={-1} className="lib-menu__item lib-menu__back" onClick={() => setPath([])}>
                <span className="lib-menu__icon" aria-hidden="true"><CaretLeft size={13} weight="bold" /></span>
                <span className="lib-menu__label">{panel.label}</span>
              </button>
            )}
            {panel.entries.map(renderEntry)}
          </div>
        ))}
      </div>
    </div>,
    document.body
  );
}

function firstItem(panel: HTMLElement) {
  return panel.querySelector<HTMLElement>("[role^='menuitem']:not(.lib-menu__back)") ?? panel.querySelector<HTMLElement>("[role^='menuitem']");
}
