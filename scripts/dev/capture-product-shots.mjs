#!/usr/bin/env node
/**
 * 用浏览器预览的演示数据重新生成官网产品截图（浅色或深色）。
 *
 * 前置：
 *   1. npm run dev（Vite，默认 http://127.0.0.1:5173）
 *   2. 带假麦克风的 headless Chrome：
 *      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
 *        --remote-debugging-port=9444 --user-data-dir=/tmp/mf-shots \
 *        --use-fake-ui-for-media-stream --use-fake-device-for-media-stream about:blank
 *
 * 用法：node scripts/dev/capture-product-shots.mjs --appearance dark [--out src/assets] [--port 9444]
 * 输出：product-{workspace,minutes,transcript,visual-summary}[-dark].webp，2880×1800。
 * 只使用浏览器 localStorage 里的演示数据，不接触桌面应用的真实会议库。
 */
import { writeFileSync } from "node:fs";
import path from "node:path";

const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const appearance = option("appearance", "light");
const outDir = path.resolve(option("out", "src/assets"));
const port = option("port", "9444");
const origin = option("origin", "http://127.0.0.1:5173");
const suffix = appearance === "dark" ? "-dark" : "";

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((item) => item.type === "page");
const socket = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
  // 录音中离开页面会触发 beforeunload 确认框：一律放行，避免页面卡死。
  if (message.method === "Page.javascriptDialogOpening") {
    socket.send(JSON.stringify({ id: ++nextId, method: "Page.handleJavaScriptDialog", params: { accept: true } }));
  }
});
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  socket.send(JSON.stringify({ id, method, params }));
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  return result.result?.result?.value;
};
const go = async (url, settle = 3500) => {
  await send("Page.navigate", { url });
  await sleep(settle);
};
const clickText = (selector, text) => run(`(() => {
  const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.innerText.includes(${JSON.stringify(text)}));
  node?.click();
  return Boolean(node);
})()`);
const shot = async (name) => {
  // 失焦、滚回顶部、隐藏一次性提示条（只用样式隐藏，不能删 React 管理的节点）。
  await run(`(() => { document.activeElement?.blur?.(); document.querySelectorAll("*").forEach((node) => { if (node.scrollTop) node.scrollTop = 0; }); if (!document.getElementById("__shot_style")) { const style = document.createElement("style"); style.id = "__shot_style"; style.textContent = ".toast-stack{display:none!important}"; document.head.appendChild(style); } return true; })()`);
  await sleep(700);
  const result = await send("Page.captureScreenshot", { format: "webp", quality: 88 });
  const file = path.join(outDir, `product-${name}${suffix}.webp`);
  writeFileSync(file, Buffer.from(result.result.data, "base64"));
  console.log("→", path.relative(process.cwd(), file));
};

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

// 演示环境：跳过首启引导，配置好转写与总结模型（避免截图里出现「尚未配置」提示），重置演示会议。
await go(`${origin}/pricing`, 2000);
await run(`(() => {
  const preferences = JSON.parse(localStorage.getItem("meeting-assistant-demo-preferences-v1") || "{}");
  localStorage.setItem("meeting-assistant-demo-preferences-v1", JSON.stringify({
    ...preferences, onboardingCompleted: true, systemPermissionsCompleted: true, permissionsVersion: 2,
    permissionSetupResume: false, appearance: ${JSON.stringify(appearance)}
  }));
  localStorage.setItem("minuteflow:appearance", ${JSON.stringify(appearance)});
  localStorage.setItem("meeting-assistant-demo-profiles-v1", JSON.stringify([
    { id: "demo-stt", name: "本地 Whisper · Large V3 Turbo", kind: "stt", transport: "whisper-cpp", baseUrl: "", model: "ggml-large-v3-turbo", options: { modelPath: "/models/ggml-large-v3-turbo.bin" }, enabled: true, isDefault: true },
    { id: "demo-llm", name: "DeepSeek", kind: "llm", transport: "openai-chat", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", options: {}, enabled: true, isDefault: true }
  ]));
  localStorage.removeItem("meeting-assistant-demo-state-v5");
  return true;
})()`);
await go(`${origin}/?preview=desktop`);
// 演示周会默认处于「录音中」；改为已结束，会后视图（含视觉纪要）才完整，之后再继续录音拍现场工作台。
await run(`(() => {
  const key = "meeting-assistant-demo-state-v5";
  const state = JSON.parse(localStorage.getItem(key) || "null");
  const meetings = Array.isArray(state) ? state : state?.meetings;
  if (!meetings) return false;
  for (const meeting of meetings) if (meeting.title === "产品团队周会") meeting.status = "complete";
  localStorage.setItem(key, JSON.stringify(state));
  return true;
})()`);
await go(`${origin}/?preview=desktop`);

// 先拍会后视图（录音会改动演示会议，纪要会被标记为待更新），最后拍现场录音。
// 1. 会后 AI 纪要（右侧 AI 问答展开）
await clickText("button.meeting-row", "项目复盘");
await sleep(1200);
await run(`(() => { document.querySelector("[aria-label='打开 AI 问答侧栏']")?.click(); return true; })()`);
await sleep(800);
await shot("minutes");

// 2. 会后转写（收起问答侧栏，阅读宽度更舒展）
await run(`(() => { document.querySelector("[aria-label='关闭 AI 问答侧栏']")?.click(); document.getElementById("transcript-tab")?.click(); return true; })()`);
await sleep(1200);
await shot("transcript");

// 3. 视觉纪要
await clickText("button.meeting-row", "产品团队周会");
await sleep(1200);
await run(`document.getElementById("summary-view-tab")?.click(), true`);
await sleep(600);
await run(`(() => { document.querySelector("[aria-label='关闭 AI 问答侧栏']")?.click(); return true; })()`);
await clickText("button", "视觉纪要");
await sleep(4000);
await shot("visual-summary");

// 4. 现场录音工作台：左侧实时转写 + 右侧实时总结 + 悬浮录音条。
//    浏览器预览的转写是占位实现，首个 8 秒音频块返回前拍摄，画面只含演示转写。
await clickText("button.meeting-row", "项目复盘");
await sleep(800);
await clickText("button.meeting-row", "产品团队周会");
await sleep(1200);
// 会议已结束：经「会议操作 → 继续录音」进入现场录音。
await run(`document.querySelector("[aria-label='更多会议操作']")?.click(), true`);
await sleep(400);
await clickText(".more-menu [role=menuitem]", "继续录音");
await sleep(5000);
await shot("workspace");
await clickText(".recorder-bar button", "结束");
await sleep(1500);

await send("Emulation.clearDeviceMetricsOverride");
socket.close();
