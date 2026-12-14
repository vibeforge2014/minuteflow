//
//  ContentMotion.swift
//  MeetingAssistant
//
//  内容变化的动效：新内容入场与系统改写的轻提示（尊重减弱动态效果）。
//

import SwiftData
import SwiftUI

/// 全端统一的内容动效节奏：无弹跳、短反馈；减少动态效果时只保留淡化。
enum ContentMotion {
  // 与桌面端同参的物理弹簧（DesignTokens.generated.swift）：状态切换用 snappy，
  // 内容增删与位移用 smooth（临界阻尼、不过冲），视图切换用 snappy。
  static let quick = SpringTokens.snappy
  static let content = SpringTokens.smooth
  static let view = SpringTokens.snappy
  /// 同一对象形变（如「开始录音」按钮展开为录音条）。
  static let morph = SpringTokens.morph

  static func insertion(reduceMotion: Bool) -> AnyTransition {
    if reduceMotion { return .opacity }
    return .modifier(
      active: ContentInsertionModifier(opacity: 0, offset: 6),
      identity: ContentInsertionModifier(opacity: 1, offset: 0)
    )
  }
}

private struct ContentInsertionModifier: ViewModifier {
  let opacity: Double
  let offset: CGFloat

  func body(content: Content) -> some View {
    content.opacity(opacity).offset(y: offset)
  }
}

/// 系统生成内容改写时用语义色轻提示，不重挂载 TextEditor 或改变焦点。
private struct ContentUpdateFeedbackModifier: ViewModifier {
  let revision: Date?
  let cornerRadius: CGFloat
  @State private var highlighted = false
  @State private var pulseID = UUID()

  func body(content: Content) -> some View {
    content
      .overlay {
        RoundedRectangle(cornerRadius: cornerRadius)
          .fill(MeetingTheme.primary.opacity(0.1))
          .opacity(highlighted ? 1 : 0)
          .allowsHitTesting(false)
      }
      .onChange(of: revision) { _, newValue in
        guard newValue != nil else { return }
        let token = UUID()
        pulseID = token
        withAnimation(ContentMotion.quick) { highlighted = true }
        Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(360))
          guard pulseID == token else { return }
          withAnimation(ContentMotion.content) { highlighted = false }
        }
      }
  }
}

extension View {
  func contentUpdateFeedback(revision: Date?, cornerRadius: CGFloat = 12) -> some View {
    modifier(ContentUpdateFeedbackModifier(revision: revision, cornerRadius: cornerRadius))
  }
}

/// 「正在改写」流光：内容保持可读，一道柔光从左向右扫过，表达这块内容正被 AI 重新整理。
/// 减少动态效果时改为轻微降低不透明度。
private struct RefiningSheenModifier: ViewModifier {
  let active: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func body(content: Content) -> some View {
    content
      .opacity(active ? (reduceMotion ? 0.6 : 0.78) : 1)
      .overlay {
        if active && !reduceMotion {
          TimelineView(.animation) { timeline in
            let period = 1.8
            let phase = timeline.date.timeIntervalSinceReferenceDate
              .truncatingRemainder(dividingBy: period) / period
            GeometryReader { proxy in
              let width = proxy.size.width
              LinearGradient(
                colors: [.clear, MeetingTheme.primary.opacity(0.14), .clear],
                startPoint: .leading,
                endPoint: .trailing
              )
              .frame(width: width * 0.45)
              .offset(x: -width * 0.45 + (width * 1.45) * phase)
            }
          }
          .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
          .allowsHitTesting(false)
          .transition(.opacity)
        }
      }
      .animation(ContentMotion.content, value: active)
      .accessibilityHint(active ? "正在整理最终纪要" : "")
  }
}

extension View {
  func refiningSheen(active: Bool) -> some View {
    modifier(RefiningSheenModifier(active: active))
  }
}
