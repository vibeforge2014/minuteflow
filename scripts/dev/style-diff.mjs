#!/usr/bin/env node
/**
 * 比较两次样式快照（style-snapshot.mjs 的输出）。
 * 逐状态、逐元素列出计算样式差异，并汇总「属性 旧值 → 新值」的出现次数，
 * 便于判断一次样式重构是否真的零视觉差异，或有意改动影响了哪些地方。
 *
 * 用法：node scripts/dev/style-diff.mjs <before-label> <after-label> [--limit 20] [--ignore prop,prop]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const [before, after] = process.argv.slice(2);
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const limit = Number(option("limit", "12"));
const ignore = new Set(option("ignore", "").split(",").filter(Boolean));
const base = path.resolve("artifacts", "style-snapshots");
const states = readdirSync(path.join(base, before)).filter((name) => name.endsWith(".json"));

let total = 0;
const tally = new Map();
for (const file of states) {
  const afterFile = path.join(base, after, file);
  if (!existsSync(afterFile)) { console.log(`· ${file}: 缺少对应快照`); continue; }
  const a = JSON.parse(readFileSync(path.join(base, before, file), "utf8"));
  const b = JSON.parse(readFileSync(afterFile, "utf8"));
  const lines = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!a[key]) { lines.push(`  + ${key}`); continue; }
    if (!b[key]) { lines.push(`  - ${key}`); continue; }
    const changed = Object.keys({ ...a[key], ...b[key] })
      .filter((prop) => !ignore.has(prop) && a[key][prop] !== b[key][prop]);
    if (!changed.length) continue;
    lines.push(`  ~ ${key}\n${changed.map((prop) => `      ${prop}: ${a[key][prop]} → ${b[key][prop]}`).join("\n")}`);
    for (const prop of changed) {
      const signature = `${prop}: ${a[key][prop]} → ${b[key][prop]}`;
      tally.set(signature, (tally.get(signature) ?? 0) + 1);
    }
  }
  total += lines.length;
  console.log(`${lines.length ? "✗" : "✓"} ${file.replace(".json", "")}: ${lines.length} 处差异`);
  for (const line of lines.slice(0, limit)) console.log(line);
  if (lines.length > limit) console.log(`  … 另有 ${lines.length - limit} 处`);
}
if (tally.size) {
  console.log("\n最常见的变化：");
  for (const [signature, count] of [...tally].sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${String(count).padStart(5)}×  ${signature}`);
}
console.log(`\n共 ${total} 处差异`);
process.exitCode = total ? 1 : 0;
