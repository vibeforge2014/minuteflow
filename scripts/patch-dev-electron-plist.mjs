/**
 * 开发态 Electron.app 权限声明与签名补丁（幂等，postinstall 与 dev:electron 启动前运行）。
 *
 * Apple Speech helper（mf-apple-speech）以子进程运行，TCC 会把权限请求归属到
 * 责任进程——即开发态的 node_modules/electron/dist/Electron.app。该包的
 * Info.plist 默认没有 NSSpeechRecognitionUsageDescription，speech 权限请求会被
 * TCC 直接中止（SIGABRT privacy violation）。这里给开发壳补上声明；正式打包
 * 的 plist 由 forge.config.mjs 的 extendInfo 提供。
 *
 * 下载来的 Electron.app 签名本身无效（只签了可执行文件，没有密封资源），系统无法据此
 * 记住授权，拖进「屏幕与系统音频录制」也不生效，因此签名无效时同样要重签。
 * Electron 43 起首次运行才下载二进制，postinstall 时往往还不存在，启动前必须再跑一次。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

if (process.platform !== "darwin") process.exit(0);

const plist = path.join("node_modules", "electron", "dist", "Electron.app", "Contents", "Info.plist");
if (!existsSync(plist)) {
  console.log("[dev-plist] 未找到开发态 Electron.app，跳过。");
  process.exit(0);
}

const ENTRIES = [
  [
    "NSSpeechRecognitionUsageDescription",
    "MinuteFlow使用macOS内置语音识别在本机将会议音频转成文字，音频不会上传到任何服务器。"
  ],
  ["NSMicrophoneUsageDescription", "MinuteFlow需要访问麦克风，以录制并转录会议内容。"]
];

const plistBuddy = "/usr/libexec/PlistBuddy";
let changed = false;
for (const [key, value] of ENTRIES) {
  try {
    execFileSync(plistBuddy, ["-c", `Print :${key}`, plist], { stdio: "pipe" });
  } catch {
    execFileSync(plistBuddy, ["-c", `Add :${key} string ${value}`, plist], { stdio: "pipe" });
    changed = true;
    console.log(`[dev-plist] 已添加 ${key}`);
  }
}
const application = path.join("node_modules", "electron", "dist", "Electron.app");
if (changed || !signatureValid()) {
  try {
    execFileSync("codesign", ["--sign", "-", "--force", "--deep", application], { stdio: "pipe" });
    console.log("[dev-plist] 已重新签名开发态 Electron.app；之前给它的系统权限需要重新授予。");
  } catch (error) {
    // 签名失败不阻断安装：开发壳依旧可运行，但语音识别与屏幕录制授权不会生效。
    console.warn(`[dev-plist] 签名失败，系统权限可能无法授予：${error?.stderr?.toString().trim() || error?.message}`);
  }
}
console.log("[dev-plist] 开发态权限声明就绪。");

function signatureValid() {
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", application], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}
