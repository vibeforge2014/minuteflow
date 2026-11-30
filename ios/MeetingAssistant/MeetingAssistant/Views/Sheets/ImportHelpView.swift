//
//  ImportHelpView.swift
//  MeetingAssistant
//
//  导入帮助：支持的音视频格式与转录路径说明。
//

import SwiftData
import SwiftUI
import UIKit

/// 导入说明弹层：解释导入行为并提供“选择文件”入口。
/// 导航位置：全局 sheet（.importAudio）；确认后关闭并唤起系统文件选择器。
struct ImportHelpView: View {
  /// 关闭弹层。
  @Environment(\.dismiss) private var dismiss
  /// “选择文件”回调（由根视图打开 fileImporter）。
  let onChooseFile: () -> Void

  var body: some View {
    NavigationStack {
      VStack(spacing: 22) {
        Image(systemName: "waveform.badge.plus")
          .font(.system(size: 58))
          .foregroundStyle(MeetingTheme.primary)
        Text("导入录音或视频")
          .font(.title2.bold())
        Text("支持系统文件选择器中的常见音频与视频格式。导入后会复制到本地并进入同一套转录和纪要流程。")
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
        Button("选择文件", action: onChooseFile)
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
        Spacer()
      }
      .padding(28)
      .navigationTitle("导入")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium])
  }
}

// MARK: - 系统分享桥接
