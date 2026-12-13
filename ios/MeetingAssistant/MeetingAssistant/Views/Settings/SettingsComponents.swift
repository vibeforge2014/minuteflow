//
//  SettingsComponents.swift
//  MeetingAssistant
//
//  设置页复用组件：
//  - InfoPopoverButton：info 图标 + 气泡说明（替代常驻的次要说明文字）；
//  - FlowLayout：标签自动换行排布（术语预览）；
//  - AppearanceTransition：切换外观时从所点分段处扩散的圆形揭示（减弱动态效果时改为淡化）。
//

import SwiftUI
import UIKit

// MARK: - 说明气泡

/// info 图标按钮：点按弹出气泡说明；iPhone 上同样保持气泡形态而非整页 sheet。
struct InfoPopoverButton<Content: View>: View {
  /// 读屏名称（如「纪要与纠错质量说明」）。
  let accessibilityName: String
  /// 气泡内容。
  @ViewBuilder let content: Content

  @State private var isPresented = false

  init(_ accessibilityName: String, @ViewBuilder content: () -> Content) {
    self.accessibilityName = accessibilityName
    self.content = content()
  }

  var body: some View {
    Button {
      isPresented = true
    } label: {
      Image(systemName: "info.circle")
        .font(.body)
        .foregroundStyle(.secondary)
        .contentShape(Rectangle())
    }
    .buttonStyle(.borderless)
    .accessibilityLabel(accessibilityName)
    .popover(isPresented: $isPresented) {
      content
        .font(.footnote)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(idealWidth: 300, maxWidth: 340, alignment: .leading)
        .presentationCompactAdaptation(.popover)
    }
  }
}

extension InfoPopoverButton where Content == Text {
  /// 纯文本说明。
  init(_ accessibilityName: String, message: String) {
    self.init(accessibilityName) { Text(message) }
  }
}

// MARK: - 换行布局

/// 简单的换行排布：按行从左到右排，放不下时换行。
struct FlowLayout: Layout {
  var spacing: CGFloat = 6
  var lineSpacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
    let height = rows.reduce(0) { $0 + $1.height } + lineSpacing * CGFloat(max(rows.count - 1, 0))
    let width = rows.map(\.width).max() ?? 0
    return CGSize(width: proposal.width ?? width, height: height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var y = bounds.minY
    for row in arrange(width: bounds.width, subviews: subviews) {
      var x = bounds.minX
      for index in row.indices {
        let size = subviews[index].sizeThatFits(.unspecified)
        subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
        x += size.width + spacing
      }
      y += row.height + lineSpacing
    }
  }

  private struct Row {
    var indices: [Int] = []
    var width: CGFloat = 0
    var height: CGFloat = 0
  }

  private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
    var rows: [Row] = []
    var current = Row()
    for index in subviews.indices {
      let size = subviews[index].sizeThatFits(.unspecified)
      let needed = current.indices.isEmpty ? size.width : current.width + spacing + size.width
      if needed > width, !current.indices.isEmpty {
        rows.append(current)
        current = Row()
      }
      current.width = current.indices.isEmpty ? size.width : current.width + spacing + size.width
      current.height = max(current.height, size.height)
      current.indices.append(index)
    }
    if !current.indices.isEmpty { rows.append(current) }
    return rows
  }
}

// MARK: - 外观切换过渡

/// 记录某个 SwiftUI 视图背后的 UIView，用于换算它在窗口里的位置。
final class WindowAnchor {
  fileprivate weak var view: UIView?

  /// 视图在所属窗口坐标系中的 frame（尚未上屏为 nil）。
  var frameInWindow: CGRect? {
    guard let view, let window = view.window else { return nil }
    return view.convert(view.bounds, to: window)
  }

  var window: UIWindow? { view?.window }
}

/// 把 WindowAnchor 绑定到所在视图（作为 background 放置，不参与布局与点按）。
struct WindowAnchorView: UIViewRepresentable {
  let anchor: WindowAnchor

  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.isUserInteractionEnabled = false
    view.backgroundColor = .clear
    anchor.view = view
    return view
  }

  func updateUIView(_ uiView: UIView, context: Context) {
    anchor.view = uiView
  }
}

/// 外观切换：先给窗口拍一张旧外观快照盖在最上层，切换后以所点位置为圆心把快照
/// 「挖空」扩散，新外观从手指处铺满全屏（与桌面端 applyAppearanceWithRipple 同语义）。
@MainActor
enum AppearanceTransition {
  /// 执行切换。
  /// - Parameters:
  ///   - window: 目标窗口（取不到时直接切换、不做过渡）。
  ///   - origin: 揭示圆心（窗口坐标）；nil 时退化为淡化。
  ///   - reduceMotion: 减弱动态效果时改为淡化。
  ///   - change: 真正修改外观偏好的闭包。
  static func perform(
    in window: UIWindow?,
    from origin: CGPoint?,
    reduceMotion: Bool,
    change: () -> Void
  ) {
    guard
      let window,
      let snapshot = window.snapshotView(afterScreenUpdates: false)
    else {
      change()
      return
    }
    snapshot.frame = window.bounds
    snapshot.isUserInteractionEnabled = false
    window.addSubview(snapshot)
    change()

    guard !reduceMotion, let origin else {
      UIView.animate(withDuration: 0.28, delay: 0, options: [.curveEaseInOut]) {
        snapshot.alpha = 0
      } completion: { _ in
        snapshot.removeFromSuperview()
      }
      return
    }

    let bounds = window.bounds
    let corners = [
      CGPoint(x: bounds.minX, y: bounds.minY), CGPoint(x: bounds.maxX, y: bounds.minY),
      CGPoint(x: bounds.minX, y: bounds.maxY), CGPoint(x: bounds.maxX, y: bounds.maxY),
    ]
    let maxRadius = corners.map { hypot($0.x - origin.x, $0.y - origin.y) }.max() ?? bounds.height

    func holePath(radius: CGFloat) -> CGPath {
      let path = UIBezierPath(rect: bounds)
      path.append(UIBezierPath(arcCenter: origin, radius: radius, startAngle: 0, endAngle: .pi * 2, clockwise: true))
      return path.cgPath
    }

    let mask = CAShapeLayer()
    mask.frame = bounds
    mask.fillRule = .evenOdd
    mask.path = holePath(radius: maxRadius)
    snapshot.layer.mask = mask

    // 临界阻尼弹簧：起步快、末段自然减速，不过冲。
    let animation = CASpringAnimation(keyPath: "path")
    animation.fromValue = holePath(radius: 1)
    animation.toValue = holePath(radius: maxRadius)
    animation.mass = 1
    animation.stiffness = 200
    animation.damping = 2 * sqrt(200)
    animation.duration = animation.settlingDuration

    CATransaction.begin()
    CATransaction.setCompletionBlock { snapshot.removeFromSuperview() }
    mask.add(animation, forKey: "reveal")
    CATransaction.commit()
  }

  /// 新外观与当前实际显示是否相同（相同则无需过渡）。
  static func resolvesToCurrentStyle(_ mode: AppearanceMode, in window: UIWindow?) -> Bool {
    guard let window else { return true }
    let current = window.traitCollection.userInterfaceStyle
    let target: UIUserInterfaceStyle
    switch mode {
    case .light: target = .light
    case .dark: target = .dark
    case .system: target = window.windowScene?.screen.traitCollection.userInterfaceStyle ?? current
    }
    return target == current
  }
}
