//
//  MeetingLibraryView.swift
//  MeetingAssistant
//
//  会议库侧栏：品牌标题、新建按钮、搜索框、“收藏/最近会议”两组列表
//  与底部设置/导入操作；行支持左滑收藏与右滑软删除。
//  所属层：视图层。
//

import SwiftData
import SwiftUI

/// 会议库侧栏视图。
/// 导航位置：iPad NavigationSplitView 第一栏（sidebar）；iPhone 由 PhoneMeetingsView 替代。
struct MeetingLibraryView: View {
  /// 全局 UI 状态（选中会议、搜索词、弹层）。
  @Environment(AppState.self) private var appState
  /// SwiftData 上下文（快速开会插入新会议）。
  @Environment(\.modelContext) private var modelContext
  /// 录音协调器（快速开会直接启动录音）。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 识别语言与自动纪要间隔。
  @Environment(AppPreferences.self) private var preferences
  /// 传入的会议列表（已按开始时间倒序）。
  let meetings: [MeetingRecord]
  /// 导入按钮回调（由根视图唤起文件选择器）。
  let onImport: () -> Void
  /// 快速开会启动失败的错误文案（alert 展示）。
  @State private var quickStartError: String?
  /// 全部主题（按创建时间）。
  @Query(sort: \MeetingTopic.createdAt) private var topics: [MeetingTopic]

  var body: some View {
    @Bindable var appState = appState

    VStack(spacing: 0) {
      libraryHeader
      searchField(text: $appState.searchText)
        .padding(.horizontal, 14)
        .padding(.bottom, 10)

      TopicShelfView(topics: topics, meetings: meetings)
        .padding(.bottom, 6)

      // List(selection:) 双向绑定选中会议，驱动中栏/右栏内容。
      let snapshot = LibrarySnapshot(
        meetings: meetings,
        topicID: appState.selectedTopicID,
        query: appState.searchText
      )
      List(selection: $appState.selectedMeetingID) {
        ForEach(snapshot.groups) { group in
          Section(group.label) {
            ForEach(group.hits) { hit in
              MeetingLibraryRow(
                meeting: hit.meeting,
                query: appState.searchText,
                snippet: hit.snippet,
                topic: appState.selectedTopicID == nil ? topic(for: hit.meeting) : nil
              )
              .tag(hit.meeting.id)
              .meetingRowActions(hit.meeting, topics: topics) {
                if appState.selectedMeetingID == hit.meeting.id {
                  appState.selectedMeetingID = meetings.first { $0.id != hit.meeting.id && !$0.isDeleted }?.id
                }
              }
            }
          }
        }
      }
      .themedList()
      .listStyle(.sidebar)
      .scrollContentBackground(.hidden)
      .overlay {
        if snapshot.isEmpty {
          LibraryEmptyState(
            isSearching: snapshot.isSearching,
            query: appState.searchText,
            topicName: selectedTopic?.name,
            onClearSearch: { appState.searchText = "" }
          )
        }
      }
      .animation(ContentMotion.content, value: snapshot.groups.flatMap { $0.hits.map(\.id) })

      libraryFooter
    }
    .background(MeetingTheme.sidebar)
    .navigationTitle("会议")
    .navigationSplitViewColumnWidth(min: 230, ideal: 270, max: 330)
    .alert(
      "无法开始录音",
      isPresented: Binding(
        get: { quickStartError != nil },
        set: { if !$0 { quickStartError = nil } }
      )
    ) {
      Button("好") { quickStartError = nil }
    } message: {
      Text(quickStartError ?? "")
    }
  }

  // MARK: - 分区视图

  /// 侧栏页眉：品牌标识 + “新建会议”主按钮。
  private var libraryHeader: some View {
    VStack(spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: "waveform.badge.mic")
          .font(.title3.weight(.semibold))
          .foregroundStyle(MeetingTheme.primary)
        Text("MinuteFlow")
          .font(.headline)
        Spacer()
      }
      // 零填写快速开会：轻点即建即录；长按菜单保留「详细新建…」完整表单。
      Menu {
        Button {
          appState.presentedSheet = .newMeeting
        } label: {
          Label("详细新建…", systemImage: "square.and.pencil")
        }
      } label: {
        Label("新建会议", systemImage: "plus")
          .frame(maxWidth: .infinity)
      } primaryAction: {
        startQuickMeeting()
      }
      .menuStyle(.button)
      .buttonStyle(.borderedProminent)
      .controlSize(.large)
      .accessibilityIdentifier("new-meeting-button")
    }
    .padding(14)
  }

  /// 自定义搜索框（放大镜 + 输入框 + 清除按钮）。
  private func searchField(text: Binding<String>) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "magnifyingglass")
        .foregroundStyle(.secondary)
      TextField("搜索会议或内容", text: text)
        .textFieldStyle(.plain)
      if !text.wrappedValue.isEmpty {
        Button {
          text.wrappedValue = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(.tertiary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("清除搜索")
      }
    }
    .padding(.horizontal, 10)
    .frame(height: 38)
    .background(MeetingTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: 9))
    .overlay {
      RoundedRectangle(cornerRadius: 9)
        .stroke(MeetingTheme.divider)
    }
  }

  /// 侧栏底栏：设置入口与导入入口。
  private var libraryFooter: some View {
    HStack {
      Button {
        appState.presentedSheet = .settings
      } label: {
        Label("设置", systemImage: "gearshape")
      }
      Spacer()
      Button(action: onImport) {
        Label("导入", systemImage: "square.and.arrow.down")
      }
    }
    .buttonStyle(.plain)
    .font(.subheadline)
    .foregroundStyle(.secondary)
    .padding(16)
    .overlay(alignment: .top) {
      Divider()
    }
  }

  // MARK: - 主题辅助

  private var selectedTopic: MeetingTopic? {
    topics.first { $0.id == appState.selectedTopicID }
  }

  private func topic(for meeting: MeetingRecord) -> MeetingTopic? {
    topics.first { $0.id == meeting.topicID }
  }

  // MARK: - 快速开会

  /// 零填写创建会议并立即录音转录；选中即切到新会议，失败以 alert 呈现。
  private func startQuickMeeting() {
    Task {
      do {
        let meeting = try await MeetingQuickStart.createAndStartRecording(
          in: modelContext,
          appState: appState,
          recorder: recorder,
          preferences: preferences
        )
        // 在主题内新建的会议自动归入当前主题（与桌面端一致）。
        meeting.topicID = appState.selectedTopicID
        try? modelContext.save()
      } catch {
        quickStartError = error.localizedDescription
      }
    }
  }
}
