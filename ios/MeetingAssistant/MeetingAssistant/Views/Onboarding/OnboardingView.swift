//
//  OnboardingView.swift
//  MeetingAssistant
//
//  首次引导：权限说明、模型选择与示例。
//

import SwiftData
import SwiftUI
import UIKit

/// 四步首次引导：产品说明 → 权限 → 语音转录 → 大模型总结。
/// iOS 内置 Apple Speech，因此把它作为无需账号的本机转录路径，同时明确提供远程
/// Whisper 和 AI 总结模型配置。
struct OnboardingView: View {
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(AppPreferences.self) private var preferences

  @State private var page = 0
  @State private var transcriptionAPIKey = ""
  @State private var summaryAPIKey = ""
  @State private var errorMessage: String?
  @State private var isRequestingPermission = false
  /// 进入引导时的转录方式：从设置重新打开引导后「跳过」应恢复它，而不是重置为 Apple Speech。
  @State private var initialTranscriptionProvider: TranscriptionProviderKind?

  private let pageTitles = ["欢迎", "录音权限", "语音转录", "AI 总结"]

  var body: some View {
    VStack(spacing: 0) {
      onboardingHeader

      ScrollView {
        Group {
          switch page {
          case 0: welcomePage
          case 1: permissionPage
          case 2: transcriptionPage
          default: summaryPage
          }
        }
        .frame(maxWidth: 620)
        .padding(.horizontal, 28)
        .padding(.vertical, 30)
        .frame(maxWidth: .infinity, minHeight: 420)
      }

      onboardingFooter
    }
    .background(MeetingTheme.canvas)
    .tint(MeetingTheme.primary)
    .interactiveDismissDisabled()
    .task {
      if initialTranscriptionProvider == nil {
        initialTranscriptionProvider = preferences.transcriptionProvider
      }
      transcriptionAPIKey = (try? KeychainService().load(
        account: KeychainService.transcriptionAPIKeyAccount
      )) ?? ""
      summaryAPIKey = (try? KeychainService().load(
        account: KeychainService.summaryAPIKeyAccount
      )) ?? ""
    }
    .alert(
      "无法完成设置",
      isPresented: Binding(
        get: { errorMessage != nil },
        set: { if !$0 { errorMessage = nil } }
      )
    ) {
      Button("好") { errorMessage = nil }
    } message: {
      Text(errorMessage ?? "")
    }
  }

  private var onboardingHeader: some View {
    VStack(spacing: 14) {
      HStack {
        VStack(alignment: .leading, spacing: 3) {
          Text("首次设置 · \(page + 1)/\(pageTitles.count)")
            .font(.caption2.weight(.bold))
            .foregroundStyle(MeetingTheme.primary)
          Text(pageTitles[page])
            .font(.title2.bold())
        }
        Spacer()
        Text("MinuteFlow")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.secondary)
      }

      HStack(spacing: 7) {
        ForEach(pageTitles.indices, id: \.self) { index in
          Capsule()
            .fill(index <= page ? MeetingTheme.primary : Color.secondary.opacity(0.15))
            .frame(height: 5)
        }
      }
      .accessibilityLabel("设置进度，第 \(page + 1) 步，共 \(pageTitles.count) 步")
    }
    .padding(.horizontal, 28)
    .padding(.top, 22)
    .padding(.bottom, 18)
    .background(.background)
    .overlay(alignment: .bottom) { Divider() }
  }

  private var welcomePage: some View {
    VStack(spacing: 22) {
      onboardingSymbol("waveform.badge.mic")
      VStack(spacing: 10) {
        Text("先配置两项能力")
          .font(.largeTitle.bold())
          .multilineTextAlignment(.center)
        Text("完成语音转录与 AI 总结设置后，会议结束即可生成清晰纪要。会议、录音和索引仍默认保存在设备上。")
          .font(.title3)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
      }
      HStack(spacing: 12) {
        onboardingFeature("waveform", title: "语音转录", detail: "Apple Speech 或 Whisper")
        Image(systemName: "arrow.right")
          .foregroundStyle(.tertiary)
        onboardingFeature("sparkles", title: "AI 纪要", detail: "使用已配置的大模型")
      }
    }
  }

  private var permissionPage: some View {
    VStack(spacing: 22) {
      onboardingSymbol("mic.and.signal.meter.fill")
      VStack(spacing: 10) {
        Text("允许录音")
          .font(.largeTitle.bold())
        Text("麦克风用于保存会议音频和生成实时文字。iPhone 与 iPad 只录制麦克风，不会捕获其他 App 的受保护音频。")
          .font(.title3)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
      }
      Label("权限只在你主动开始会议时使用，可随时在系统设置中撤销。", systemImage: "lock.shield.fill")
        .font(.footnote)
        .foregroundStyle(.secondary)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MeetingTheme.primarySoft, in: RoundedRectangle(cornerRadius: 14))
    }
  }

  private var transcriptionPage: some View {
    VStack(alignment: .leading, spacing: 18) {
      onboardingSectionIntro(
        "waveform",
        eyebrow: "第一项 · 语音转录",
        title: "先让声音变成可靠文字",
        detail: "Apple Speech 是内置路径；需要跨平台 Whisper 服务时，可在这里直接配置。"
      )

      VStack(alignment: .leading, spacing: 14) {
        Picker("转录方式", selection: Binding(
          get: { preferences.transcriptionProvider },
          set: { preferences.transcriptionProvider = $0 }
        )) {
          ForEach(TranscriptionProviderKind.allCases) { provider in
            Text(provider.rawValue).tag(provider)
          }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("onboarding-transcription-provider")

        Picker("主要语言", selection: Binding(
          get: { preferences.language },
          set: { preferences.language = $0 }
        )) {
          Text("中文（简体）").tag("zh-CN")
          Text("English").tag("en-US")
          Text("日本語").tag("ja-JP")
        }

        if preferences.transcriptionProvider == .remoteWhisper {
          Divider()
          // 常用厂商预设：一键预填官方端点与推荐模型。
          ModelPresetMenu(
            presets: ModelServicePreset.transcriptionPresets,
            baseURL: Binding(
              get: { preferences.transcriptionBaseURL },
              set: { preferences.transcriptionBaseURL = $0 }
            ),
            model: Binding(
              get: { preferences.transcriptionModel },
              set: { preferences.transcriptionModel = $0 }
            )
          )
          Text("预设会填好官方地址与模型名；New API 网关需自行填网关地址（一般以 /v1 结尾）。")
            .font(.footnote)
            .foregroundStyle(.secondary)
          TextField("Base URL", text: Binding(
            get: { preferences.transcriptionBaseURL },
            set: { preferences.transcriptionBaseURL = $0 }
          ))
          .textInputAutocapitalization(.never)
          .keyboardType(.URL)
          TextField("模型名称", text: Binding(
            get: { preferences.transcriptionModel },
            set: { preferences.transcriptionModel = $0 }
          ))
          .textInputAutocapitalization(.never)
          SecureField("Whisper API Key", text: $transcriptionAPIKey)
            .textContentType(.password)
        } else {
          Label("无需账号，使用系统语音识别；录音仍保存在本机。", systemImage: "checkmark.circle.fill")
            .font(.footnote)
            .foregroundStyle(MeetingTheme.success)
        }
      }
      .padding(18)
      .background(.background, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
      .shadow(color: .black.opacity(0.04), radius: 10, x: 0, y: 2)
    }
  }

  private var summaryPage: some View {
    VStack(alignment: .leading, spacing: 18) {
      onboardingSectionIntro(
        "sparkles",
        eyebrow: "第二项 · AI 总结",
        title: "把文字整理成可执行纪要",
        detail: "配置模型后即可生成纪要。"
      )

      VStack(alignment: .leading, spacing: 14) {
          // 常用厂商预设：一键预填官方端点与推荐模型，通常只需再填密钥。
          ModelPresetMenu(
            presets: ModelServicePreset.summaryPresets,
            baseURL: Binding(
              get: { preferences.summaryBaseURL },
              set: { preferences.summaryBaseURL = $0 }
            ),
            model: Binding(
              get: { preferences.summaryModel },
              set: { preferences.summaryModel = $0 }
            )
          )
          Text("预设会填好官方地址与推荐模型，通常只需再填密钥；New API 网关需自行填网关地址（一般以 /v1 结尾）。")
            .font(.footnote)
            .foregroundStyle(.secondary)
          TextField("Base URL", text: Binding(
            get: { preferences.summaryBaseURL },
            set: { preferences.summaryBaseURL = $0 }
          ))
          .textInputAutocapitalization(.never)
          .keyboardType(.URL)
          TextField("模型名称", text: Binding(
            get: { preferences.summaryModel },
            set: { preferences.summaryModel = $0 }
          ))
          .textInputAutocapitalization(.never)
          SecureField("大模型 API Key", text: $summaryAPIKey)
            .textContentType(.password)
          Toggle("启用视觉纪要", isOn: Binding(
            get: { preferences.visualSummaryEnabled },
            set: { preferences.visualSummaryEnabled = $0 }
          ))
          Text("视觉纪要需要稍后在设置中测试连接并通过结构验证，模型配置不会按名称猜测能力。")
            .font(.footnote)
            .foregroundStyle(.secondary)

      }
      .padding(18)
      .background(.background, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
      .shadow(color: .black.opacity(0.04), radius: 10, x: 0, y: 2)
    }
  }

  private var onboardingFooter: some View {
    HStack(spacing: 12) {
      if page > 0 {
        Button("返回") {
          withAnimation(ContentMotion.view) { page -= 1 }
        }
        .buttonStyle(.bordered)
        .controlSize(.large)
      }
      Spacer()

      // 可以跳过模型配置，之后从设置补充。
      if page > 0 {
        Button("跳过，稍后配置") {
          preferences.transcriptionProvider = initialTranscriptionProvider ?? .appleSpeech
          preferences.hasCompletedOnboarding = true
        }
        .foregroundStyle(.secondary)
        .accessibilityIdentifier("onboarding-skip")
      }

      if page == 0 {
        Button("开始设置") { advance() }
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
          .accessibilityIdentifier("onboarding-start")
      } else if page == 1 {
        Button("稍后允许，继续配置") { advance() }
          .foregroundStyle(.secondary)
        Button {
          Task {
            isRequestingPermission = true
            let granted = await recorder.requestPermissions()
            isRequestingPermission = false
            if granted { advance() } else { errorMessage = recorder.errorMessage }
          }
        } label: {
          if isRequestingPermission { ProgressView() } else { Text("允许并继续") }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(isRequestingPermission)
      } else if page == 2 {
        Button("继续") {
          do {
            try saveTranscriptionConfiguration()
            guard preferences.transcriptionProvider == .remoteWhisper else { return advance() }
            // 不同意也可以继续，首次使用时会再问。
            Task {
              try? await RemoteAIConsent.shared.require(.audio, baseURL: preferences.transcriptionBaseURL)
              advance()
            }
          } catch { errorMessage = error.localizedDescription }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(!transcriptionConfigurationIsComplete)
        .accessibilityIdentifier("onboarding-transcription-next")
      } else {
        Button("保存并完成") {
          do {
            try saveSummaryConfiguration()
            Task {
              try? await RemoteAIConsent.shared.require(.text, baseURL: preferences.summaryBaseURL)
              preferences.hasCompletedOnboarding = true
            }
          } catch { errorMessage = error.localizedDescription }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(!summaryConfigurationIsComplete)
        .accessibilityIdentifier("onboarding-summary-finish")
      }
    }
    .padding(.horizontal, 28)
    .padding(.vertical, 18)
    .background(.background)
    .overlay(alignment: .top) { Divider() }
  }

  private var transcriptionConfigurationIsComplete: Bool {
    preferences.transcriptionProvider == .appleSpeech || (
      !preferences.transcriptionBaseURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !preferences.transcriptionModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !transcriptionAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    )
  }

  private var summaryConfigurationIsComplete: Bool {
    (
      !preferences.summaryBaseURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !preferences.summaryModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !summaryAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    )
  }

  private func advance() {
    withAnimation(.easeInOut(duration: 0.2)) { page = min(page + 1, pageTitles.count - 1) }
  }

  private func saveTranscriptionConfiguration() throws {
    guard preferences.transcriptionProvider == .remoteWhisper else { return }
    try KeychainService().save(
      transcriptionAPIKey.trimmingCharacters(in: .whitespacesAndNewlines),
      account: KeychainService.transcriptionAPIKeyAccount
    )
  }

  private func saveSummaryConfiguration() throws {
    try KeychainService().save(
      summaryAPIKey.trimmingCharacters(in: .whitespacesAndNewlines),
      account: KeychainService.summaryAPIKeyAccount
    )
    preferences.summaryProvider = .openAICompatible
  }

  private func onboardingSymbol(_ name: String) -> some View {
    Image(systemName: name)
      .font(.system(size: 54, weight: .medium))
      .foregroundStyle(MeetingTheme.primary)
      .symbolRenderingMode(.hierarchical)
      .frame(width: 92, height: 92)
      .background(MeetingTheme.primarySoft, in: RoundedRectangle(cornerRadius: 26))
  }

  private func onboardingFeature(_ icon: String, title: String, detail: String) -> some View {
    HStack(spacing: 10) {
      Image(systemName: icon)
        .font(.title3)
        .foregroundStyle(MeetingTheme.primary)
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.subheadline.bold())
        Text(detail).font(.caption).foregroundStyle(.secondary)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.background, in: RoundedRectangle(cornerRadius: 16))
    .shadow(color: .black.opacity(0.04), radius: 10, x: 0, y: 2)
  }

  private func onboardingSectionIntro(
    _ icon: String,
    eyebrow: String,
    title: String,
    detail: String
  ) -> some View {
    HStack(alignment: .top, spacing: 14) {
      Image(systemName: icon)
        .font(.title2)
        .foregroundStyle(MeetingTheme.primary)
        .frame(width: 50, height: 50)
        .background(MeetingTheme.primarySoft, in: RoundedRectangle(cornerRadius: 15))
      VStack(alignment: .leading, spacing: 6) {
        Text(eyebrow.uppercased())
          .font(.caption2.bold())
          .foregroundStyle(MeetingTheme.primary)
        Text(title).font(.title.bold())
        Text(detail).font(.body).foregroundStyle(.secondary)
      }
    }
  }
}

// MARK: - 导入帮助
