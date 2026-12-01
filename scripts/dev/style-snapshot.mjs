#!/usr/bin/env node
/**
 * 样式回归快照：驱动正在运行的桌面应用（MF_CDP_PORT=9333 npm run dev:electron）
 * 依次进入一组界面状态，为每个状态记录
 *   1. 全部可见元素的关键计算样式（颜色、边框、圆角、阴影、字体、盒模型、布局）
 *   2. 一张 1440×900 截图
 * 输出到 artifacts/style-snapshots/<label>/。
 *
 * 配合 style-diff.mjs 比较两次快照：样式重构（合并样式层、令牌化）应当做到
 * 计算样式零差异；有意的视觉改动则会精确列出受影响的元素与属性。
 *
 * 用法：node scripts/dev/style-snapshot.mjs <label> [--port 9333] [--scheme light|dark] [--appearance light|dark|system]
 *      官网：node scripts/dev/style-snapshot.mjs <label> --port 9444 --site http://127.0.0.1:5173
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const label = process.argv[2];
if (!label) {
  console.error("用法：node scripts/dev/style-snapshot.mjs <label> [--port 9333] [--scheme light|dark]");
  process.exit(1);
}
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const port = arg("port", "9333");
const scheme = arg("scheme", "light");
/** 应用外观：light | dark | system（写到 <html data-appearance>）。 */
const appearance = arg("appearance", "light");
const outDir = path.resolve("artifacts", "style-snapshots", label);
mkdirSync(outDir, { recursive: true });

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((item) => item.type === "page" && !item.url.includes("permission-helper") && !item.url.startsWith("devtools")) ?? targets[0];
const socket = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
});
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.result?.exceptionDetails) throw new Error(JSON.stringify(result.result.exceptionDetails.exception?.description ?? result.result.exceptionDetails));
  return result.result?.result?.value;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await send("Page.enable");
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-motion", value: "reduce" }] });

const setViewport = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

// 冻结动效与光标：快照只比较静止状态。
const FREEZE = `(() => {
  let style = document.getElementById("__snapshot_freeze");
  if (!style) {
    style = document.createElement("style");
    style.id = "__snapshot_freeze";
    style.textContent = "*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}";
    document.head.appendChild(style);
  }
  return true;
})()`;

const PROPS = [
  "color", "background-color", "background-image", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-width", "border-bottom-width", "border-left-width", "border-right-width", "border-top-left-radius", "border-bottom-right-radius",
  "box-shadow", "outline-color", "font-family", "font-size", "font-weight", "line-height", "letter-spacing",
  "padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-bottom", "margin-left", "margin-right",
  "width", "height", "display", "gap", "grid-template-columns", "opacity", "transform", "position", "z-index", "backdrop-filter", "fill", "stroke", "text-decoration-color"
];

const CAPTURE = `(() => {
  const props = ${JSON.stringify(PROPS)};
  const describe = (element) => {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && parts.length < 6; node = node.parentElement) {
      const classes = [...node.classList].filter((name) => !/^(is-|has-)/.test(name)).slice(0, 2).join(".");
      const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [];
      const index = siblings.length > 1 ? ":" + siblings.indexOf(node) : "";
      parts.unshift(node.tagName.toLowerCase() + (classes ? "." + classes : "") + index);
    }
    return parts.join(" > ");
  };
  const out = {};
  const seen = new Map();
  for (const element of document.querySelectorAll("body *")) {
    if (element.id === "__snapshot_freeze" || element.closest("[data-snapshot-hidden]")) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") continue;
    let key = describe(element);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) key += " #" + count;
    const entry = {};
    for (const prop of props) entry[prop] = style.getPropertyValue(prop);
    entry.__rect = [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)].join(",");
    for (const pseudo of ["::before", "::after"]) {
      const pseudoStyle = getComputedStyle(element, pseudo);
      const content = pseudoStyle.getPropertyValue("content");
      if (content && content !== "none" && content !== "normal") {
        for (const prop of ["background-color", "color", "border-top-color", "width", "height", "opacity", "box-shadow", "border-top-left-radius"]) {
          entry[pseudo + prop] = pseudoStyle.getPropertyValue(prop);
        }
      }
    }
    out[key] = entry;
  }
  return out;
})()`;

const click = (selector, index = 0) => `(() => {
  const element = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
  if (!element) return "missing: ${selector.replace(/"/g, "'")}";
  element.click();
  return "ok";
})()`;
const clickText = (selector, text) => `(() => {
  const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.innerText.includes(${JSON.stringify(text)}));
  if (!element) return "missing: ${text}";
  element.click();
  return "ok";
})()`;
const closeOverlays = `(() => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  document.querySelector(".menu-scrim")?.click();
  return true;
})()`;
const setSearch = (value) => `(() => {
  const input = document.getElementById("meeting-search");
  if (!input) return "missing search";
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, ${JSON.stringify(value)});
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return "ok";
})()`;

/** 每个状态：进入步骤（表达式数组）+ 稳定等待。顺序执行，彼此依赖前一状态。 */
const navigate = (url) => `(() => { location.href = ${JSON.stringify(url)}; return "ok"; })()`;
const SITE = arg("site", "");
/** 官网状态：--site http://127.0.0.1:5173（Vite dev，headless Chrome 打开）。 */
const SITE_STATES = [
  { name: "site-home", steps: [navigate(`${SITE}/`)], settle: 1800 },
  { name: "site-specs", steps: [navigate(`${SITE}/#/specs`), "location.reload()"], settle: 1800 },
  { name: "site-pricing", steps: [navigate(`${SITE}/pricing`)], settle: 1500 },
  { name: "site-buy", steps: [navigate(`${SITE}/buy`)], settle: 1800 },
  { name: "site-recover", steps: [navigate(`${SITE}/recover`)], settle: 1500 },
  { name: "site-terms", steps: [navigate(`${SITE}/terms`)], settle: 1500 },
  { name: "site-privacy", steps: [navigate(`${SITE}/privacy`)], settle: 1500 },
  { name: "site-refund", steps: [navigate(`${SITE}/refund`)], settle: 1500 },
  { name: "site-home-mobile", viewport: [390, 844], steps: [navigate(`${SITE}/`)], settle: 1800 }
];

const APP_STATES = [
  // 先切到别的会议再切回：强制在 1440 宽度重新应用默认布局，消除上一次运行留下的面板状态。
  { name: "review-minutes", steps: [closeOverlays, setSearch(""), click("button.meeting-row", 1), click("button.meeting-row", 0), click("[role=tab]", 0)] },
  { name: "review-transcript", steps: [click("[role=tab]", 1)] },
  { name: "more-menu", steps: [click("[role=tab]", 0), click("[aria-label='更多会议操作']")] },
  { name: "export-dialog", steps: [closeOverlays, click(".export-wrap button", 0)] },
  { name: "meeting-2", steps: [closeOverlays, closeOverlays, click("button.meeting-row", 1)] },
  { name: "meeting-3", steps: [click("button.meeting-row", 2)] },
  { name: "settings-general", steps: [click("[aria-label='打开设置']"), click(".settings-nav button", 0)] },
  { name: "settings-transcription", steps: [click(".settings-nav button", 1)] },
  { name: "settings-llm", steps: [click(".settings-nav button", 2)] },
  { name: "settings-storage", steps: [click(".settings-nav button", 3)] },
  { name: "settings-updates", steps: [click(".settings-nav button", 4)] },
  { name: "trash-dialog", steps: [closeOverlays, clickText(".sidebar button", "最近删除")] },
  { name: "new-meeting", steps: [closeOverlays, click(".new-meeting-more")] },
  { name: "search-empty", steps: [closeOverlays, setSearch("zz-no-such-meeting-zz")] },
  { name: "narrow-review", viewport: [900, 760], steps: [setSearch(""), click("button.meeting-row", 0)] }
];
const STATES = SITE ? SITE_STATES : APP_STATES;

await evaluate(`(() => { const previous = document.documentElement.dataset.appearance; window.__snapshotAppearance = previous; document.documentElement.dataset.appearance = ${JSON.stringify(appearance)}; return true; })()`);
const summary = [];
await setViewport(1440, 900);
for (const state of STATES) {
  if (state.viewport) await setViewport(...state.viewport);
  await evaluate(FREEZE);
  const notes = [];
  for (const step of state.steps) {
    const result = await evaluate(step).catch(() => "navigated");
    if (typeof result === "string" && result.startsWith("missing")) notes.push(result);
    await sleep(state.settle ?? 350);
  }
  await sleep(500);
  await evaluate(FREEZE);
  // 焦点与滚动位置都取决于上一步：统一失焦并滚回顶部，只比较静止外观。
  await evaluate(`(() => { document.activeElement?.blur?.(); document.querySelectorAll("*").forEach((node) => { if (node.scrollTop) node.scrollTop = 0; }); return true; })()`);
  await sleep(120);
  const toastText = await evaluate(`[...document.querySelectorAll(".toast")].map((node) => node.innerText.trim()).join(" | ")`);
  if (toastText) notes.push(`toast: ${toastText}`);
  // 提示条是异步、一次性的：不纳入样式比较。
  await evaluate(`(() => { document.querySelectorAll(".toast-stack").forEach((node) => node.setAttribute("data-snapshot-hidden", "")); return true; })()`);
  const styles = await evaluate(CAPTURE);
  writeFileSync(path.join(outDir, `${state.name}.json`), JSON.stringify(styles));
  const shot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(outDir, `${state.name}.png`), Buffer.from(shot.result.data, "base64"));
  summary.push(`${state.name}: ${Object.keys(styles).length} elements${notes.length ? "  (" + notes.join("; ") + ")" : ""}`);
}
await evaluate(closeOverlays);
await evaluate(closeOverlays);
await send("Emulation.clearDeviceMetricsOverride");
await setViewport(1440, 900);
await evaluate(click("button.meeting-row", 1));
await sleep(300);
await evaluate(click("button.meeting-row", 0));
await sleep(300);
await send("Emulation.clearDeviceMetricsOverride");
await send("Emulation.setEmulatedMedia", { features: [] });
await evaluate(`(() => { document.getElementById("__snapshot_freeze")?.remove(); if (window.__snapshotAppearance) document.documentElement.dataset.appearance = window.__snapshotAppearance; else delete document.documentElement.dataset.appearance; return true; })()`);
console.log(summary.join("\n"));
console.log(`→ ${outDir}`);
socket.close();
