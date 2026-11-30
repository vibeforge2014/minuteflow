//
//  ShareSheet.swift
//  MeetingAssistant
//
//  系统分享面板的 UIKit 桥接。
//

import SwiftData
import SwiftUI
import UIKit

/// UIActivityViewController 的 SwiftUI 桥接（会议导出分享用）。
struct ShareSheet: UIViewControllerRepresentable {
  /// 待分享的内容（导出文件 URL 等）。
  let items: [Any]

  /// 创建系统分享视图控制器。
  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: items, applicationActivities: nil)
  }

  /// SwiftUI 占位更新（无需处理）。
  func updateUIViewController(
    _ uiViewController: UIActivityViewController,
    context: Context
  ) {}
}
