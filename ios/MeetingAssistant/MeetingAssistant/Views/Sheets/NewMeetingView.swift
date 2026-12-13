//
//  NewMeetingView.swift
//  MeetingAssistant
//
//  新建会议表单（对齐桌面端 NewMeetingDialog）：会议模板预填标题与目标、
//  会议类型、可折叠的补充信息；「创建」或「创建并开始录音」。
//  在主题内新建的会议自动归入当前主题。
//

import SwiftData
import SwiftUI
import UIKit

struct NewMeetingView: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.modelContext) private var modelContext
  @Environment(AppState.self) private var appState
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(AppPreferences.self) private var preferences
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Query(sort: \MeetingTopic.createdAt) private var topics: [MeetingTopic]

  @State private var template: MeetingTemplate = .blank
  @State private var title = ""
  @State private var startedAt = Date()
  @State private var mode = "线下会议"
  @State private var participants = "我"
  @State private var agenda = ""
  @State private var goal = ""
  @State private var topicID: UUID?
  @State private var showsDetails = false
  @State private var isStarting = false
  @State private var startError: String?
  @Namespace private var templatePlate

  var body: some View {
    NavigationStack {
      Form {
        Section {
          templatePicker
            .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0))
            .listRowBackground(Color.clear)
        }

        Section {
          TextField(template == .blank ? "会议标题" : template.title, text: $title)
            .accessibilityLabel("会议标题")
            .accessibilityIdentifier("new-meeting-title")
          Picker("会议类型", selection: $mode) {
            Text("线下会议").tag("线下会议")
            Text("线上会议").tag("线上会议")
            Text("访谈").tag("访谈")
          }
          if !topics.isEmpty {
            Picker("主题", selection: $topicID) {
              Text("未归类").tag(UUID?.none)
              ForEach(topics) { topic in
                Label {
                  Text(topic.name)
                } icon: {
                  Image(systemName: "circle.fill").foregroundStyle(topic.color.color)
                }
                .tag(UUID?.some(topic.id))
              }
            }
          }
        }

        Section {
          DisclosureGroup("补充会议信息", isExpanded: $showsDetails.animation(motion)) {
            DatePicker("开始时间", selection: $startedAt, displayedComponents: [.date, .hourAndMinute])
            TextField("参与者", text: $participants)
              .accessibilityLabel("参与者，用顿号或逗号分隔")
            TextField("会议目标", text: $goal, axis: .vertical)
              .lineLimit(2...5)
            TextField("议程", text: $agenda, axis: .vertical)
              .lineLimit(2...6)
          }
        }
      }
      .themedList()
      .safeAreaInset(edge: .bottom) { actionBar }
      .navigationTitle("新建会议")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("创建") { create(startRecording: false) }
            .accessibilityIdentifier("create-meeting-confirm")
        }
      }
      .alert(
        "无法开始录音",
        isPresented: Binding(get: { startError != nil }, set: { if !$0 { startError = nil } })
      ) {
        Button("好", role: .cancel) { startError = nil }
      } message: {
        Text(startError ?? "")
      }
    }
    .presentationDetents([.large])
    .onAppear { topicID = appState.selectedTopicID }
  }

  private var motion: Animation {
    reduceMotion ? ContentMotion.quick : ContentMotion.content
  }

  /// 模板横排：选中底板在模板之间滑动；选择后预填目标，标题留空时用模板名。
  private var templatePicker: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(MeetingTemplate.allCases) { option in
          let selected = option == template
          Button {
            select(option)
          } label: {
            VStack(spacing: 6) {
              Image(systemName: option.systemImage)
                .font(.title3)
                .frame(height: 24)
              Text(option.title)
                .font(.caption.weight(selected ? .semibold : .regular))
            }
            .frame(width: 84, height: 72)
            .background {
              if selected {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                  .fill(MeetingTheme.primarySoft)
                  .matchedGeometryEffect(id: "template-plate", in: templatePlate)
              } else {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                  .fill(MeetingTheme.surface)
              }
            }
            .foregroundStyle(selected ? MeetingTheme.primaryStrong : .secondary)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(option.title)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
      .padding(.horizontal, 16)
    }
  }

  /// 主操作：创建并立即开始录音（大按钮，固定在底部）。
  private var actionBar: some View {
    Button {
      create(startRecording: true)
    } label: {
      HStack {
        if isStarting {
          ProgressView().tint(.white)
        } else {
          Image(systemName: "record.circle")
        }
        Text("创建并开始录音")
      }
      .font(.headline)
      .frame(maxWidth: .infinity)
      .frame(height: 50)
    }
    .buttonStyle(.borderedProminent)
    .buttonBorderShape(.roundedRectangle(radius: 14))
    .disabled(isStarting || recorder.isRecording)
    .padding(.horizontal, 16)
    .padding(.bottom, 8)
    .accessibilityIdentifier("create-and-record-button")
  }

  private func select(_ option: MeetingTemplate) {
    withAnimation(motion) {
      // 目标仍是上一个模板的预填值时才替换，避免覆盖用户手写内容。
      if goal.isEmpty || goal == template.goal { goal = option.goal }
      template = option
      if !option.goal.isEmpty { showsDetails = true }
    }
  }

  private func create(startRecording: Bool) {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let fallback = template == .blank ? MeetingQuickStart.title(at: startedAt) : template.title
    let meeting = MeetingRecord(
      title: trimmed.isEmpty ? fallback : trimmed,
      startedAt: startedAt,
      meetingMode: mode,
      participantsText: participants,
      agenda: agenda,
      goal: goal
    )
    meeting.topicID = topicID
    meeting.summaryTemplateID = template.summaryTemplate.rawValue
    modelContext.insert(meeting)
    try? modelContext.save()
    appState.selectedMeetingID = meeting.id
    guard startRecording else {
      dismiss()
      return
    }
    isStarting = true
    Task {
      defer { isStarting = false }
      do {
        try await MeetingQuickStart.startRecording(
          meeting,
          in: modelContext,
          appState: appState,
          recorder: recorder,
          preferences: preferences
        )
        dismiss()
      } catch {
        startError = error.localizedDescription
      }
    }
  }
}
