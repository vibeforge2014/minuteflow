/** 官网顶部导航：半透明悬浮条、锚点导航与下载入口。 */
import { useEffect, useRef } from "react";
import { ArrowUpRight, List, X } from "@phosphor-icons/react";
import { BrandMark } from "../components/BrandMark";
import { SiteRoute, siteHref, scrollToSection, desktopDownloadHref } from "./routing";

/** 顶部导航：品牌、主导航（含首页锚点滚动）、外链（下载/GitHub）、移动端汉堡菜单。 */
export function SiteHeader({
  route,
  menuOpen,
  setMenuOpen,
  isScrolled
}: {
  route: SiteRoute;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  isScrolled: boolean;
}) {
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLElement>(null);
  const wasMenuOpen = useRef(false);

  useEffect(() => {
    if (menuOpen) {
      wasMenuOpen.current = true;
      requestAnimationFrame(() => menuRef.current?.querySelector<HTMLAnchorElement>("a")?.focus());
    } else if (wasMenuOpen.current) {
      wasMenuOpen.current = false;
      menuButtonRef.current?.focus();
    }
  }, [menuOpen]);

  return (
    <>
      <header className={`site-header ${isScrolled ? "is-scrolled" : ""}`}>
        <div className="site-nav">
        <a className="site-brand" href={siteHref("/")} aria-label="MinuteFlow首页">
          <BrandMark className="site-brand__mark" size={29} />
          <span>MinuteFlow</span>
        </a>

        <nav ref={menuRef} id="site-navigation" className={`site-links ${menuOpen ? "is-open" : ""}`} aria-label="主导航">
          <a href={siteHref("/")} onClick={() => setMenuOpen(false)} aria-current={route === "home" ? "page" : undefined}>产品</a>
          {route === "home" ? (
            <>
              <a
                href="#features"
                onClick={(event) => {
                  setMenuOpen(false);
                  scrollToSection(event, "features");
                }}
              >
                功能
              </a>
              <a
                href="#privacy"
                onClick={(event) => {
                  setMenuOpen(false);
                  scrollToSection(event, "privacy");
                }}
              >
                隐私
              </a>
            </>
          ) : (
            <a href={siteHref("/#/specs")} onClick={() => setMenuOpen(false)}>概览</a>
          )}
          <a href={siteHref("/#/specs")} onClick={() => setMenuOpen(false)} aria-current={route === "specs" ? "page" : undefined}>规格</a>
          <a href={siteHref("/pricing/")} onClick={() => setMenuOpen(false)} aria-current={route === "pricing" ? "page" : undefined}>定价</a>
          <a href={desktopDownloadHref()} target="_blank" rel="noreferrer" onClick={() => setMenuOpen(false)}>
            下载 <ArrowUpRight size={13} />
          </a>
          <a
            href="https://github.com/vibeforge2014/minuteflow"
            target="_blank"
            rel="noreferrer"
            onClick={() => setMenuOpen(false)}
          >
            GitHub <ArrowUpRight size={13} />
          </a>
        </nav>

        <div className="site-nav__actions">
          <button
            ref={menuButtonRef}
            className="site-menu-button"
            type="button"
            aria-label={menuOpen ? "关闭菜单" : "打开菜单"}
            aria-expanded={menuOpen}
            aria-controls="site-navigation"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X size={20} /> : <List size={21} />}
          </button>
        </div>
      </div>
      </header>
      {menuOpen && (
        <button className="site-menu-scrim" type="button" aria-label="关闭菜单" onClick={() => setMenuOpen(false)} />
      )}
    </>
  );
}
