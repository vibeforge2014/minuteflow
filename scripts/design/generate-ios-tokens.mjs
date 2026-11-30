#!/usr/bin/env node
/**
 * 从桌面端 src/styles/tokens.css 生成 iOS 设计令牌（DesignTokens.generated.swift）。
 *
 * 桌面与 iOS 共用同一份色板与动效：
 *  - 颜色：tokens.css 中形如 `--name: light-dark(#浅色, #深色)` 的令牌 → 动态 UIColor，
 *    随系统外观（含 iPad 分屏、控制中心切换）实时变化；
 *  - 弹簧：generate-spring-easings.mjs 的 SPRINGS（与 SwiftUI .spring(response:dampingFraction:) 同参）。
 * 修改色板只改 tokens.css，然后运行本脚本；CI 中可加 --check 防止两端漂移。
 *
 * 用法：node scripts/design/generate-ios-tokens.mjs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SPRINGS } from "./generate-spring-easings.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const css = readFileSync(path.join(root, "src/styles/tokens.css"), "utf8");
const output = path.join(root, "ios/MeetingAssistant/MeetingAssistant/Views/DesignSystem/DesignTokens.generated.swift");

const camel = (name) => name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const hex = (value) => {
  let digits = value.replace("#", "").toLowerCase();
  if (digits.length === 3) digits = [...digits].map((c) => c + c).join("");
  return `0x${digits.toUpperCase()}`;
};

const colors = [];
for (const match of css.matchAll(/--([a-z0-9-]+):\s*light-dark\(\s*(#[0-9a-fA-F]{3,6})\s*,\s*(#[0-9a-fA-F]{3,6})\s*\)\s*;/g)) {
  const [, name, light, dark] = match;
  colors.push({ name: camel(name), css: `--${name}`, light: hex(light), dark: hex(dark) });
}
if (colors.length < 10) throw new Error(`只解析到 ${colors.length} 个颜色令牌，tokens.css 格式可能变了`);

const swift = `//
//  DesignTokens.generated.swift
//  MeetingAssistant
//
//  由 scripts/design/generate-ios-tokens.mjs 从桌面端 src/styles/tokens.css 生成，勿手改。
//  桌面、官网与 iOS 共用同一份暖色色板（含深色模式）与弹簧动效参数。
//

import SwiftUI
import UIKit

enum DesignTokens {
${colors.map(({ name, css, light, dark }) => `  /// \`${css}\`
  static let ${name} = Color(light: ${light}, dark: ${dark})`).join("\n")}
}

/// 与桌面端 --spring-* 同参的弹簧（response 秒、dampingFraction）。
enum SpringTokens {
${Object.entries(SPRINGS).map(([name, { response, damping }]) => `  static let ${name} = Animation.spring(response: ${response}, dampingFraction: ${damping})`).join("\n")}
}

extension Color {
  /// 浅色 / 深色两个 sRGB 十六进制值组成的动态颜色。
  init(light: UInt32, dark: UInt32) {
    self.init(uiColor: UIColor { traits in
      let value = traits.userInterfaceStyle == .dark ? dark : light
      return UIColor(
        red: CGFloat((value >> 16) & 0xFF) / 255,
        green: CGFloat((value >> 8) & 0xFF) / 255,
        blue: CGFloat(value & 0xFF) / 255,
        alpha: 1
      )
    })
  }
}
`;

/** 资产目录颜色（系统 tint 与启动屏底色）同样带深色外观，启动瞬间就与应用一致。 */
const assetDir = path.join(root, "ios/MeetingAssistant/MeetingAssistant/Resources/Assets.xcassets");
const assetColors = { AccentColor: "accent", LaunchBackground: "surfaceSunken" };
const component = (value, shift) => ((Number(value) >> shift) & 0xff) / 255;
const colorset = (token) => {
  const entry = colors.find((item) => item.name === token);
  const swatch = (value) => ({
    "color-space": "srgb",
    components: {
      alpha: "1.000",
      blue: component(value, 0).toFixed(3),
      green: component(value, 8).toFixed(3),
      red: component(value, 16).toFixed(3)
    }
  });
  return `${JSON.stringify({
    colors: [
      { color: swatch(entry.light), idiom: "universal" },
      { appearances: [{ appearance: "luminosity", value: "dark" }], color: swatch(entry.dark), idiom: "universal" }
    ],
    info: { author: "xcode", version: 1 }
  }, null, 2)}\n`;
};
const assetOutputs = Object.entries(assetColors).map(([asset, token]) => [path.join(assetDir, `${asset}.colorset`, "Contents.json"), colorset(token)]);

if (process.argv.includes("--check")) {
  for (const [file, content] of assetOutputs) {
    if (readFileSync(file, "utf8") !== content) {
      console.error(`${path.relative(root, file)} 与 tokens.css 不一致：请运行 node scripts/design/generate-ios-tokens.mjs`);
      process.exit(1);
    }
  }
  const current = readFileSync(output, "utf8");
  if (current !== swift) {
    console.error("iOS 设计令牌与 tokens.css 不一致：请运行 node scripts/design/generate-ios-tokens.mjs");
    process.exit(1);
  }
  console.log("iOS 设计令牌与 tokens.css 一致");
} else {
  writeFileSync(output, swift);
  for (const [file, content] of assetOutputs) writeFileSync(file, content);
  console.log(`已生成 ${path.relative(root, output)}（${colors.length} 个颜色，${Object.keys(SPRINGS).length} 个弹簧）`);
}
