/** 官网路由：路径/哈希解析、子路径部署前缀、首页锚点滚动与下载链接。 */
import type { MouseEvent as ReactMouseEvent } from "react";

/** 站点路由：首页 / 规格 / 定价 / 购买 / 找回 / 条款 / 隐私 / 退款。 */
export type SiteRoute = "home" | "specs" | "pricing" | "buy" | "recover" | "terms" | "privacy" | "refund";

/** 桌面版下载入口：按访客系统跳官网稳定下载页（安装包由 zensoft.top dl/ 自有承接）。 */
export function desktopDownloadHref(): string {
  const windows = /Windows/i.test(navigator.userAgent) && !/Macintosh/i.test(navigator.userAgent);
  return siteHref(windows ? "/downloads/windows/latest/" : "/downloads/macos/latest/");
}

export type PolicyRoute = Exclude<SiteRoute, "home" | "specs" | "buy" | "recover">;

/** 从 pathname + hash 解析当前路由：政策/购买页看路径尾部，specs 看 hash，其余为首页。 */
export function getRoute(): SiteRoute {
  const path = window.location.pathname.replace(/\/+$/, "");
  if (path.endsWith("/pricing")) return "pricing";
  if (path.endsWith("/buy")) return "buy";
  if (path.endsWith("/recover")) return "recover";
  if (path.endsWith("/terms")) return "terms";
  if (path.endsWith("/privacy")) return "privacy";
  if (path.endsWith("/refund")) return "refund";
  return window.location.hash.startsWith("#/specs") ? "specs" : "home";
}

export function siteHref(path: string) {
  // GitHub Pages project sites are served under /<repo>/, and zensoft.top
  // serves this site under /minuteflow/; root-served hosts (custom domains)
  // need no prefix. Derive the leading path segment so the same build renders
  // correctly on any sub-path host.
  const base =
    window.location.hostname.endsWith(".github.io") ||
    window.location.hostname === "zensoft.top"
      ? `/${window.location.pathname.split("/").filter(Boolean)[0] ?? ""}`.replace(/\/+$/, "")
      : "";
  return `${base}${path}`;
}

/** 首页锚点滚动：改写地址栏 hash 并平滑滚到目标区块（尊重 prefers-reduced-motion）。 */
export function scrollToSection(event: ReactMouseEvent<HTMLAnchorElement>, id: string) {
  event.preventDefault();
  window.history.replaceState(null, "", `#${id}`);
  document.getElementById(id)?.scrollIntoView({
    block: "start",
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
  });
}
