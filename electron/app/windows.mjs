/** 窗口与系统集成：主窗口、应用菜单、权限引导窗口和系统权限白名单。 */
import { app, BrowserWindow, desktopCapturer, Menu, nativeTheme, screen, session, shell } from "electron";
import path from "node:path";
import { isTrustedPermissionRequest } from "../services/permissions.mjs";
import { currentDirectory, trustedRendererFileUrl } from "./paths.mjs";
import { isTrustedRenderer } from "./guards.mjs";
import { runtime } from "./state.mjs";

/**
 * 创建主窗口并加载渲染层（dev server 或打包产物 dist/client/index.html）。
 * 副作用：创建 BrowserWindow；window.open 一律转交系统浏览器，
 * 非受信任目标的导航会被拦截。
 */
export async function createMainWindow() {
  runtime.mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1080,
    minHeight: 720,
    // 与 tokens.css 的 --surface-raised 一致，首帧不闪白/闪黑。
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1a18" : "#fdfcfa",
    title: "MinuteFlow",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 18, y: 16 },
    // 安全边界：渲染层禁用 Node 集成并启用沙箱，只能通过 preload 的 contextBridge 访问主进程能力。
    webPreferences: {
      preload: path.join(currentDirectory, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  runtime.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  runtime.mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedRenderer(url)) event.preventDefault();
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    await runtime.mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    await runtime.mainWindow.loadFile(path.join(currentDirectory, "..", "dist", "client", "desktop.html"));
  }

  runtime.mainWindow.on("closed", () => {
    if (runtime.permissionHelperWindow && !runtime.permissionHelperWindow.isDestroyed()) runtime.permissionHelperWindow.close();
    runtime.permissionHelperWindow = undefined;
    runtime.mainWindow = undefined;
  });
}

/**
 * 注册原生应用菜单：补齐 macOS 平台惯例（关于 / ⌘, 偏好设置 / 服务 / 隐藏 / 退出）、
 * 标准「编辑」role（撤销、复制、粘贴等原生快捷键生效）、窗口与帮助入口。
 * 业务动作通过 menu:action 转发给渲染层，由 App 统一落到已有的入口函数；
 * 不与渲染层的 ⌘K / ⌘N 监听重复绑定 accelerator，避免一次按键触发两次。
 */
export function buildApplicationMenu() {
  const sendMenuAction = (action) => {
    const target = BrowserWindow.getFocusedWindow() ?? runtime.mainWindow;
    if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
      target.webContents.send("menu:action", action);
    }
  };
  const isMac = process.platform === "darwin";
  const preferencesItem = {
    label: "偏好设置…",
    accelerator: "CmdOrCtrl+,",
    click: () => sendMenuAction("settings")
  };
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: "about", label: "关于 MinuteFlow" },
        { type: "separator" },
        preferencesItem,
        { type: "separator" },
        { role: "services", label: "服务" },
        { type: "separator" },
        { role: "hide", label: "隐藏 MinuteFlow" },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "显示全部" },
        { type: "separator" },
        { role: "quit", label: "退出 MinuteFlow" }
      ]
    }] : []),
    {
      label: "文件",
      submenu: [
        { label: "新建会议…", click: () => sendMenuAction("new-meeting") },
        {
          label: "快速开始录音",
          // 快捷键由渲染层处理；macOS 仅展示提示，避免一次按键触发两次。
          ...(isMac ? { accelerator: "CmdOrCtrl+N", registerAccelerator: false } : {}),
          click: () => sendMenuAction("quick-start")
        },
        { type: "separator" },
        { label: "导入录音…", click: () => sendMenuAction("import") },
        { type: "separator" },
        ...(isMac ? [] : [preferencesItem, { type: "separator" }]),
        { role: "close", label: "关闭窗口" }
      ]
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" }
      ]
    },
    {
      label: "视图",
      submenu: [
        {
          label: "搜索会议",
          ...(isMac ? { accelerator: "CmdOrCtrl+K", registerAccelerator: false } : {}),
          click: () => sendMenuAction("focus-search")
        },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏" },
        ...(process.env.VITE_DEV_SERVER_URL
          ? [{ type: "separator" }, { role: "reload", label: "重新载入" }, { role: "toggleDevTools", label: "开发者工具" }]
          : [])
      ]
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "front", label: "置于最前" }
      ]
    },
    {
      label: "帮助",
      submenu: [
        { label: "检查更新…", click: () => sendMenuAction("check-updates") }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** 当前 Electron 可执行文件所属的 .app；开发模式下对应 Electron.app。 */
export function currentMacApplicationPath() {
  const marker = ".app/";
  const index = process.execPath.toLowerCase().lastIndexOf(marker);
  return index >= 0 ? process.execPath.slice(0, index + marker.length - 1) : process.execPath;
}

/**
 * 在系统设置上方显示一个不抢焦点的引导浮层：提示打开「录屏与系统录音」列表里的开关，
 * 并提供重启与「在访达中显示」（配合列表下方的「+」）。
 */
export async function showPermissionHelper() {
  if (process.platform !== "darwin") return;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const availableWidth = Math.max(320, workArea.width - 36);
  const width = Math.min(780, availableWidth);
  const height = Math.min(176, Math.max(132, workArea.height - 36));
  const minWidth = Math.min(560, width);
  const bounds = {
    width,
    height,
    x: Math.max(workArea.x, Math.round(workArea.x + (workArea.width - width) / 2)),
    y: Math.max(workArea.y, Math.round(workArea.y + workArea.height - height - 28))
  };
  if (runtime.permissionHelperWindow && !runtime.permissionHelperWindow.isDestroyed()) {
    runtime.permissionHelperWindow.setMinimumSize(minWidth, height);
    runtime.permissionHelperWindow.setBounds(bounds, false);
    runtime.permissionHelperWindow.showInactive();
    return;
  }
  runtime.permissionHelperWindow = new BrowserWindow({
    ...bounds,
    minWidth,
    minHeight: height,
    maxHeight: height,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    hasShadow: true,
    // 浮层出现时焦点在系统设置：不接收首次点击的话，第一次点按钮只会激活窗口。
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(currentDirectory, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  runtime.permissionHelperWindow.setAlwaysOnTop(true, "floating");
  runtime.permissionHelperWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  runtime.permissionHelperWindow.on("closed", () => { runtime.permissionHelperWindow = undefined; });
  if (process.env.VITE_DEV_SERVER_URL) {
    const helperUrl = new URL(process.env.VITE_DEV_SERVER_URL);
    helperUrl.searchParams.set("surface", "permission-helper");
    if (!app.isPackaged) helperUrl.searchParams.set("permissionApp", "Electron");
    await runtime.permissionHelperWindow.loadURL(helperUrl.toString());
  } else {
    await runtime.permissionHelperWindow.loadFile(path.join(currentDirectory, "..", "dist", "client", "desktop.html"), {
      query: { surface: "permission-helper" }
    });
  }
  runtime.permissionHelperWindow.showInactive();
}

/**
 * 收紧默认 session 的权限面：只有受信任页面可以申请 media / display-capture；
 * 屏幕捕获请求固定接到第一块屏幕，并在 macOS/Windows 上附带 loopback 系统音频。
 */
export function configurePermissions() {
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission !== "media") return false;
    return isTrustedPermissionRequest({
      webContentsUrl: webContents?.getURL() ?? "",
      requestingOrigin,
      securityOrigin: details?.securityOrigin,
      requestingUrl: details?.requestingUrl,
      isMainFrame: details?.isMainFrame,
      developmentServerUrl: process.env.VITE_DEV_SERVER_URL,
      expectedFileUrl: trustedRendererFileUrl
    });
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(["media", "display-capture"].includes(permission) && isTrustedPermissionRequest({
      webContentsUrl: webContents.getURL(),
      securityOrigin: details && "securityOrigin" in details ? details.securityOrigin : "",
      requestingUrl: details?.requestingUrl,
      isMainFrame: details?.isMainFrame,
      developmentServerUrl: process.env.VITE_DEV_SERVER_URL
    }));
  });

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 0, height: 0 }
      });
      if (!sources.length) return callback({});
      // 系统音频回环采集仅在 macOS 与 Windows 上可用，其他平台只给视频源。
      callback({
        video: sources[0],
        ...(["darwin", "win32"].includes(process.platform) ? { audio: "loopback" } : {})
      });
    } catch {
      callback({});
    }
  });
}
