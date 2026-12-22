// 导出宣传片「声音成文」：逐帧 seek(t) → 多段并行编码 → 拼接 → 混入配乐。
//   node promo/voice/render.mjs                    # promo/out/voice/minuteflow-voice.mp4
//   node promo/voice/render.mjs --stills 3,12.5    # 只导出静帧
//   node promo/voice/render.mjs --draft            # 15 fps 小样，检查节奏
//   node promo/voice/render.mjs --only 2,5        # 只重渲这几段（段号见 promo/out/voice/segN.mp4，每段 2 秒），其余沿用
//   FPS=60 WORKERS=6 SAMPLES=6 可调；需要 Google Chrome、ffmpeg、playwright（PLAYWRIGHT 可指向其入口）。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { DURATION } from "./timeline.mjs";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "../.."), out = join(here, "../out/voice");
mkdirSync(join(out, "stills"), { recursive: true });
const draft = process.argv.includes("--draft");
const FPS = Number(process.env.FPS ?? (draft ? 15 : 60)), WORKERS = Number(process.env.WORKERS ?? 6), SAMPLES = Number(process.env.SAMPLES ?? (draft ? 2 : 6));
const pw = await import(process.env.PLAYWRIGHT ?? "playwright");
const { chromium } = pw.default ?? pw;
// 影片直接复用官网的 TypeScript 声谱模块，所以借用 Vite 来提供页面。
const server = await createServer({ root, configFile: false, logLevel: "error", server: { port: 5199, host: "127.0.0.1", hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
await server.listen();
const url = `${server.resolvedUrls.local[0]}promo/voice/index.html?render`;
const browser = await chromium.launch({ channel: "chrome", args: ["--force-color-profile=srgb", "--hide-scrollbars", "--use-angle=metal", "--enable-gpu"] });

async function openPage() {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => { console.error("[page]", e.message); process.exitCode = 1; });
  page.on("console", (m) => ["warning", "error"].includes(m.type()) && console.warn("[page]", m.text()));
  await page.goto(url);
  await page.waitForFunction(() => window.filmReady, null, { timeout: 30000 });
  return page;
}
const run = (cmd, args) => new Promise((ok, fail) => spawn(cmd, args, { stdio: "inherit" }).on("exit", (c) => (c === 0 ? ok() : fail(new Error(`${cmd} ${c}`)))));

const stills = process.argv.indexOf("--stills");
if (stills > 0) {
  const times = process.argv[stills + 1].split(",").map(Number);
  await Promise.all(Array.from({ length: Math.min(4, times.length) }, async (_, w) => {
    const page = await openPage();
    for (let i = w; i < times.length; i += 4) {
      await page.evaluate(([t, n]) => window.seek(t, n), [times[i], 8]);
      await page.screenshot({ path: join(out, "stills", `t${times[i].toFixed(2).padStart(5, "0")}.png`) });
    }
  }));
} else {
  // 固定 2 秒一段：改动某个镜头后只需重渲覆盖到的段。
  const total = Math.round(DURATION * FPS), per = FPS * 2, count = Math.ceil(total / per), started = Date.now();
  const segments = Array.from({ length: count }, (_, w) => join(out, `${draft ? "draft" : "seg"}${w}.mp4`));
  const only = process.argv.indexOf("--only");
  const queue = only > 0 ? process.argv[only + 1].split(",").map(Number) : segments.map((_, w) => w);
  let done = 0;
  async function renderSegment(page, w) {
    const file = segments[w];
    const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", draft ? "veryfast" : "medium", "-crf", draft ? "24" : "16",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", file], { stdio: ["pipe", "inherit", "inherit"] });
    const finished = new Promise((ok, fail) => ff.on("exit", (c) => (c === 0 ? ok() : fail(new Error(`ffmpeg ${c}`)))));
    for (let f = w * per; f < Math.min(total, (w + 1) * per); f++) {
      await page.evaluate(([t, n]) => window.seek(t, n), [f / FPS, SAMPLES]);
      const frame = await page.screenshot({ type: "jpeg", quality: 97 });
      if (!ff.stdin.write(frame)) await new Promise((r) => ff.stdin.once("drain", r));
      if (++done % 300 === 0) console.log(`${done}/${total} 帧 · ${((Date.now() - started) / 1000).toFixed(0)}s`);
    }
    ff.stdin.end();
    await finished;
  }
  await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
    const page = await openPage();
    while (queue.length) await renderSegment(page, queue.shift());
  }));
  writeFileSync(join(out, "list.txt"), segments.map((s) => `file '${s}'`).join("\n"));
  const audio = join(out, "soundtrack.wav"), name = join(out, `minuteflow-voice${draft ? "-draft" : ""}.mp4`);
  await run("node", [join(here, "soundtrack.mjs"), audio]);
  await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(out, "list.txt"), "-i", audio,
    "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-t", String(DURATION), "-movflags", "+faststart", name]);
  console.log(`完成：${name}（${((Date.now() - started) / 1000).toFixed(0)}s）`);
}
await browser.close();
await server.close();
