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
      "录音中和会后把语音整理成结构化纪要：关键点、决策、风险与行动项。选择本机运行可完全离线；选择在线服务可获得更高质量，需配置模型与密钥。"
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
      // 运行位置：结果导向二选一，不先暴露协议细节。
      Section {
        if task == .transcription {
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
        Text(task.outcomeDescription)
          .font(.footnote)
          .foregroundStyle(.secondary)
      }

      if isOnline {
        // 常用预设：一键预填官方端点与推荐模型。
        Section {
          ModelPresetMenu(presets: presets, baseURL: baseURLBinding, model: modelBinding)
          TextField("Base URL", text: baseURLBinding)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
          TextField("模型名称", text: modelBinding)
            .textInputAutocapitalization(.never)
          SecureField("API Key", text: $apiKey)
            .textContentType(.password)

          HStack {
            Button("保存密钥") {
              saveKey(apiKey, account: keychainAccount)
            }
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
    .navigationTitle(task.title)
    .navigationBarTitleDisplayMode(.inline)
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

  /// 在线区块的脚注文案。
  private var footerText: String {
    switch task {
    case .summary:
      "密钥仅保存在系统钥匙串。AI 问答复用这里的在线模型，只发送当前会议的纪要与转录文本。New API 网关预设不预填地址，填入你的网关 Base URL（一般以 /v1 结尾）即可。"
    case .transcription:
      "远程 Whisper 用于导入音频的整段转写，使用 OpenAI 兼容 /v1/audio/transcriptions 接口。"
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
      statusMessage = "已安全保存到系统钥匙串"
    } catch {
      statusMessage = error.localizedDescription
    }
  }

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
