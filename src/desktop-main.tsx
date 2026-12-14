/**
 * 桌面工作台专用渲染层入口（desktop.html）。
 *
 * 与官网入口 main.tsx 物理隔离：这里只引入 App 与工作台样式（styles/tokens.css + styles/app.css），
 * 不引入 MarketingSite / site/site.css / qrcode 等官网依赖。Vite 多入口构建
 * 会把两者各自专属的代码留在各自的 chunk，Forge 打包时再剔除官网产物，
 * 桌面启动因此无需下载、解析约 1.5MB 官网 JS 与 199KB 官网 CSS。
 *
 * permission helper 小窗口同样加载本入口，通过 ?surface=permission-helper 只渲染拖拽引导。
 */
import { lazy, StrictMode, Suspense } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { api, isElectronRuntime } from "./lib/api";
import { App } from "./App";
import { PermissionDragHelper } from "./components/PermissionDragHelper";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/live-flow.css";
import "./styles/library-timeline.css";
import { restoreAppearance } from "./lib/appearance";

const params = new URLSearchParams(window.location.search);
const ConceptGallery = import.meta.env.DEV
  ? lazy(() => import("./components/LibraryConceptGallery").then((module) => ({ default: module.LibraryConceptGallery })))
  : null;
const previewPlatform = import.meta.env.DEV && !isElectronRuntime ? params.get("platform") : null;
document.documentElement.dataset.platform =
  previewPlatform && ["darwin", "win32", "linux", "web"].includes(previewPlatform)
    ? previewPlatform
    : api.system.platform;
restoreAppearance();
const requestedSurface = params.get("surface");
if (requestedSurface) document.documentElement.dataset.surface = requestedSurface;

function Root() {
  if (requestedSurface === "permission-helper") return <PermissionDragHelper />;
  if (ConceptGallery && !isElectronRuntime && params.get("library") === "compare") {
    return <Suspense fallback={null}><ConceptGallery /></Suspense>;
  }
  return <App timelinePreview={import.meta.env.DEV && !isElectronRuntime && params.get("library") === "timeline"} />;
}

// Vite 热更新可能重新执行入口模块；复用既有 root，避免重复 createRoot 的 React 错误。
const rootWindow = window as typeof window & { __MINUTEFLOW_REACT_ROOT__?: ReactRoot };
const reactRoot = rootWindow.__MINUTEFLOW_REACT_ROOT__
  ?? (rootWindow.__MINUTEFLOW_REACT_ROOT__ = createRoot(document.getElementById("root")!));

reactRoot.render(
  <StrictMode>
    <Root />
  </StrictMode>
);
