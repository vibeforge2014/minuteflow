//
//  Workspaces.swift
//  MeetingAssistant
//
//  两种外壳：iPhone 是单一的会议流（没有标签栏，录音球是唯一的主操作），
//  会议卡片放大成会议空间；iPad 是会议流 + 会议空间的分栏。
//  录音舞台与 Toast 挂在根视图上，跨越两种外壳。
//

import SwiftUI

struct PhoneWorkspaceView: View {
  @Environment(AppState.self) private var appState
  let meetings: [MeetingRecord]
  let onImport: () -> Void
  @State private var searchText = ""
  @Namespace private var zoom

  var body: some View {
    @Bindable var appState = appState

    NavigationStack(path: $appState.phonePath) {
      MeetingStreamList(meetings: meetings, searchText: $searchText, zoom: zoom) { meeting in
        appState.selectedMeetingID = meeting.id
        appState.phonePath.append(meeting.id)
      }
      .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索标题、纪要、笔记或转录")
      .navigationTitle("MinuteFlow")
      .toolbar { LibraryToolbar(meetings: meetings) }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        CaptureCluster(onImport: onImport)
          .padding(.bottom, 4)
          .background {
            // 列表从操作簇下方淡出，而不是被一条硬边切断。
            LinearGradient(
              colors: [MeetingTheme.canvas.opacity(0), MeetingTheme.canvas],
              startPoint: .top, endPoint: .center
            )
            .ignoresSafeArea()
            .allowsHitTesting(false)
          }
      }
      .navigationDestination(for: UUID.self) { id in
        if let meeting = meetings.first(where: { $0.id == id }) {
          MeetingSpaceView(meeting: meeting)
            .navigationTransition(.zoom(sourceID: id, in: zoom))
        }
      }
      // 截图驱动：UI_TESTING_INITIAL=minutes/transcript/chat 时直接进入第一场会议（Release 下为空操作）。
      .task {
        guard let route = UITestingLauncher.initialRoute,
          ["minutes", "transcript", "chat"].contains(route.rawValue)
        else { return }
        for _ in 0..<50 where meetings.isEmpty {
          try? await Task.sleep(for: .milliseconds(100))
        }
        if let first = meetings.first { appState.open(meetingID: first.id) }
      }
    }
  }
}

struct TabletWorkspaceView: View {
  @Environment(AppState.self) private var appState
  @Environment(MeetingPlayer.self) private var player
  let meetings: [MeetingRecord]
  let onImport: () -> Void
  @State private var searchText = ""
  @State private var columnVisibility: NavigationSplitViewVisibility = .all

  var body: some View {
    NavigationSplitView(columnVisibility: $columnVisibility) {
      MeetingStreamList(meetings: meetings, searchText: $searchText, highlightsSelection: true) { meeting in
        withAnimation(ContentMotion.view) { appState.selectedMeetingID = meeting.id }
      }
      .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索标题、纪要、笔记或转录")
      .navigationTitle("MinuteFlow")
      .toolbar { LibraryToolbar(meetings: meetings) }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        CaptureCluster(onImport: onImport)
          .padding(.vertical, 8)
          .background(.bar)
      }
      .navigationSplitViewColumnWidth(min: 320, ideal: 370, max: 440)
    } detail: {
      NavigationStack {
        if let meeting = selectedMeeting {
          MeetingSpaceView(meeting: meeting)
            .id(meeting.id)
            .transition(.opacity)
        } else {
          ContentUnavailableView("选择一场会议", systemImage: "waveform")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MeetingTheme.canvas)
        }
      }
    }
    .navigationSplitViewStyle(.balanced)
    .onChange(of: appState.selectedMeetingID) { _, _ in
      if let meeting = selectedMeeting { player.attach(meeting: meeting) } else { player.detach() }
    }
  }

  private var selectedMeeting: MeetingRecord? {
    guard let id = appState.selectedMeetingID else { return nil }
    return meetings.first { $0.id == id }
  }
}

/// 会议库右上角：全部行动项、设置。
private struct LibraryToolbar: ToolbarContent {
  @Environment(AppState.self) private var appState
  let meetings: [MeetingRecord]

  var body: some ToolbarContent {
    ToolbarItemGroup(placement: .primaryAction) {
      NavigationLink {
        ActionItemsOverviewView(meetings: meetings)
      } label: {
        Label("全部行动项", systemImage: "checklist")
      }
      .accessibilityIdentifier("all-actions-button")

      Button {
        appState.presentedSheet = .settings
      } label: {
        Label("设置", systemImage: "gearshape")
      }
      .accessibilityIdentifier("settings-button")
    }
  }
}
