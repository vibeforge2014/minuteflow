/**
 * 画面认字：常驻的 Swift helper（系统自带的 Vision）在本机识别图片里的文字，不联网、不需要权限。
 * 首次加载识别模型要几秒，所以打开收录时先预热；闲置一分钟后退出，不占内存。
 * Windows 没有对应的组件，recognizeImageText 返回 null，由上层改为只保留图片。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const NAME = "mf-screen-text-darwin-universal";
const IDLE_MS = 60_000;
/** 电脑很忙时首次加载会明显变慢，预热与识别都给足时间。 */
const TIMEOUT_MS = 60_000;

export function screenTextHelperPath(platform = process.platform) {
  if (platform !== "darwin") return null;
  const packaged = path.join(process.resourcesPath ?? "", "bin", NAME);
  if (existsSync(packaged)) return packaged;
  const dev = path.join(MODULE_DIR, "..", "..", "resources", "bin", NAME);
  return existsSync(dev) ? dev : null;
}

/** 一问一答的常驻进程：请求带编号，回答按编号对上；进程意外退出时，在途请求全部失败、下次请求重新启动。 */
export function createScreenTextHelper(command, { idleMs = IDLE_MS, timeoutMs = TIMEOUT_MS, args = [] } = {}) {
  let child = null;
  let idleTimer = null;
  let sequence = 0;
  const pending = new Map();

  const failAll = (message) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(message));
    }
    pending.clear();
  };
  const stop = () => {
    clearTimeout(idleTimer);
    const running = child;
    child = null;
    running?.stdin.end();
    running?.kill();
  };
  const restWhenIdle = () => {
    clearTimeout(idleTimer);
    if (pending.size) return;
    idleTimer = setTimeout(stop, idleMs);
    idleTimer.unref?.();
  };
  const start = () => {
    const spawned = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    child = spawned;
    const closed = () => {
      if (child === spawned) child = null;
      failAll("本机识别画面文字的组件已退出。");
    };
    spawned.once("error", closed);
    spawned.once("exit", closed);
    // 进程先退出时写入会触发 EPIPE；在途请求已由 exit 统一收尾。
    spawned.stdin.on("error", () => {});
    createInterface({ input: spawned.stdout }).on("line", (line) => {
      let answer;
      try { answer = JSON.parse(line); } catch { return; }
      const request = pending.get(answer?.id);
      if (!request) return;
      pending.delete(answer.id);
      clearTimeout(request.timer);
      restWhenIdle();
      if (answer.ok) request.resolve(answer);
      else request.reject(new Error(answer.error === "unreadable_image" ? "这张图片无法读取。" : `本机识别画面文字失败：${answer.error}`));
    });
  };

  return {
    request(op, payload = {}) {
      if (!child) start();
      clearTimeout(idleTimer);
      const id = String(++sequence);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("本机识别画面文字超时。"));
          stop();
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
      });
    },
    stop
  };
}

let shared = null;
function helper() {
  const command = screenTextHelperPath();
  if (!command) return null;
  return (shared ??= createScreenTextHelper(command));
}

export const screenTextAvailable = () => Boolean(screenTextHelperPath());

/** 提前加载识别模型，第一页不用等。 */
export async function warmScreenText() {
  await helper()?.request("warm");
}

/** @returns {Promise<Array<{text: string, x: number, y: number, w: number, h: number}> | null>} null 表示这台设备不能认字 */
export async function recognizeImageText(imagePath) {
  const running = helper();
  if (!running) return null;
  const { lines } = await running.request("text", { path: imagePath });
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => typeof line?.text === "string" && line.text.trim() && [line.x, line.y, line.w, line.h].every(Number.isFinite))
    .map((line) => ({ text: line.text.trim(), x: line.x, y: line.y, w: line.w, h: line.h }));
}

/** 手机照片（HEIC）转成 JPEG 并缩小；只有 macOS 能做。 */
export async function convertPhoto(from, to, edge) {
  const running = helper();
  if (!running) throw new Error("这台设备无法读取 HEIC 照片，请先转成 JPEG 或 PNG。");
  const { width, height } = await running.request("convert", { path: from, out: to, edge });
  return { width, height };
}
