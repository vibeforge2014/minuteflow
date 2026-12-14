//
//  SignatureWaveform.swift
//  MeetingAssistant
//
//  说话密度波形：上下对称的圆头竖条。会议卡片里是静态指纹，会议空间里叠加回放进度
//  （已播放部分点亮），录音舞台里是实时滚动的音量轨迹——三处是同一种视觉对象。
//

import SwiftUI

struct SignatureWaveform: View {
  /// 0...1 的条高序列；为空时画一条平直基线（尚无转写）。
  let values: [Double]
  /// 回放进度 0...1；nil 表示不区分已播放/未播放。
  var progress: Double?
  var barWidth: CGFloat = 2.5
  var spacing: CGFloat = 2
  var tint: Color = MeetingTheme.primary
  var base: Color = .secondary.opacity(0.28)
  /// 最矮条的高度比例，保证静默段也看得见时间在流逝。
  var floor: Double = 0.08

  var body: some View {
    Canvas { context, size in
      let step = barWidth + spacing
      let count = max(1, Int((size.width + spacing) / step))
      let midY = size.height / 2
      if values.isEmpty {
        let line = Path(roundedRect: CGRect(x: 0, y: midY - 0.75, width: size.width, height: 1.5), cornerRadius: 0.75)
        context.fill(line, with: .color(base))
        return
      }
      for index in 0..<count {
        // 条数与数据桶数不同：按位置取样，最大值保留峰值（窄卡片里也不丢高峰）。
        let lower = index * values.count / count
        let upper = max(lower + 1, (index + 1) * values.count / count)
        let value = values[lower..<min(upper, values.count)].max() ?? 0
        let height = max(barWidth, CGFloat(max(floor, value)) * size.height)
        let x = CGFloat(index) * step
        let rect = CGRect(x: x, y: midY - height / 2, width: barWidth, height: height)
        let played = progress.map { Double(x + barWidth / 2) / Double(size.width) <= $0 } ?? true
        context.fill(
          Path(roundedRect: rect, cornerRadius: barWidth / 2),
          with: .color(played ? tint : base)
        )
      }
    }
    .accessibilityHidden(true)
  }
}

/// 录音中的音量轨迹：定长环形缓冲，按固定节拍采样（与渲染帧率解耦）。
/// 不是 @Observable——由 TimelineView 每帧主动读取，不触发额外的视图失效。
final class LevelTrace {
  private(set) var samples: [Double]
  /// 累计采样数（标记点据此换算在轨迹上的位置）。
  private(set) var total = 0
  private var lastSample: Date = .distantPast
  private var smoothed = 0.0
  let capacity: Int
  let interval: TimeInterval

  init(capacity: Int = 90, interval: TimeInterval = 1.0 / 12) {
    self.capacity = capacity
    self.interval = interval
    samples = Array(repeating: 0, count: capacity)
  }

  /// 每帧调用：到节拍才写入新样本；平滑后视觉上不抖动但仍跟得上说话的起伏。
  func advance(level: Float, at date: Date, running: Bool) {
    smoothed += (Double(level) - smoothed) * 0.35
    guard running, date.timeIntervalSince(lastSample) >= interval else { return }
    lastSample = date
    samples.removeFirst()
    samples.append(min(1, smoothed * 1.6))
    total += 1
  }

  /// 当前平滑音量（舞台光晕与胶囊音量条共用）。
  var level: Double { smoothed }
}
