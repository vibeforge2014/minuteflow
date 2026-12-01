//
//  DesignTokens.generated.swift
//  MeetingAssistant
//
//  由 scripts/design/generate-ios-tokens.mjs 从桌面端 src/styles/tokens.css 生成，勿手改。
//  桌面、官网与 iOS 共用同一份暖色色板（含深色模式）与弹簧动效参数。
//

import SwiftUI
import UIKit

enum DesignTokens {
  /// `--accent`
  static let accent = Color(light: 0xE76F51, dark: 0xEF7F61)
  /// `--accent-strong`
  static let accentStrong = Color(light: 0xCF5A3D, dark: 0xE2694B)
  /// `--accent-pressed`
  static let accentPressed = Color(light: 0xB84B31, dark: 0xC9583C)
  /// `--accent-soft`
  static let accentSoft = Color(light: 0xFDF2EC, dark: 0x35231D)
  /// `--accent-tint`
  static let accentTint = Color(light: 0xFBE7DD, dark: 0x452A20)
  /// `--accent-text`
  static let accentText = Color(light: 0xC2512F, dark: 0xF59B80)
  /// `--green`
  static let green = Color(light: 0x31A45B, dark: 0x4FC27A)
  /// `--green-soft`
  static let greenSoft = Color(light: 0xEDF8F0, dark: 0x1B3124)
  /// `--red`
  static let red = Color(light: 0xE54043, dark: 0xF26466)
  /// `--amber`
  static let amber = Color(light: 0xBC7B13, dark: 0xE0A540)
  /// `--ink`
  static let ink = Color(light: 0x1C1B19, dark: 0xF3EEE8)
  /// `--ink-soft`
  static let inkSoft = Color(light: 0x3A3733, dark: 0xD9D2CA)
  /// `--ink-muted`
  static let inkMuted = Color(light: 0x6E6862, dark: 0xA59C93)
  /// `--muted`
  static let muted = Color(light: 0x6E6862, dark: 0xA59C93)
  /// `--ink-faint`
  static let inkFaint = Color(light: 0x9A948C, dark: 0x78706A)
  /// `--surface`
  static let surface = Color(light: 0xFFFFFF, dark: 0x23201D)
  /// `--surface-raised`
  static let surfaceRaised = Color(light: 0xFDFCFA, dark: 0x1C1A18)
  /// `--surface-hover`
  static let surfaceHover = Color(light: 0xF5F3EF, dark: 0x2C2825)
  /// `--surface-sunken`
  static let surfaceSunken = Color(light: 0xF6F4F0, dark: 0x171513)
  /// `--sidebar`
  static let sidebar = Color(light: 0xF6F4F0, dark: 0x181614)
  /// `--line`
  static let line = Color(light: 0xE8E4DE, dark: 0x36312D)
  /// `--line-soft`
  static let lineSoft = Color(light: 0xEFEBE6, dark: 0x2B2724)
  /// `--border-strong`
  static let borderStrong = Color(light: 0xD9D3CB, dark: 0x4A433D)
}

/// 与桌面端 --spring-* 同参的弹簧（response 秒、dampingFraction）。
enum SpringTokens {
  static let snappy = Animation.spring(response: 0.32, dampingFraction: 0.86)
  static let smooth = Animation.spring(response: 0.42, dampingFraction: 1)
  static let bouncy = Animation.spring(response: 0.38, dampingFraction: 0.68)
  static let morph = Animation.spring(response: 0.5, dampingFraction: 0.78)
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
