//
//  TaskModelSettingsView.swift
//  MeetingAssistant
//
//  单个任务（AI 总结或语音转录）的服务选择、凭据与连接测试。
//

import SwiftData
import SwiftUI
import UIKit

/// 模型任务种类：决定子页的文案、偏好字段与预设列表。
enum ModelServiceTask {
  case summary
  case transcription

  /// 页面标题。
  var title: String {
    switch self {
    case .summary: "AI 总结"
    case .transcription: "转录设置"
    }
  }

  /// 结果导向的用户收益描述（先讲结果，再讲 Provider 细节）。
  var outcomeDescription: String {
    switch self {
    case .summary:
      "录音中和会后把语音整理成结构化纪要：关键点、决策、风险与行动项。选择常用服务预设后，通常只需再填 API Key。"
    case .transcription:
      "把语音变成带时间戳的文字。本机运行使用系统语音识别，免费且即时；在线服务支持远程 Whisper，适合导入音频的整段转写。"
    }
  }
}

/// 任务模型设置子页：本机/在线二选一 → 预设与字段 → 保存密钥与测试连接。
/// 导航位置：设置主页 NavigationLink push 进入。
struct TaskModelSettingsView: View {
  /// 目标任务。
  let task: ModelServiceTask
  /// 用户偏好（表单直接绑定）。
  @Environment(AppPreferences.self) private var preferences

  /// API Key 输入（仅点击保存时写入 Keychain）。
  @State private var apiKey = ""
  /// 保存/测试结果文案（alert 展示）。
  @State private var statusMessage: String?
  /// 是否正在测试连接。
  @State private var isTestingConnection = false
  /// 已拉取的模型列表（Base URL 变化即失效）。
  @State private var modelList: [String]?
  /// 是否正在拉取模型列表。
  @State private var isFetchingModels = false
  /// 拉取模型列表失败的提示（行内展示）。
  @State private var modelListError: String?
  /// 是否展示模型选择 sheet。
  @State private var isModelListPresented = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 该任务当前是否走在线服务。
  private var isOnline: Bool {
    switch task {
    case .summary: true
    case .transcription: preferences.transcriptionProvider == .remoteWhisper
    }
  }

  /// 该任务对应的预设列表。
  private var presets: [ModelServicePreset] {
    switch task {
    case .summary: ModelServicePreset.summaryPresets
    case .transcription: ModelServicePreset.transcriptionPresets
    }
  }

  /// 当前 Base URL 与模型（读写的便捷绑定目标由 switch 决定）。
  private var keychainAccount: String {
    switch task {
    case .summary: KeychainService.summaryAPIKeyAccount
    case .transcription: KeychainService.transcriptionAPIKeyAccount
    }
  }

  var body: some View {
    @Bindable var preferences = preferences

    Form {
      // 运行位置：结果导向二选一，不先暴露协议细节（任务说明收进导航栏 info 气泡）。
      if task == .transcription {
        Section {
          Picker("运行位置", selection: runLocationBinding) {
            Text("在本机运行").tag(false)
            Text("使用在线服务").tag(true)
          }
          .pickerStyle(.segmented)
          Picker("主要语言", selection: $preferences.language) {
            Text("中文（简体）").tag("zh-CN")
            Text("English").tag("en-US")
            Text("日本語").tag("ja-JP")
          }
        }
      }

      if isOnline {
        // 常用预设：一键预填官方端点与推荐模型。
        Section {
          ModelPresetMenu(presets: presets, baseURL: baseURLBinding, model: modelBinding)
          TextField("Base URL", text: baseURLBinding, prompt: Text("https://example.com/v1"))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
          if let suggestion = urlSuggestion {
            presetSuggestionRow(suggestion)
              .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
          }
          modelField
          if let retirement {
            retirementRow(retirement)
              .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
          }
          if let modelListError {
            Label(modelListError, systemImage: "exclamationmark.circle")
              .font(.footnote)
              .foregroundStyle(MeetingTheme.warning)
              .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
          }
          SecureField("API Key", text: $apiKey)
            .textContentType(.password)

          HStack {
            Button("保存密钥") {
              Task { await saveKeyAndAskConsent() }
            }
            .buttonStyle(.borderless)
            .disabled(apiKey.isEmpty)
            Spacer()
            Button {
              Task { await testConnection() }
            } label: {
              if isTestingConnection {
                ProgressView()
              } else {
                Text("测试连接")
              }
            }
            .buttonStyle(.borderless)
            .disabled(isTestingConnection)
          }
        } header: {
          Text("在线服务")
        } footer: {
          Text(footerText)
        }

        // 视觉纪要开关只属于 AI 总结任务。
        if task == .summary {
          Section {
            Toggle("启用视觉纪要", isOn: $preferences.visualSummaryEnabled)
            if preferences.visualSummaryEnabled {
              LabeledContent(
                "视觉结构验证",
                value: preferences.visualSummaryIsVerified ? "已通过" : "请测试连接"
              )
              .foregroundStyle(preferences.visualSummaryIsVerified ? MeetingTheme.success : .secondary)
            }
          } header: {
            Text("视觉纪要")
          } footer: {
            Text("需显式开启并通过真实结构验证；生成视觉版时只发送已保存的普通纪要和必要会议元信息。")
          }
        }
      } else {
        Section {
          Text(localOnlyDescription)
            .font(.footnote)
            .foregroundStyle(.secondary)
        } header: {
          Text("本机运行")
        }
      }
    }
    .themedList()
    .animation(reduceMotion ? nil : ContentMotion.content, value: urlSuggestion?.id)
    .animation(reduceMotion ? nil : ContentMotion.content, value: retirement)
    .animation(reduceMotion ? nil : ContentMotion.content, value: modelListError)
    .navigationTitle(task.title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        InfoPopoverButton("\(task.title)说明", message: task.outcomeDescription)
      }
    }
    // Base URL 变化后已拉取的模型列表不再可信。
    .onChange(of: baseURLBinding.wrappedValue) { _, _ in
      modelList = nil
      modelListError = nil
    }
    // 模型选择：sheet 覆盖在表单之上，选完即回到原位。
    .sheet(isPresented: $isModelListPresented) {
      ModelListSheet(models: modelList ?? [], selection: modelBinding)
    }
    // 保存/测试结果提示。
    .alert(
      task.title,
      isPresented: Binding(
        get: { statusMessage != nil },
        set: { if !$0 { statusMessage = nil } }
      )
    ) {
      Button("好") { statusMessage = nil }
    } message: {
      Text(statusMessage ?? "")
    }
    // 进入页面时预填已保存的密钥（仅展示，不回写）。
    .task {
      apiKey = (try? KeychainService().load(account: keychainAccount)) ?? ""
    }
  }

  // MARK: - 绑定

  /// 本机/在线二选一写到对应 Provider。
  private var runLocationBinding: Binding<Bool> {
    Binding(
      get: { isOnline },
      set: { online in
        switch task {
        case .summary:
          break
        case .transcription:
          preferences.transcriptionProvider = online ? .remoteWhisper : .appleSpeech
        }
      }
    )
  }

  private var baseURLBinding: Binding<String> {
    switch task {
    case .summary: Binding(
      get: { preferences.summaryBaseURL },
      set: { preferences.summaryBaseURL = $0 }
    )
    case .transcription: Binding(
      get: { preferences.transcriptionBaseURL },
      set: { preferences.transcriptionBaseURL = $0 }
    )
    }
  }

  private var modelBinding: Binding<String> {
    switch task {
    case .summary: Binding(
      get: { preferences.summaryModel },
      set: { preferences.summaryModel = $0 }
    )
    case .transcription: Binding(
      get: { preferences.transcriptionModel },
      set: { preferences.transcriptionModel = $0 }
    )
    }
  }

  // MARK: - 预设识别与模型列表

  /// 粘贴的 Base URL 命中已知厂商域名、但不是该预设端点时，建议套用预设。
  private var urlSuggestion: ModelServicePreset? {
    ModelServicePreset.suggestion(for: baseURLBinding.wrappedValue, in: presets)
  }

  private func presetSuggestionRow(_ preset: ModelServicePreset) -> some View {
    HStack {
      Label("已识别为 \(preset.name)", systemImage: "checkmark.seal")
        .font(.subheadline)
        .foregroundStyle(.secondary)
      Spacer()
      Button("套用预设") {
        withAnimation(reduceMotion ? nil : ContentMotion.content) {
          baseURLBinding.wrappedValue = preset.baseURL
          modelBinding.wrappedValue = preset.model
        }
      }
      .buttonStyle(.borderless)
      .fontWeight(.semibold)
    }
    .accessibilityElement(children: .combine)
  }

  /// 当前总结型号的停用信息（转录没有这类型号）。
  private var retirement: ModelRetirement? {
    guard task == .summary else { return nil }
    return ModelRetirement.find(baseURL: preferences.summaryBaseURL, model: preferences.summaryModel)
  }

  /// 停用说明与更换按钮：只改型号，密钥和其他设置不动；视觉纪要的验证随型号失效，
  /// 由下方「视觉结构验证」提示重新测试。不自动更换，因为新旧型号价格不同。
  private func retirementRow(_ retirement: ModelRetirement) -> some View {
    Label {
      VStack(alignment: .leading, spacing: 2) {
        Text(retirement.notice)
          .font(.footnote)
          .foregroundStyle(MeetingTheme.warning)
        Button {
          withAnimation(reduceMotion ? nil : ContentMotion.content) {
            preferences.summaryModel = retirement.replacement
          }
        } label: {
          Text("换成 \(retirement.replacement)")
            .fontWeight(.semibold)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityIdentifier("replace-retired-model-button")
      }
    } icon: {
      Image(systemName: "exclamationmark.circle")
        .font(.footnote)
        .foregroundStyle(MeetingTheme.warning)
        .accessibilityHidden(true)
    }
  }

  /// 模型名输入 + 「获取模型列表」按钮（已有缓存时直接打开列表）。
  private var modelField: some View {
    HStack(spacing: 10) {
      TextField("模型名称", text: modelBinding)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
      Button {
        Task { await openModelList() }
      } label: {
        if isFetchingModels {
          ProgressView()
        } else {
          Image(systemName: "list.bullet")
        }
      }
      .buttonStyle(.borderless)
      .disabled(isFetchingModels)
      .accessibilityLabel(modelList == nil ? "获取模型列表" : "选择模型")
    }
  }

  /// 拉取（或复用缓存的）模型列表并打开选择 sheet；失败时行内提示，可继续手填。
  /// - 副作用：可能读取 Keychain 与一次网络 GET。
  private func openModelList() async {
    if modelList != nil {
      isModelListPresented = true
      return
    }
    isFetchingModels = true
    modelListError = nil
    defer { isFetchingModels = false }
    let key = apiKey.isEmpty ? ((try? KeychainService().load(account: keychainAccount)) ?? "") : apiKey
    let requestedBaseURL = baseURLBinding.wrappedValue
    do {
      let models = try await ModelCatalogService().fetchModels(baseURL: requestedBaseURL, apiKey: key)
      guard requestedBaseURL == baseURLBinding.wrappedValue else { return }
      modelList = models
      isModelListPresented = true
    } catch is CancellationError {
      return
    } catch {
      modelListError = "\(error.localizedDescription)，可直接输入模型名"
    }
  }

  /// 在线区块的脚注文案。
  private var footerText: String {
    switch task {
    case .summary:
      "密钥仅保存在系统钥匙串。AI 问答与校对复用此模型；发送会议内容前会征得你同意。"
    case .transcription:
      "密钥仅保存在系统钥匙串。使用 OpenAI 兼容的 /audio/transcriptions 接口；发送录音前会征得你同意。"
    }
  }

  /// 本机区块说明。
  private var localOnlyDescription: String {
    switch task {
    case .summary:
      "请配置 AI 总结模型。"
    case .transcription:
      "Apple Speech 由系统提供，免费即时；识别是否完全在设备端取决于语言与系统资源。"
    }
  }

  // MARK: - 动作

  /// 保存或清空 API Key（空值删除对应条目）。
  /// - 副作用：Keychain 写/删操作；结果写入 statusMessage。
  private func saveKey(_ key: String, account: String) {
    do {
      if key.isEmpty {
        try KeychainService().remove(account: account)
      } else {
        try KeychainService().save(key, account: account)
        if task == .summary { preferences.summaryProvider = .openAICompatible }
      }
      statusMessage = Self.keySavedMessage
    } catch {
      statusMessage = error.localizedDescription
    }
  }

  /// 保存密钥后随即说明会发送什么并征得同意，之后录音中的自动纪要才能直接运行。
  private func saveKeyAndAskConsent() async {
    saveKey(apiKey, account: keychainAccount)
    let savedMessage = statusMessage
    guard savedMessage == Self.keySavedMessage else { return }
    // 先问同意，再显示保存结果，避免两个弹窗叠在一起。
    statusMessage = nil
    do {
      try await RemoteAIConsent.shared.require(
        task == .summary ? .text : .audio, baseURL: baseURLBinding.wrappedValue)
      statusMessage = savedMessage
    } catch {
      statusMessage = "密钥已保存。你同意之前，不会发送会议内容。"
    }
  }

  private static let keySavedMessage = "已安全保存到系统钥匙串"

  /// 先保存 Key，再用一次最小请求验证连通性（总结任务走纪要通道并顺带
  /// 验证视觉结构）。
  /// - 副作用：Keychain 写入 + 网络调用；结果写入 statusMessage。
  private func testConnection() async {
    saveKey(apiKey, account: keychainAccount)
    isTestingConnection = true
    defer { isTestingConnection = false }
    do {
      switch task {
      case .summary:
        try await SummaryService().testConnection(preferences: preferences)
        if preferences.visualSummaryEnabled {
          preferences.markVisualSummaryVerified()
          statusMessage = "连接与视觉纪要结构验证成功"
        } else {
          statusMessage = "连接成功"
        }
      case .transcription:
        try await RemoteWhisperService().testConnection(preferences: preferences)
        statusMessage = "连接成功"
      }
    } catch {
      statusMessage = error.localizedDescription
    }
  }
}

// MARK: - 模型选择

/// 模型列表 sheet：可搜索；搜索词不在列表里时也可直接使用。
struct ModelListSheet: View {
  let models: [String]
  @Binding var selection: String
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""

  private var trimmedQuery: String { query.trimmingCharacters(in: .whitespaces) }

  private var filtered: [String] {
    guard !trimmedQuery.isEmpty else { return models }
    return models.filter { $0.localizedCaseInsensitiveContains(trimmedQuery) }
  }

  var body: some View {
    NavigationStack {
      List {
        if !trimmedQuery.isEmpty && !models.contains(trimmedQuery) {
          Button {
            choose(trimmedQuery)
          } label: {
            Label("使用「\(trimmedQuery)」", systemImage: "plus.circle")
          }
        }
        ForEach(filtered, id: \.self) { model in
          Button {
            choose(model)
          } label: {
            HStack {
              Text(model)
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.middle)
              Spacer()
              if model == selection {
                Image(systemName: "checkmark")
                  .foregroundStyle(MeetingTheme.primary)
                  .accessibilityHidden(true)
              }
            }
            .contentShape(Rectangle())
          }
          .accessibilityAddTraits(model == selection ? .isSelected : [])
        }
      }
      .themedList()
      .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索模型")
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .navigationTitle("选择模型")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
      }
      .overlay {
        if filtered.isEmpty && trimmedQuery.isEmpty {
          ContentUnavailableView("没有可用模型", systemImage: "cpu")
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func choose(_ model: String) {
    selection = model
    dismiss()
  }
}
