/**
 * 产品官网（Apple 风格克制视觉，暖橙 #E76F51 点缀）：纯浏览器环境渲染的静态站点。
 * 路由：#hash + pathname 混合——首页（#/)、规格页（#/specs/<section>）、
 * 定价/条款/隐私/退款为独立路径页（/pricing/ 等，由托管层直接服务 HTML）。
 * 使用原生文档滚动（与 Electron 固定视口工作台隔离），不提供浏览器版会议演示。
 * 首页区块：Hero（声波带 + 随滚动放平的产品窗）、置顶滚动叙事、四视图实机截图、
 * 能力 Bento、可拨动的隐私数据流、平台对比、结尾 CTA；另有规格页、政策页四件套与页脚。
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { ArrowUp } from "@phosphor-icons/react";
import { SiteRoute, getRoute } from "./site/routing";
import { SiteHeader } from "./site/SiteHeader";
import { SiteFooter } from "./site/SiteFooter";
import { LandingPage } from "./site/LandingPage";
import { SpecsPage } from "./site/SpecsPage";
import { BuyPage } from "./site/BuyPage";
import { RecoverPage } from "./site/RecoverPage";
import { PolicyPage } from "./site/PolicyPage";

/** 官网根组件：按路由切换 首页 / 规格页 / 政策页，装配页头页脚与回顶按钮。 */
export function MarketingSite() {
  const [route, setRoute] = useState<SiteRoute>(() => getRoute());
  const [menuOpen, setMenuOpen] = useState(false);
  // 滚动超过 24px 后导航栏收缩为毛玻璃、回顶按钮出现。
  const [isScrolled, setIsScrolled] = useState(() => window.scrollY > 24);

  // 官网使用原生文档滚动：加 marketing-mode 类以解除桌面工作台的固定视口布局。
  useLayoutEffect(() => {
    document.documentElement.classList.add("marketing-mode");
    document.body.classList.add("marketing-mode");
    return () => {
      document.documentElement.classList.remove("marketing-mode");
      document.body.classList.remove("marketing-mode");
    };
  }, []);

  // 同一个滚动监听顺带写入阅读进度 --page-p（页头底边的细进度线）。
  useEffect(() => {
    const root = document.documentElement;
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 24);
      const scrollable = root.scrollHeight - window.innerHeight;
      root.style.setProperty("--page-p", scrollable > 0 ? (window.scrollY / scrollable).toFixed(4) : "0");
    };
    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleScroll);
    return () => {
      window.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleScroll);
      root.style.removeProperty("--page-p");
    };
  }, []);

  // 移动菜单打开时锁定文档滚动，Esc 与页面遮罩都走同一关闭路径。
  useEffect(() => {
    document.body.classList.toggle("site-menu-open", menuOpen);
    if (!menuOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.classList.remove("site-menu-open");
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  // hash 路由变化（前进/后退/深链）时切换页面并回到顶部；同时收起移动端菜单。
  useEffect(() => {
    let currentRoute = getRoute();
    const handleRoute = () => {
      const nextRoute = getRoute();
      if (nextRoute !== currentRoute) {
        currentRoute = nextRoute;
        setRoute(nextRoute);
        window.scrollTo({ top: 0, behavior: "auto" });
        requestAnimationFrame(() => document.getElementById("main-content")?.focus({ preventScroll: true }));
      }
      setMenuOpen(false);
    };
    window.addEventListener("hashchange", handleRoute);
    return () => window.removeEventListener("hashchange", handleRoute);
  }, []);

  return (
    <div className="marketing-site">
      <a className="site-skip-link" href="#main-content">跳到主要内容</a>
      <SiteHeader
        route={route}
        menuOpen={menuOpen}
        setMenuOpen={setMenuOpen}
        isScrolled={isScrolled}
      />
      {route === "specs" ? <SpecsPage /> : route === "home" ? <LandingPage /> : route === "buy" ? <BuyPage /> : route === "recover" ? <RecoverPage /> : <PolicyPage route={route} />}
      <SiteFooter />
      <button
        className={`site-scroll-top ${isScrolled ? "is-visible" : ""}`}
        type="button"
        aria-label="返回页面顶部"
        aria-hidden={!isScrolled}
        tabIndex={isScrolled ? 0 : -1}
        onClick={() => {
          window.scrollTo({
            top: 0,
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
          });
        }}
      >
        <ArrowUp size={18} weight="bold" />
      </button>
    </div>
  );
}
