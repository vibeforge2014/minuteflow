//
//  SpeechSignature.swift
//  MeetingAssistant
//
//  会议的「声纹指纹」：把转写片段按时间铺到等分的时间桶里，得到每段时间的说话密度。
//  会议卡片用它画迷你波形（一眼看出哪里讨论最密），会议空间用它做可拖动的回放时间轴。
//  所属层：服务层（纯计算，便于单测）。
//

import Foundation

enum SpeechSignature {
  /// 一个转写片段在时间轴上的投影。
  struct Span: Equatable {
    var start: TimeInterval
    var end: TimeInterval
    var characters: Int
  }

  /// 把片段的字数按时间重叠比例分摊到 `buckets` 个等长时间桶，再归一化到 0...1。
  /// 用平方根压缩动态范围：一两段长发言不会把其余时间压成一条直线。
  /// - Returns: 没有可用片段或时长为 0 时返回空数组（调用方画平直基线）。
  static func densities(spans: [Span], duration: TimeInterval, buckets: Int) -> [Double] {
    let total = max(duration, spans.map(\.end).max() ?? 0)
    guard buckets > 0, total > 0, !spans.isEmpty else { return [] }
    let width = total / Double(buckets)
    var values = Array(repeating: 0.0, count: buckets)
    for span in spans where span.characters > 0 {
      let start = max(0, span.start)
      // 零时长片段（导入时缺时间戳）按 1 秒计，避免整段字数丢失。
      let end = max(span.end, start + 1)
      let perSecond = Double(span.characters) / (end - start)
      let first = min(buckets - 1, Int(start / width))
      let last = min(buckets - 1, Int(end / width))
      for index in first...last {
        let bucketStart = Double(index) * width
        let overlap = min(end, bucketStart + width) - max(start, bucketStart)
        if overlap > 0 { values[index] += overlap * perSecond }
      }
    }
    guard let peak = values.max(), peak > 0 else { return [] }
    return values.map { ($0 / peak).squareRoot() }
  }

  /// 会议的说话密度（已定稿片段）。
  @MainActor
  static func densities(for meeting: MeetingRecord, buckets: Int) -> [Double] {
    let spans = meeting.transcriptSegments.map {
      Span(start: $0.startTime, end: $0.endTime, characters: $0.text.count)
    }
    return densities(spans: spans, duration: meeting.duration, buckets: buckets)
  }
}
