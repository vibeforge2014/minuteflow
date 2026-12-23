//
//  AppRootView.swift
//  MeetingAssistant
//
//  应用根视图：按 horizontalSizeClass 在 iPad 分栏与 iPhone 会议流之间切换，
//  并集中挂载录音舞台、全局 sheet、文件导入、导入进度、错误 alert、
//  首次引导 fullScreenCover、演示数据播种与自动纪要刷新。
//  所属层：视图层（导航根）。
//

import SwiftData
import SwiftUI
import UniformTypeIdentifiers

/// 根视图：负责自适应布局分流与全局弹层/导入/引导装配。
/// 导航位置：WindowGroup 的最外层视图；iPad 与 iPhone 布局在此分流。
struct AppRootView: View {
  // MARK: - 环境与数据

  /// 水平尺寸类别：regular 走 iPad 分栏，compact 走 iPhone 会议流。
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  /// SwiftData 上下文（播种、导入、纪要保存）。
  @Environment(\.modelContext) private var modelContext
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// 全局 UI 状态。
  @Environment(AppState.self) private var appState
  /// 录音协调器（监听自动纪要节拍）。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 用户偏好（引导标记、导入转录参数）。
  @Environment(AppPreferences.self) private var preferences
  /// 导入协调器（进度与错误）。
  @Environment(AudioImportCoordinator.self) private var importCoordinator
  /// 全部会议（按开始时间倒序）。
  @Query(sort: \MeetingRecord.startedAt, order: .reverse)
  private var meetings: [MeetingRecord]

  /// 是否弹出系统文件选择器（音频导入）。
  @State private var isFileImporterPresented = false
  /// 播种失败文案（alert 展示）。
  @State private var seedError: String?
  /// 已暂存、等待确认导入的文件。
  @State private var stagedImport: StagedImport?
  /// 每场会议上次自动纪要时的实时文本长度。
  @State private var autoSummaryLiveLength: [UUID: Int] = [:]
  /// 已提示过「需要同意」的录音会议。
  @State private var consentHintShown: Set<UUID> = []

  // MARK: - 视图内容

  var body: some View {
    // 供 sheet/alert 等使用 $appState 绑定（@Observable 手动绑定模式）。
    @Bindable var appState = appState

    Group {
      // 尺寸类别分流：iPad 分栏 / iPhone 会议流。
      if horizontalSizeClass == .regular {
        TabletWorkspaceView(
          meetings: activeMeetings,
          onImport: { isFileImporterPresented = true }
        )
      } else {
        PhoneWorkspaceView(
          meetings: activeMeetings,
          onImport: { isFileImporterPresented = true }
        )
      }
    }
    .tint(MeetingTheme.primary)
    .background(MeetingTheme.canvas)
    // 全局 sheet 分发：新建会议 / 设置 / 导入帮助。
    .sheet(item: $appState.presentedSheet) { sheet in
      switch sheet {
      case .newMeeting:
        NewMeetingView()
      case .settings:
        NavigationStack {
          SettingsView(
            showsDoneButton: true,
            uitestingInitialTask: Self.uitestingSettingsTask
          )
        }
      case .releaseNotes:
        NavigationStack { ReleaseNotesView(showsDoneButton: true) }
      case .importAudio:
        ImportHelpView {
          appState.presentedSheet = nil
          isFileImporterPresented = true
        }
      }
    }
    // 系统文件选择器：选中音频后交给导入协调器处理。
    .fileImporter(
      isPresented: $isFileImporterPresented,
      allowedContentTypes: [.audio, .movie],
      allowsMultipleSelection: false
    ) { result in
      switch result {
      case .success(let urls):
        guard let url = urls.first else { return }
        do {
          stagedImport = try importCoordinator.stage(url)
        } catch {
          importCoordinator.errorMessage = error.localizedDescription
        }
      case .failure(let error):
        importCoordinator.errorMessage = error.localizedDescription
      }
    }
    // 选中文件后确认标题与处理选项，再在后台导入。
    .sheet(item: $stagedImport) { staged in
      ImportOptionsView(
        staged: staged,
        onConfirm: { options in runImport(staged, options: options) },
        onCancel: { importCoordinator.discard(staged) }
      )
    }
    // 导入在后台进行：顶部进度胶囊不阻挡继续浏览与编辑。
    .overlay(alignment: .top) {
      if importCoordinator.isImporting {
        ImportProgressOverlay(text: importCoordinator.progressText)
          .padding(.top, 6)
          .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
      }
    }
    .animation(reduceMotion ? ContentMotion.quick : ContentMotion.content, value: importCoordinator.isImporting)
    // 录音舞台：从录音球展开、收成顶部胶囊，跨越所有导航层级。
    .overlay { RecordingStageHost() }
    // 全局 Toast（底部浮出，可下滑收起）。
    .overlay { ToastHost() }
    // 导入失败提示。
    .alert(
      "无法导入",
      isPresented: Binding(
        get: { importCoordinator.errorMessage != nil },
        set: { if !$0 { importCoordinator.errorMessage = nil } }
      )
    ) {
      Button("好") { importCoordinator.errorMessage = nil }
    } message: {
      Text(importCoordinator.errorMessage ?? "")
    }
    // 本地数据（播种）错误提示。
    .alert(
      "本地数据错误",
      isPresented: Binding(
        get: { seedError != nil },
        set: { if !$0 { seedError = nil } }
      )
    ) {
      Button("好") { seedError = nil }
    } message: {
      Text(seedError ?? "")
    }
    // 首次启动引导（完成后写入偏好，不再弹出）。
    .fullScreenCover(
      isPresented: Binding(
        get: { !preferences.hasCompletedOnboarding },
        set: { if !$0 { preferences.hasCompletedOnboarding = true } }
      )
    ) {
      OnboardingView()
    }
    // 首启播种演示数据并默认选中最近一场会议。
    .task {
      runLaunchMaintenance()
      do {
        try DemoDataSeeder.seedIfNeeded(modelContext: modelContext)
        if appState.selectedMeetingID == nil {
          appState.selectedMeetingID = activeMeetings.first?.id
        }
      } catch {
        seedError = error.localizedDescription
      }
      applyUITestingInitialRoute()
    }
    // 会议列表变化时保持默认选中不为空。
    .onChange(of: meetings.map(\.id)) { _, _ in
      if appState.selectedMeetingID == nil {
        appState.selectedMeetingID = activeMeetings.first?.id
      }
    }
    // 收紧录音保留期限后立即清理过期音频（不必等到下次启动）。
    .onChange(of: preferences.retention) { _, _ in
      let report = LaunchMaintenance.run(
        modelContext: modelContext,
        preferences: preferences,
        activeRecordingMeetingID: recorder.activeMeetingID
      )
      if report.prunedRecordings > 0 {
        appState.showToast("已清理 \(report.prunedRecordings) 份过期录音，笔记与转写均保留")
      }
    }
    // 录音到达自动纪要间隔时刷新当前会议纪要。
    .onChange(of: recorder.summaryTick) { _, _ in
      guard let meeting = activeRecordingMeeting else { return }
      Task { await refreshSummary(for: meeting) }
    }
  }

  // MARK: - 私有辅助

  /// 后台导入：完成后提示并可一键打开；纪要失败单独提示（转写已保存）。
  private func runImport(_ staged: StagedImport, options: ImportOptions) {
    Task {
      var options = options
      do {
        // 开始前一次问清，避免转写到一半才弹窗；不同意发送文字时只转写、不生成纪要。
        if preferences.transcriptionProvider == .remoteWhisper {
          try await RemoteAIConsent.shared.require(.audio, baseURL: preferences.transcriptionBaseURL)
        }
        if options.autoSummarize && preferences.summaryProvider == .openAICompatible {
          do {
            try await RemoteAIConsent.shared.require(.text, baseURL: preferences.summaryBaseURL)
          } catch is RemoteAIConsentError {
            options.autoSummarize = false
          }
        }
      } catch {
        importCoordinator.discard(staged)
        importCoordinator.errorMessage = error.localizedDescription
        return
      }
      do {
        let meeting = try await importCoordinator.importStaged(
          staged,
          options: options,
          preferences: preferences,
          modelContext: modelContext
        )
        let meetingID = meeting.id
        if let failure = importCoordinator.summaryFailure {
          importCoordinator.summaryFailure = nil
          appState.showToast("「\(meeting.title)」已转写，纪要生成失败：\(failure)", tone: .warning)
        } else {
          let ready = meeting.lastSummaryAt != nil ? "转写与纪要已就绪" : "转写已就绪"
          appState.showToast("「\(meeting.title)」的\(ready)", actionTitle: "打开") {
            appState.selectedMeetingID = meetingID
          }
        }
        if horizontalSizeClass == .regular { appState.selectedMeetingID = meetingID }
      } catch {
        importCoordinator.errorMessage = error.localizedDescription
      }
    }
  }

  /// 启动维护：中断恢复与录音保留期清理；升级后首次启动提示查看更新内容。
  private func runLaunchMaintenance() {
    let report = LaunchMaintenance.run(
      modelContext: modelContext,
      preferences: preferences,
      activeRecordingMeetingID: recorder.activeMeetingID
    )
    if let first = report.interruptedTitles.first {
      appState.showToast(
        report.interruptedTitles.count == 1
          ? "「\(first)」的录音意外中断，已保存的音频和转写都还在。"
          : "\(report.interruptedTitles.count) 场会议的录音意外中断，已保存的内容都还在。",
        tone: .warning
      )
      return
    }
    let version = ReleaseNotes.currentVersion
    if preferences.hasCompletedOnboarding, !version.isEmpty, preferences.lastSeenVersion != version {
      let isUpgrade = !preferences.lastSeenVersion.isEmpty
      preferences.lastSeenVersion = version
      if isUpgrade, ReleaseNotes.current != nil {
        appState.showToast("已更新至 \(version)", actionTitle: "查看更新内容") {
          appState.presentedSheet = .releaseNotes
        }
      }
    }
  }

  /// 过滤掉软删除会议后的列表。
  private var activeMeetings: [MeetingRecord] {
    meetings.filter { !$0.isDeleted }
  }

  /// 当前正在录音的会议对象（若存在）。
  private var activeRecordingMeeting: MeetingRecord? {
    guard let id = recorder.activeMeetingID else { return nil }
    return meetings.first { $0.id == id }
  }

  /// 截图驱动：UI_TESTING_INITIAL=settings* 时直接打开设置；
  /// =chat 时预置一个在线总结模型，让 AI 问答以「已配置」形态呈现（模型胶囊可见）。
  /// Release 下 initialRoute 恒为 nil，本函数为空操作。
  private func applyUITestingInitialRoute() {
    UITestingLauncher.seedScreenshotTopics(in: modelContext)
    guard let route = UITestingLauncher.initialRoute else { return }
    if route.rawValue.hasPrefix("settings") {
      appState.presentedSheet = .settings
    }
    if route == .chat {
      preferences.summaryProvider = .openAICompatible
      preferences.summaryModel = "deepseek-chat"
    }
  }

  /// 截图驱动：UI_TESTING_INITIAL=settings-summary / settings-transcription
  /// 映射到设置 sheet 的初始任务子页（Release 下恒为 nil）。
  private static var uitestingSettingsTask: ModelServiceTask? {
    switch UITestingLauncher.initialRoute {
    case .settingsSummary: .summary
    case .settingsTranscription: .transcription
    default: nil
    }
  }

  /// 录音中按间隔滚动更新纪要（快速档）；新增内容不足时跳过，避免反复请求同样的内容。
  /// - 副作用：修改 meeting 字段并保存 SwiftData；发起网络调用。
  private func refreshSummary(for meeting: MeetingRecord) async {
    guard preferences.summaryProvider == .openAICompatible else { return }
    let liveLength = recorder.liveTranscript.count
    let previous = autoSummaryLiveLength[meeting.id] ?? 0
    let newSegments = meeting.transcriptSegments.count - meeting.summarySourceSegmentCount
    // 与桌面端一致：约 30 秒新语音（按 80 字估算）或 4 段新定稿才触发。
    guard liveLength - previous >= 80 || newSegments >= 4 else { return }
    // 录音中不弹窗打断：给一条可点的提示，每场会议一次；结束录音后生成终稿时会正式询问。
    guard RemoteAIConsent.shared.isGranted(.text, baseURL: preferences.summaryBaseURL) else {
      if consentHintShown.insert(meeting.id).inserted {
        appState.showToast("自动纪要需要你同意发送会议内容", actionTitle: "查看") {
          Task { try? await RemoteAIConsent.shared.require(.text, baseURL: preferences.summaryBaseURL) }
        }
      }
      return
    }
    autoSummaryLiveLength[meeting.id] = liveLength
    do {
      let template = meeting.summaryTemplateID.isEmpty
        ? preferences.summaryTemplate : SummaryTemplate.byID(meeting.summaryTemplateID)
      let request = SummaryRequest.from(
        meeting: meeting,
        liveTail: recorder.liveTranscript,
        template: template,
        quality: .fast,
        preferences: preferences
      )
      let outcome = try await SummaryPipeline.run(request, preferences: preferences)
      withAnimation(ContentMotion.content) {
        meeting.apply(outcome: outcome, template: template, quality: .fast)
      }
      try modelContext.save()
    } catch {
      appState.showToast("自动纪要稍后重试：\(error.localizedDescription)", tone: .warning)
    }
  }
}

/// 后台导入进度胶囊（顶部浮出，不遮挡内容）。
private struct ImportProgressOverlay: View {
  let text: String

  var body: some View {
    HStack(spacing: 10) {
      ProgressView().controlSize(.small)
      Text(text)
        .font(.subheadline.weight(.medium))
        .lineLimit(1)
        .contentTransition(.opacity)
        .animation(ContentMotion.quick, value: text)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .background(.regularMaterial, in: Capsule())
    .overlay(Capsule().stroke(MeetingTheme.divider))
    .shadow(color: .black.opacity(0.1), radius: 10, y: 4)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(text)
  }
}

// iPad 布局预览（内存数据库 + 全套环境对象）。
#Preview("iPad") {
  AppRootView()
    .environment(AppState())
    .environment(RecordingCoordinator())
    .environment(AppPreferences())
    .environment(AudioImportCoordinator())
    .modelContainer(
      for: [
        MeetingRecord.self,
        TranscriptSegmentRecord.self,
        ActionItemRecord.self,
        MeetingTopic.self,
      ], inMemory: true)
}
