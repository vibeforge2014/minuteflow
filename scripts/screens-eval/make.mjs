#!/usr/bin/env node
/**
 * 生成画面评测要用的图片（eval/screens/.cache，不入库），并用应用自己的本机认字读一遍，
 * 结果写进 eval/screens/pages.json（入库）：只比较文字的评测和单元测试不用重新生成。仅 macOS。
 *
 *   npm run eval:screens:make
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recognizeImageText, screenTextAvailable } from "../../electron/services/screen-text.mjs";
import { log } from "../eval-shared.mjs";
import { layoutSlide } from "./slides.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const output = path.join(root, "eval/screens/.cache");

if (!screenTextAvailable()) throw new Error("没有本机认字组件，先运行 npm run build:screen-text（仅 macOS）。");
const { cases, asr } = JSON.parse(await readFile(path.join(root, "eval/screens/cases.json"), "utf8"));
const slides = [
  ...cases.flatMap((item) => item.pages.map((page) => [`${item.id}/${page.id}`, page.slide])),
  ...Object.entries(asr).map(([id, slide]) => [`asr/${id}`, slide])
];
await mkdir(output, { recursive: true });
const fileOf = (key) => path.join(output, `${key.replace("/", "--")}.jpg`);
const drawn = spawnSync("xcrun", ["swift", path.join(here, "draw.swift")], { input: JSON.stringify(slides.map(([key, slide]) => layoutSlide(slide, fileOf(key)))), encoding: "utf8" });
if (drawn.status !== 0) throw new Error(`画图失败：${drawn.stderr || drawn.error}`);

const rounded = (value) => Math.round(value * 10_000) / 10_000;
const recognized = {};
for (const [key] of slides) {
  recognized[key] = (await recognizeImageText(fileOf(key))).map((box) => ({ text: box.text, x: rounded(box.x), y: rounded(box.y), w: rounded(box.w), h: rounded(box.h) }));
  log(`  ${key.padEnd(28)} ${recognized[key].length} 处文字`);
}
const body = Object.entries(recognized).map(([key, boxes]) => `  ${JSON.stringify(key)}: [\n${boxes.map((box) => `    ${JSON.stringify(box)}`).join(",\n")}\n  ]`).join(",\n");
await writeFile(path.join(root, "eval/screens/pages.json"), `{\n${body}\n}\n`);
log(`图片：${path.relative(root, output)}\n文字：eval/screens/pages.json`);
process.exit(0);
