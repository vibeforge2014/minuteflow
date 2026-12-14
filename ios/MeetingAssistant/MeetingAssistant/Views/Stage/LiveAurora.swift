//
//  LiveAurora.swift
//  MeetingAssistant
//
//  录音舞台的光：网格渐变的中心光斑随麦克风音量起伏——房间里有人说话，光就亮起来。
//  它是麦克风正在工作的直接证据，而不是装饰；暂停时熄成余烬，减弱动态效果时静止。
//

import SwiftUI

struct LiveAurora: View {
  /// 平滑后的音量 0...1。
  let level: Double
  /// 时间（秒），驱动光斑缓慢漂移。
  let time: TimeInterval
  /// 是否在录音（暂停时光收暗）。
  let isLive: Bool
  let reduceMotion: Bool

  var body: some View {
    let energy = isLive ? min(1, level * 1.4) : 0
    let drift = reduceMotion ? 0 : 1.0
    let t = time
    let center = SIMD2<Float>(
      Float(0.5 + 0.1 * sin(t * 0.6) * drift),
      Float(0.58 + 0.06 * cos(t * 0.45) * drift - energy * 0.08)
    )
    MeshGradient(
      width: 3,
      height: 3,
      points: [
        [0, 0], [Float(0.5 + 0.08 * sin(t * 0.3) * drift), 0], [1, 0],
        [0, Float(0.48 + 0.05 * sin(t * 0.5) * drift)], center, [1, Float(0.52 + 0.05 * cos(t * 0.4) * drift)],
        [0, 1], [Float(0.5 + 0.1 * cos(t * 0.35) * drift), 1], [1, 1],
      ],
      colors: [
        Stage.ink, Stage.ink, Stage.ink,
        Stage.deep.opacity(0.8 + energy * 0.2), Stage.ember.opacity(0.32 + energy * 0.6), Stage.deep.opacity(0.7),
        Stage.ink, Stage.amber.opacity(0.18 + energy * 0.3), Stage.ink,
      ],
      smoothsColors: true
    )
    .background(Stage.ink)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: isLive)
    .accessibilityHidden(true)
  }
}

/// 录音舞台的固定色：舞台始终是暗场（像关了灯的会议室），与外观设置无关。
enum Stage {
  static let ink = Color(red: 0.07, green: 0.055, blue: 0.05)
  static let deep = Color(red: 0.26, green: 0.1, blue: 0.07)
  static let ember = Color(red: 0.91, green: 0.44, blue: 0.32)
  static let amber = Color(red: 0.86, green: 0.55, blue: 0.2)
  static let record = Color(red: 1, green: 0.27, blue: 0.23)
}
