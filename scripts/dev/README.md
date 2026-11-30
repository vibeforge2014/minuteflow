# 开发辅助脚本

配合 `MF_CDP_PORT=9333 npm run dev:electron` 使用（Electron 开启远程调试端口）：

- `node scripts/dev/cdp-eval.mjs '<js 表达式>'`：在渲染进程里求值，可直接调用 `window.meetingAPI.*` 验证 IPC。
- `node scripts/dev/cdp-screenshot.mjs <out.png>`：1440×900 @2x 截图，用于改版前后对比。
- `node scripts/dev/cdp-reload.mjs`：重新加载渲染页面。
