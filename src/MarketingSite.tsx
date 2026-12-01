/**
 * 产品官网（Apple 风格克制视觉，暖橙 #E76F51 点缀）：纯浏览器环境渲染的静态站点。
 * 路由：#hash + pathname 混合——首页（#/)、规格页（#/specs/<section>）、
 * 定价/条款/隐私/退款为独立路径页（/pricing/ 等，由托管层直接服务 HTML）。
 * 使用原生文档滚动（与 Electron 固定视口工作台隔离），不提供浏览器版会议演示。
 * 关键区块：Hero、特性信号条、工作区解剖（三栏）、三阶段演示、隐私图解、
 * 平台对比、结尾 CTA、规格页（七节）、政策页四件套、页脚。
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

  useEffect(() => {
    const handleScroll = () => setIsScrolled(window.scrollY > 24);
    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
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
