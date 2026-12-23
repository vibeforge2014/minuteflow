//
//  SettingsView.swift
//  MeetingAssistant
//
//  设置首页（对齐桌面端 SettingsDialog）：模型服务与术语表入口、通用（外观 / 纪要模板 /
//  质量 / 节奏）、说话人、存储与隐私、关于；以及设置子页与首次引导共用的预设菜单。
//

import SwiftData
import SwiftUI
import UIKit

/// 厂商预设选择行：按 国内 / 国际 / 兼容 分组，一键预填官方端点与推荐模型。
/// 设置子页与首次引导共用。
struct ModelPresetMenu: View {
  /// 该任务可选的预设列表。
  let presets: [ModelServicePreset]
  /// 预填目标：Base URL。
  @Binding var baseURL: String
  /// 预填目标：模型名。
  @Binding var model: String

  /// 与当前端点一致的预设（New API 等空端点预设不参与匹配）。
  private var matched: ModelServicePreset? {
    ModelServicePreset.exactMatch(for: baseURL, in: presets)
  }

  var body: some View {
    Menu {
      ForEach(ModelServicePreset.grouped(presets), id: \.group) { group in
        Section(group.group.rawValue) {
          ForEach(group.presets) { preset in
            Button {
              apply(preset)
            } label: {
              if preset.id == matched?.id {
                Label(preset.name, systemImage: "checkmark")
              } else {
                Text(preset.name)
              }
            }
          }
        }
      }
    } label: {
      Label(
        matched.map { "预设：\($0.name)" } ?? "选择常用服务预设",
        systemImage: "wand.and.stars"
      )
    }
    .accessibilityIdentifier("model-preset-menu")
  }

  private func apply(_ preset: ModelServicePreset) {
    if !preset.baseURL.isEmpty {
      baseURL = preset.baseURL
    }
    model = preset.model
  }
}

/// 设置页。
/// 导航位置：iPhone 为 TabView“设置”标签（无完成按钮）；iPad 经全局 sheet
/// 弹出（带“完成”按钮）。
struct SettingsView: View {
  /// 关闭弹层（仅 iPad sheet 场景使用）。
  @Environment(\.dismiss) private var dismiss
  /// 用户偏好。
  @Environment(AppPreferences.self) private var preferences
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 是否显示工具栏“完成”按钮（sheet 场景）。
  let showsDoneButton: Bool

  /// 截图驱动：UI_TESTING_INITIAL=settings-summary / settings-transcription
  /// 时把对应任务子页作为根视图直接呈现（宿主 XCUITest 不可用时的替代路径）；
  /// Release 下恒为 nil，走正常表单。
  var uitestingInitialTask: ModelServiceTask? = nil

  /// 外观分段控件的位置锚点（换算揭示动画圆心）。
  @State private var appearanceAnchor = WindowAnchor()
  /// 待确认的更严格保留期限。
  @State private var pendingRetention: RecordingRetention?

  /// 外观分段顺序：浅色 / 深色 / 跟随系统。
  private static let appearanceOrder: [AppearanceMode] = [.light, .dark, .system]

  var body: some View {
    if let uitestingInitialTask {
      TaskModelSettingsView(task: uitestingInitialTask)
    } else {
      settingsForm
    }
  }

  private var settingsForm: some View {
    Form {
      modelSection
      generalSection
      speakerSection
      storageSection
      aboutSection
    }
    .themedList()
    .contentMargins(.bottom, showsDoneButton ? 20 : 84, for: .scrollContent)
    .navigationTitle("设置")
    .toolbar {
      if showsDoneButton {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { dismiss() }
        }
      }
    }
    .confirmationDialog(
      retentionConfirmationTitle,
      isPresented: Binding(
        get: { pendingRetention != nil },
        set: { if !$0 { pendingRetention = nil } }
      ),
      titleVisibility: .visible,
      presenting: pendingRetention
    ) { retention in
      Button("改为「\(retention.label)」", role: .destructive) {
        preferences.retention = retention
        pendingRetention = nil
      }
      Button("取消", role: .cancel) { pendingRetention = nil }
    } message: { retention in
      Text(retentionConsequence(retention) + "删除的录音无法恢复。")
    }
  }

  // MARK: - 模型服务

  private var modelSection: some View {
    Section("模型服务") {
      NavigationLink {
        TaskModelSettingsView(task: .summary)
      } label: {
        settingsRow("AI 总结", subtitle: taskSummary(.summary), systemImage: "sparkles")
      }
      NavigationLink {
        TaskModelSettingsView(task: .transcription)
      } label: {
        settingsRow("转录设置", subtitle: taskSummary(.transcription), systemImage: "waveform")
      }
      NavigationLink {
        GlossarySettingsView()
      } label: {
        settingsRow("术语表", subtitle: glossarySummary, systemImage: "character.book.closed")
      }
    }
  }

  private func settingsRow(_ title: String, subtitle: String, systemImage: String) -> some View {
    Label {
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
        Text(subtitle)
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    } icon: {
      Image(systemName: systemImage)
        .foregroundStyle(MeetingTheme.primary)
    }
  }

  // MARK: - 通用

  private var generalSection: some View {
    @Bindable var preferences = preferences

    return Section("通用") {
      VStack(alignment: .leading, spacing: 10) {
        Text("外观")
        Picker("外观", selection: appearanceBinding) {
          ForEach(Self.appearanceOrder) { mode in
            Text(mode.label).tag(mode)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .background(WindowAnchorView(anchor: appearanceAnchor))
      }
      .padding(.vertical, 4)

      // 模板：菜单项带一行副标题说明归纳视角，行内只显示当前模板名。
      LabeledContent("默认纪要模板") {
        Menu {
          Picker("默认纪要模板", selection: $preferences.summaryTemplate) {
            ForEach(SummaryTemplate.allCases) { template in
              VStack(alignment: .leading) {
                Text(template.label)
                Text(template.detail)
              }
              .tag(template)
            }
          }
        } label: {
          menuValueLabel(preferences.summaryTemplate.label)
        }
        .accessibilityLabel("默认纪要模板")
        .accessibilityValue(preferences.summaryTemplate.label)
      }

      HStack(spacing: 6) {
        Text("纪要与纠错质量")
        InfoPopoverButton("纪要与纠错质量说明") {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(ProcessingQuality.allCases) { quality in
              VStack(alignment: .leading, spacing: 2) {
                Text(quality.label).fontWeight(.semibold)
                Text(quality.detail).foregroundStyle(.secondary)
              }
            }
          }
        }
        Spacer(minLength: 8)
        Picker("纪要与纠错质量", selection: $preferences.processingQuality) {
          ForEach(ProcessingQuality.allCases) { quality in
            Text(qualityTitle(quality)).tag(quality)
          }
        }
        .pickerStyle(.menu)
        .labelsHidden()
      }

      HStack(spacing: 6) {
        Text("滚动纪要间隔")
        InfoPopoverButton("滚动纪要说明", message: "录音中按此间隔更新滚动纪要；最终 AI 纪要在会后由你主动生成。")
        Spacer(minLength: 8)
        Picker("滚动纪要间隔", selection: $preferences.summaryIntervalSeconds) {
          Text("1 分钟").tag(60)
          Text("2 分钟").tag(120)
          Text("5 分钟").tag(300)
          Text("10 分钟").tag(600)
        }
        .pickerStyle(.menu)
        .labelsHidden()
      }
    }
  }

  /// 行尾菜单的当前值（与系统菜单 Picker 的外观一致）。
  private func menuValueLabel(_ text: String) -> some View {
    HStack(spacing: 4) {
      Text(text)
      Image(systemName: "chevron.up.chevron.down")
        .font(.caption2.weight(.semibold))
    }
    .foregroundStyle(MeetingTheme.primary)
  }

  private func qualityTitle(_ quality: ProcessingQuality) -> String {
    switch quality {
    case .fast: quality.label
    case .standard: "\(quality.label)（推荐）"
    case .high: "\(quality.label)（含事实核验）"
    }
  }

  /// 外观切换：从所点分段处圆形揭示新外观（减弱动态效果时淡化）。
  private var appearanceBinding: Binding<AppearanceMode> {
    Binding(
      get: { preferences.appearance },
      set: { mode in
        guard mode != preferences.appearance else { return }
        let window = appearanceAnchor.window
        if AppearanceTransition.resolvesToCurrentStyle(mode, in: window) {
          preferences.appearance = mode
          return
        }
        AppearanceTransition.perform(
          in: window,
          from: appearanceOrigin(for: mode),
          reduceMotion: reduceMotion
        ) {
          preferences.appearance = mode
        }
      }
    )
  }

  /// 被点分段的中心（窗口坐标）。
  private func appearanceOrigin(for mode: AppearanceMode) -> CGPoint? {
    guard
      let frame = appearanceAnchor.frameInWindow,
      let index = Self.appearanceOrder.firstIndex(of: mode)
    else { return nil }
    let segmentWidth = frame.width / CGFloat(Self.appearanceOrder.count)
    return CGPoint(x: frame.minX + segmentWidth * (CGFloat(index) + 0.5), y: frame.midY)
  }

  // MARK: - 说话人

  private var speakerSection: some View {
    Section {
      LabeledContent("实时录音", value: "标记为“我”")
      LabeledContent("导入录音", value: "临时 Speaker 1")
    } header: {
      HStack {
        Text("说话人")
        Spacer()
        InfoPopoverButton(
          "说话人说明",
          message: "支持手动改名和重新分配片段；不创建跨会议声纹，也不会识别真实身份。"
        )
      }
    }
  }

  // MARK: - 存储与隐私

  private var storageSection: some View {
    Section {
      Picker("保留原始录音", selection: retentionBinding) {
        ForEach(RecordingRetention.allCases) { retention in
          Text(retention.label).tag(retention)
        }
      }
      Label("会议、录音与索引默认保存在本机", systemImage: "internaldrive")
      Label("API Key 仅保存在系统钥匙串", systemImage: "key.fill")
      Label("iOS 仅录制麦克风，不捕获其他 App 的系统音频", systemImage: "iphone")
      NavigationLink {
        RemoteAIConsentView()
      } label: {
        Label("第三方 AI 授权", systemImage: "hand.raised")
      }
      .accessibilityIdentifier("remote-ai-consent")
      NavigationLink {
        RecentlyDeletedView()
      } label: {
        Label("最近删除", systemImage: "trash")
      }
    } header: {
      Text("存储与隐私")
    } footer: {
      if preferences.retention != .forever {
        Text(retentionConsequence(preferences.retention))
          .contentTransition(.opacity)
      }
    }
    .animation(reduceMotion ? nil : ContentMotion.content, value: preferences.retention)
  }

  /// 保留期限：改为更短的期限前先确认（会删除已有录音）；放宽直接生效。
  private var retentionBinding: Binding<RecordingRetention> {
    Binding(
      get: { preferences.retention },
      set: { newValue in
        if Self.keepsDays(newValue) < Self.keepsDays(preferences.retention) {
          pendingRetention = newValue
        } else {
          preferences.retention = newValue
        }
      }
    )
  }

  /// 保留天数（永久为最大值），用于判断是否更严格。
  private static func keepsDays(_ retention: RecordingRetention) -> Int {
    retention == .forever ? .max : retention.rawValue
  }

  private var retentionConfirmationTitle: String {
    pendingRetention.map { "改为「\($0.label)」？" } ?? ""
  }

  /// 保留期限的后果说明：只删原始音频，笔记、转录与纪要保留。
  private func retentionConsequence(_ retention: RecordingRetention) -> String {
    switch retention {
    case .forever:
      ""
    case .afterTranscription:
      "已转录会议的原始录音会立即删除；笔记、转录与纪要都会保留。"
    case .days7, .days30:
      "超过 \(retention.rawValue) 天的原始录音会被删除；笔记、转录与纪要都会保留。"
    }
  }

  // MARK: - 关于

  private var aboutSection: some View {
    Section("关于") {
      NavigationLink {
        ReleaseNotesView()
      } label: {
        Label("更新日志", systemImage: "doc.text")
      }
      Button {
        reopenOnboarding()
      } label: {
        Label("重新打开初始化引导", systemImage: "arrow.counterclockwise")
      }
      LabeledContent("版本", value: versionText)
    }
  }

  private var versionText: String {
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    let version = ReleaseNotes.currentVersion
    return build.isEmpty ? version : "\(version)（\(build)）"
  }

  /// 重新打开引导：iPad 先收起设置 sheet，引导以全屏覆盖层从根视图呈现。
  private func reopenOnboarding() {
    guard showsDoneButton else {
      preferences.hasCompletedOnboarding = false
      return
    }
    dismiss()
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(450))
      preferences.hasCompletedOnboarding = false
    }
  }

  // MARK: - 副标题

  /// 任务在主页副标题里的当前选择摘要。
  private func taskSummary(_ task: ModelServiceTask) -> String {
    switch task {
    case .summary:
      preferences.summaryProvider == .local ? "待配置" : "在线服务 · \(preferences.summaryModel)"
    case .transcription:
      preferences.transcriptionProvider == .appleSpeech ? "本机运行 · Apple Speech" : "在线服务 · \(preferences.transcriptionModel)"
    }
  }

  private var glossarySummary: String {
    let terms = preferences.glossary.count
    let domains = preferences.hotwordDomains.count
    switch (terms, domains) {
    case (0, 0): return "按会议内容自动匹配领域"
    case (_, 0): return "\(terms) 条术语"
    case (0, _): return "常驻 \(domains) 个领域"
    default: return "\(terms) 条术语 · 常驻 \(domains) 个领域"
    }
  }
}
