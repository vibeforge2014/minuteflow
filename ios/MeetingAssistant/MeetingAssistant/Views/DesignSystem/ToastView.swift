//
//  ToastView.swift
//  MeetingAssistant
//
//  全局 Toast：从底部弹簧浮出，按时长自动收起；手指下拉跟手移动，
//  松手按位移/速度决定收起还是回弹（可交互过渡）。
//

import SwiftUI

struct ToastHost: View {
  @Environment(AppState.self) private var appState
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ZStack(alignment: .bottom) {
      if let toast = appState.toast {
        ToastCard(toast: toast) { appState.toast = nil }
          .id(toast.id)
          .transition(
            reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity)
          )
          .task(id: toast.id) {
            try? await Task.sleep(for: toast.lifetime)
            if appState.toast?.id == toast.id { appState.toast = nil }
          }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    .padding(.horizontal, 16)
    .padding(.bottom, 92)
    .animation(reduceMotion ? ContentMotion.quick : .spring(response: 0.42, dampingFraction: 0.82), value: appState.toast?.id)
    .allowsHitTesting(appState.toast != nil)
  }
}

private struct ToastCard: View {
  let toast: AppToast
  let onDismiss: () -> Void
  @State private var dragOffset: CGFloat = 0

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: toast.tone == .warning ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
        .foregroundStyle(toast.tone == .warning ? MeetingTheme.warning : MeetingTheme.success)
        .accessibilityHidden(true)
      Text(toast.message)
        .font(.subheadline)
        .lineLimit(3)
        .frame(maxWidth: .infinity, alignment: .leading)
      if let title = toast.actionTitle, let action = toast.action {
        Button(title) {
          action()
          onDismiss()
        }
        .font(.subheadline.weight(.semibold))
        .buttonStyle(.borderless)
        .tint(MeetingTheme.primary)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .frame(maxWidth: 520)
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(MeetingTheme.divider))
    .shadow(color: .black.opacity(0.12), radius: 16, y: 6)
    // 只允许向下拖；向上拖带阻尼，提示「这个方向不能走」。
    .offset(y: dragOffset > 0 ? dragOffset : dragOffset / 4)
    .gesture(
      DragGesture()
        .onChanged { dragOffset = $0.translation.height }
        .onEnded { value in
          if value.translation.height > 40 || value.predictedEndTranslation.height > 120 {
            onDismiss()
          } else {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.7)) { dragOffset = 0 }
          }
        }
    )
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isStaticText)
  }
}
