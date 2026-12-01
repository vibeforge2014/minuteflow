#!/usr/bin/env node
/**
 * 把样式表里残留的字面色值包成 light-dark(原值, 深色值)。
 * 浅色主题下计算值与原来逐字节一致（style-snapshot 可验证零差异），
 * 深色主题下使用 dark-palette.mjs 按用途推导的深色值。
 *
 * 幂等：已经在 light-dark() 里的色值跳过。打印样式与遮罩（mask-image）不处理。
 * 用法：node scripts/design/apply-dark-palette.mjs src/styles/app.css
 */
import { readFileSync, writeFileSync } from "node:fs";
import postcss from "postcss";
import { darkVariant, roleForProperty } from "./dark-palette.mjs";

const file = process.argv[2];
const root = postcss.parse(readFileSync(file, "utf8"), { from: file });
const COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\([^()]*\)|\bwhite\b|\bblack\b/g;
let wrapped = 0;
let kept = 0;

const inPrint = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule" && parent.name === "media" && /\bprint\b/.test(parent.params)) return true;
  }
  return false;
};

root.walkDecls((decl) => {
  if (/mask/.test(decl.prop) || inPrint(decl) || decl.value.includes("light-dark(")) return;
  const role = decl.prop.startsWith("--")
    ? (/shadow|glow/.test(decl.prop) ? "shadow" : /ink|text|fg|color/.test(decl.prop) ? "ink" : "surface")
    : roleForProperty(decl.prop);
  const next = decl.value.replace(COLOR, (literal, offset, whole) => {
    // 跳过 url(...) 与选择器式的关键字误匹配（如 class 名里的 white）
    const before = whole.slice(0, offset);
    if (/url\([^)]*$/.test(before) || /[-\w]$/.test(before) && /^(white|black)/.test(literal)) return literal;
    const dark = darkVariant(literal, role);
    if (!dark) { kept++; return literal; }
    wrapped++;
    return `light-dark(${literal}, ${dark})`;
  });
  decl.value = next;
});

writeFileSync(file, root.toString());
console.log(`${file}: 包装 ${wrapped} 处色值，保留 ${kept} 处（白色高光/白字/浅色光晕）`);
