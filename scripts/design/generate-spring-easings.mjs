#!/usr/bin/env node
/**
 * 由真实阻尼弹簧生成 CSS linear() 缓动，写进 src/styles/tokens.css 的「弹簧」区块。
 *
 * cubic-bezier 只能近似「先快后慢」，无法表达弹簧的过冲与回弹；linear() 可以用
 * 任意多个采样点逼近任意曲线。这里对标准二阶系统
 *     x'' = -k (x - 1) - c x'      （质量 m = 1，从 0 释放到目标 1）
 * 用半隐式欧拉积分，按与 SwiftUI 相同的参数化（response 响应时间、dampingFraction 阻尼比）
 * 求解，直到位移与速度都落入阈值内，得到「自然时长」，再按时长归一化采样。
 *
 * 用法：node scripts/design/generate-spring-easings.mjs [--write]
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 与 SwiftUI .spring(response:dampingFraction:) 同一套参数。 */
export const SPRINGS = {
  // 视图切换、面板进出：几乎不过冲，干脆利落
  snappy: { response: 0.32, damping: 0.86 },
  // 内容位移、标签页滑动：柔和、略带惯性
  smooth: { response: 0.42, damping: 1 },
  // 小元素形态反馈（勾选、徽标、开关）：可感知的轻微回弹
  bouncy: { response: 0.38, damping: 0.68 },
  // 录音条这类「同一对象形变」：有体积感的弹性
  morph: { response: 0.5, damping: 0.78 }
};

/**
 * @returns {{ points: number[], durationMs: number }}
 */
export function solveSpring({ response, damping }, { dt = 1 / 600, epsilon = 0.0015 } = {}) {
  const stiffness = (2 * Math.PI / response) ** 2;
  const friction = 4 * Math.PI * damping / response;
  let x = 0;
  let v = 0;
  const trace = [0];
  let settledFor = 0;
  for (let t = 0; t < 4; t += dt) {
    const a = -stiffness * (x - 1) - friction * v;
    v += a * dt;
    x += v * dt;
    trace.push(x);
    // 连续 40ms 落在阈值内才算稳定，避免过冲穿越 1 时被误判
    if (Math.abs(x - 1) < epsilon && Math.abs(v) < epsilon * 20) {
      settledFor += dt;
      if (settledFor > 0.04) break;
    } else settledFor = 0;
  }
  const durationMs = Math.round(trace.length * dt * 1000);
  return { trace, durationMs };
}

/** 等时采样后丢掉共线点，保留曲率处的细节。 */
export function toLinearEasing(trace, samples = 64) {
  const points = [];
  for (let i = 0; i <= samples; i += 1) {
    const index = Math.round(i / samples * (trace.length - 1));
    points.push([trace[index], i / samples]);
  }
  points[points.length - 1][0] = 1;
  const kept = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const [prev, cur, next] = [kept[kept.length - 1], points[i], points[i + 1]];
    const expected = prev[0] + (next[0] - prev[0]) * ((cur[1] - prev[1]) / (next[1] - prev[1]));
    if (Math.abs(expected - cur[0]) > 0.002) kept.push(cur);
  }
  kept.push(points[points.length - 1]);
  return `linear(${kept.map(([value, at], i) => {
    const v = +value.toFixed(4);
    return i === 0 || i === kept.length - 1 ? `${v}` : `${v} ${+(at * 100).toFixed(1)}%`;
  }).join(", ")})`;
}

export function springTokens() {
  return Object.entries(SPRINGS).map(([name, spec]) => {
    const { trace, durationMs } = solveSpring(spec);
    return { name, durationMs, easing: toLinearEasing(trace), spec };
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const tokens = springTokens();
  const block = [
    "  /* —— 弹簧（generate-spring-easings.mjs 生成，勿手改） —— */",
    ...tokens.flatMap(({ name, durationMs, easing, spec }) => [
      `  /* ${name}: response ${spec.response}s, dampingFraction ${spec.damping} */`,
      `  --spring-${name}: ${easing};`,
      `  --spring-${name}-duration: ${durationMs}ms;`
    ])
  ].join("\n");
  if (process.argv.includes("--write")) {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/styles/tokens.css");
    const css = readFileSync(file, "utf8");
    const start = "  /* —— 弹簧（generate-spring-easings.mjs 生成，勿手改） —— */";
    const next = css.includes(start)
      ? css.replace(new RegExp(`${start.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?(?=\\n}\\n?$)`), block)
      : css.replace(/\n}\n?$/, `\n\n${block}\n}\n`);
    writeFileSync(file, next);
    console.log(`已写入 ${file}`);
  } else {
    console.log(block);
  }
}
