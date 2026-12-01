//
//  NewMeetingView.swift
//  MeetingAssistant
//
//  新建会议表单：标题、模板与模式，可一键开始录音。
//

import SwiftData
import SwiftUI
import UIKit

/// 新建会议表单：标题、开始时间、类型、参与者、会议目标与议程。
/// 导航位置：全局 sheet（AppState.presentedSheet = .newMeeting）。
struct NewMeetingView: View {
  /// 关闭弹层。
  @Environment(\.dismiss) private var dismiss
  /// SwiftData 上下文（插入新会议）。
  @Environment(\.modelContext) private var modelContext
  /// 全局 UI 状态（创建后选中并关闭）。
  @Environment(AppState.self) private var appState

  /// 会议标题输入。
  @State private var title = ""
  /// 开始时间选择。
  @State private var startedAt = Date()
  /// 会议类型（线上/线下/访谈）。
  @State private var mode = "线上会议"
  /// 参与者输入（逗号分隔）。
  @State private var participants = ""
  /// 议程输入。
  @State private var agenda = ""
  /// 会议目标输入。
  @State private var goal = ""

  var body: some View {
    NavigationStack {
      Form {
        Section("基本信息") {
          // 标题可留空：创建时回退为自动命名（快速会议 M月d日 HH:mm），与桌面端一致。
          TextField("会议标题", text: $title)
            .accessibilityIdentifier("new-meeting-title")
          DatePicker(
            "开始时间",
            selection: $startedAt,
            displayedComponents: [.date, .hourAndMinute]
          )
          Picker("会议类型", selection: $mode) {
            Text("线上会议").tag("线上会议")
            Text("线下会议").tag("线下会议")
            Text("访谈").tag("访谈")
          }
        }

        Section("参与者") {
          TextField("姓名之间用逗号分隔", text: $participants)
        }

        Section("会议目标") {
          TextField(
            "这次会议希望解决什么？",
            text: $goal,
            axis: .vertical
          )
          .lineLimit(3...6)
        }

        Section("议程") {
          TextField(
            "列出需要讨论的主题",
            text: $agenda,
            axis: .vertical
          )
          .lineLimit(3...8)
        }

        // 本地优先提示：内容默认仅保存在本机。
        Section {
          Label(
            "录音和会议内容默认只保存在本机",
            systemImage: "lock.shield"
          )
          .font(.footnote)
          .foregroundStyle(.secondary)
        }
      }
      .themedList()
      .navigationTitle("新建会议")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          // 空表单也可直接创建：全部字段都有默认值，不再强制填写。
          Button("创建") { createMeeting() }
            .accessibilityIdentifier("create-meeting-confirm")
        }
      }
    }
    .presentationDetents([.large])
  }

  // MARK: - 私有方法

  /// 创建并保存会议，选中后关闭表单。
  /// - 副作用：插入 SwiftData 并保存；更新 appState.selectedMeetingID。
  private func createMeeting() {
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let meeting = MeetingRecord(
      title: trimmedTitle.isEmpty ? MeetingQuickStart.title(at: startedAt) : trimmedTitle,
      startedAt: startedAt,
      meetingMode: mode,
      participantsText: participants,
      agenda: agenda,
      goal: goal
    )
    modelContext.insert(meeting)
    try? modelContext.save()
    appState.selectedMeetingID = meeting.id
    dismiss()
  }
}

// MARK: - 设置
