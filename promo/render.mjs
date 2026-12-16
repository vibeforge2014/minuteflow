// 逐帧导出宣传片：Chrome 无头逐帧 seek(t) 截图 → 多段并行 x264 编码 → 拼接并混入音轨。
//
//   node promo/render.mjs                      # 完整导出 promo/out/minuteflow-promo.mp4
//   node promo/render.mjs --stills 3,12.5,21   # 只导出这些时刻的静帧，便于检查
//   FPS=30 WORKERS=6 node promo/render.mjs     # 调整帧率与并行页数
//   PROMO_LANG=en node promo/render.mjs        # 英文版 → promo/out/minuteflow-promo-en.mp4
//
// 需要：本机 Google Chrome、ffmpeg、playwright（PLAYWRIGHT 环境变量可指向其入口）。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });

const pw = await import(process.env.PLAYWRIGHT ?? "playwright");
const { chromium } = pw.default ?? pw;

const W = 1920, H = 1080;
const FPS = Number(process.env.FPS ?? 60);
const WORKERS = Number(process.env.WORKERS ?? 4);
const LANG = process.env.PROMO_LANG === "en" ? "en" : "zh";
const suffix = LANG === "en" ? "-en" : "";
const url = pathToFileURL(join(here, "index.html")).href + "?render" + (LANG === "en" ? "&lang=en" : "");

const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL ?? "chrome",
  args: ["--force-color-profile=srgb", "--hide-scrollbars", "--allow-file-access-from-files", "--disable-web-security"]
});

async function openPage() {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => console.error("[page]", e.message));
  page.on("console", (m) => m.type() === "warning" && console.warn("[page]", m.text()));
  await page.goto(url);
  await page.evaluate(() => window.filmReady);
  return page;
}

const run = (cmd, args) =>
  new Promise((ok, fail) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
    p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${cmd} exited ${code}`))));
  });

const stillsArg = process.argv.indexOf("--stills");
if (stillsArg > 0) {
  const times = process.argv[stillsArg + 1].split(",").map(Number);
  const page = await openPage();
  const stillDir = join(outDir, "stills" + suffix);
  mkdirSync(stillDir, { recursive: true });
  for (const t of times) {
    await page.evaluate((v) => window.seek(v), t);
    const file = join(stillDir, `t${t.toFixed(2)}.png`);
    await page.screenshot({ path: file });
    console.log(file);
  }
  await browser.close();
  process.exit(0);
}

const duration = await (await openPage()).evaluate(() => window.DURATION);
const total = Math.round(duration * FPS);
const per = Math.ceil(total / WORKERS);
const segDir = join(outDir, "segments" + suffix);
mkdirSync(segDir, { recursive: true });
let done = 0;
const started = Date.now();

async function worker(w) {
  const from = w * per, to = Math.min(total, from + per);
  if (from >= to) return null;
  const seg = join(segDir, `seg${w}.mp4`);
  const page = await openPage();
  const ff = spawn("ffmpeg", [
    "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "png", "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "slow", "-crf", "15", "-tune", "film",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", seg
  ], { stdio: ["pipe", "inherit", "inherit"] });
  const finished = new Promise((ok, fail) => ff.on("exit", (c) => (c === 0 ? ok() : fail(new Error("ffmpeg " + c)))));
  for (let f = from; f < to; f++) {
    await page.evaluate((v) => window.seek(v), f / FPS);
    const buf = await page.screenshot({ type: "png" });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
    if (++done % 120 === 0) {
      const el = (Date.now() - started) / 1000;
      console.log(`${done}/${total} 帧 · ${el.toFixed(0)}s · 预计剩余 ${((el / done) * (total - done)).toFixed(0)}s`);
    }
  }
  ff.stdin.end();
  await finished;
  return seg;
}

const segs = (await Promise.all(Array.from({ length: WORKERS }, (_, w) => worker(w)))).filter(Boolean);
await browser.close();

const list = join(segDir, "list.txt");
writeFileSync(list, segs.map((s) => `file '${s}'`).join("\n"));
const audio = join(outDir, `soundtrack${suffix}.wav`);
await run("node", [join(here, "soundtrack.mjs"), audio, String(duration)]);
const final = join(outDir, `minuteflow-promo${suffix}.mp4`);
await run("ffmpeg", [
  "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-i", audio,
  "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart", final
]);
console.log(existsSync(final) ? `完成：${final}` : "导出失败");
