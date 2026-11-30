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
  static let quick = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.16)
  static let content = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.22)
  static let view = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.18)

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
