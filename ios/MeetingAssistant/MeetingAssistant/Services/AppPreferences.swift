//
//  AppPreferences.swift
//  MeetingAssistant
//
//  用户偏好服务：集中管理纪要/转录 Provider 选择、接口地址与模型名、识别语言、
//  自动纪要间隔与引导完成标记；所有字段变更即经 UserDefaults 持久化。
//  所属层：服务层（@Observable 环境对象）。
//

import Foundation
import Observation

// MARK: - Provider 枚举

/// 纪要生成方式：本地关键词引擎或 OpenAI 兼容 chat/completions 接口。
enum SummaryProviderKind: String, CaseIterable, Identifiable {
  case local = "本地基础纪要"
  case openAICompatible = "OpenAI 兼容接口"

  var id: String { rawValue }
}

/// 转录方式：Apple Speech（SFSpeechRecognizer）或远程 Whisper 接口。
enum TranscriptionProviderKind: String, CaseIterable, Identifiable {
  case appleSpeech = "Apple Speech"
  case remoteWhisper = "远程 Whisper"

  var id: String { rawValue }
}

// MARK: - 偏好存储

/// 用户偏好容器：任意属性变更即写回 UserDefaults（didSet → persist()）。
@MainActor
@Observable
final class AppPreferences {
  /// UserDefaults 句柄；不参与观察。
  @ObservationIgnored private let defaults: UserDefaults

  // MARK: - 存储键

  /// UserDefaults 键名常量；改名会导致老用户偏好丢失，务必保持稳定。
  private enum Key {
    static let summaryProvider = "model.summary.provider"
    static let summaryBaseURL = "model.summary.baseURL"
    static let summaryModel = "model.summary.model"
    static let visualSummaryEnabled = "model.summary.visual.enabled"
    static let visualSummaryVerifiedFingerprint = "model.summary.visual.verifiedFingerprint"
    static let transcriptionProvider = "model.transcription.provider"
    static let transcriptionBaseURL = "model.transcription.baseURL"
    static let transcriptionModel = "model.transcription.model"
    static let language = "model.transcription.language"
    static let summaryInterval = "meeting.summary.interval"
    static let hasCompletedOnboarding = "app.hasCompletedOnboarding"
    static let appearance = "app.appearance"
    static let summaryTemplate = "meeting.summary.template"
    static let processingQuality = "meeting.summary.quality"
    static let glossary = "transcription.glossary"
    static let hotwordDomains = "transcription.hotwordDomains"
    static let retentionDays = "storage.retentionDays"
    static let lastSeenVersion = "app.lastSeenVersion"
  }

  // MARK: - 偏好属性（每次变更即持久化）

  /// 纪要 Provider；默认本地基础纪要。
  var summaryProvider: SummaryProviderKind {
    didSet { invalidateVisualVerificationIfNeeded(oldValue.rawValue, summaryProvider.rawValue) }
  }

  /// OpenAI 兼容纪要接口的 Base URL。
  var summaryBaseURL: String {
    didSet { invalidateVisualVerificationIfNeeded(oldValue, summaryBaseURL) }
  }

  /// 纪要模型名称。
  var summaryModel: String {
    didSet { invalidateVisualVerificationIfNeeded(oldValue, summaryModel) }
  }

  /// 用户显式开启视觉纪要；仍需当前配置通过真实 schema 测试。
  var visualSummaryEnabled: Bool {
    didSet {
      if !visualSummaryEnabled { visualSummaryVerifiedFingerprint = "" }
      persist()
    }
  }

  /// 最近一次验证成功的非敏感配置指纹。
  var visualSummaryVerifiedFingerprint: String {
    didSet { persist() }
  }

  /// 转录 Provider；默认 Apple Speech。
  var transcriptionProvider: TranscriptionProviderKind {
    didSet { persist() }
  }

  /// 远程 Whisper 的 Base URL。
  var transcriptionBaseURL: String {
    didSet { persist() }
  }

  /// Whisper 模型名称。
  var transcriptionModel: String {
    didSet { persist() }
  }

  /// 语音识别语言（BCP 47 标记，如 zh-CN）；决定 SFSpeechRecognizer 的 locale。
  var language: String {
    didSet { persist() }
  }

  /// 自动纪要间隔（秒）；录音计时器按该间隔触发 summaryTick。
  var summaryIntervalSeconds: Int {
    didSet { persist() }
  }

  /// 是否已完成首次引导；控制 OnboardingView 的 fullScreenCover。
  var hasCompletedOnboarding: Bool {
    didSet { persist() }
  }

  /// 外观模式（跟随系统 / 浅色 / 深色）。
  var appearance: AppearanceMode {
    didSet { persist() }
  }

  /// 默认纪要模板（文档页可切换，切换后记住）。
  var summaryTemplate: SummaryTemplate {
    didSet { persist() }
  }

  /// 纪要与纠错质量档位。
  var processingQuality: ProcessingQuality {
    didSet { persist() }
  }

  /// 用户术语表：每条为「术语」或「术语 = 误听A、误听B」或「误听 -> 术语」。
  var glossary: [String] {
    didSet { persist() }
  }

  /// 常驻启用的内置热词领域 id。
  var hotwordDomains: [String] {
    didSet { persist() }
  }

  /// 原始录音保留期限。
  var retention: RecordingRetention {
    didSet { persist() }
  }

  /// 最近一次看过更新日志的版本号；与当前版本不同时提示「查看更新内容」。
  var lastSeenVersion: String {
    didSet { persist() }
  }

  // MARK: - 初始化

  /// 从 UserDefaults 读取偏好并填充默认值。
  /// - Parameter defaults: 注入的 UserDefaults（默认 .standard，便于测试替换）。
  /// - 副作用：写入内存默认值；带 UI_TESTING 启动参数时强制视为已完成引导，
  ///   以便 UI 测试跳过 Onboarding。
  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    summaryProvider =
      SummaryProviderKind(
        rawValue: defaults.string(forKey: Key.summaryProvider) ?? ""
      ) ?? .local
    summaryBaseURL =
      defaults.string(forKey: Key.summaryBaseURL)
      ?? "https://api.openai.com/v1"
    summaryModel = defaults.string(forKey: Key.summaryModel) ?? ModelServicePreset.defaultSummaryModel
    visualSummaryEnabled = defaults.bool(forKey: Key.visualSummaryEnabled)
    visualSummaryVerifiedFingerprint = defaults.string(forKey: Key.visualSummaryVerifiedFingerprint) ?? ""
    transcriptionProvider =
      TranscriptionProviderKind(
        rawValue: defaults.string(forKey: Key.transcriptionProvider) ?? ""
      ) ?? .appleSpeech
    transcriptionBaseURL =
      defaults.string(forKey: Key.transcriptionBaseURL)
      ?? "https://api.openai.com/v1"
    transcriptionModel =
      defaults.string(forKey: Key.transcriptionModel)
      ?? "whisper-1"
    language = defaults.string(forKey: Key.language) ?? "zh-CN"
    let storedInterval = defaults.integer(forKey: Key.summaryInterval)
    summaryIntervalSeconds = storedInterval > 0 ? storedInterval : 120
    hasCompletedOnboarding = defaults.bool(forKey: Key.hasCompletedOnboarding)
    appearance = AppearanceMode(rawValue: defaults.string(forKey: Key.appearance) ?? "") ?? .system
    summaryTemplate = SummaryTemplate.byID(defaults.string(forKey: Key.summaryTemplate))
    processingQuality =
      ProcessingQuality(rawValue: defaults.string(forKey: Key.processingQuality) ?? "") ?? .standard
    glossary = defaults.stringArray(forKey: Key.glossary) ?? []
    hotwordDomains = defaults.stringArray(forKey: Key.hotwordDomains) ?? []
    retention =
      defaults.object(forKey: Key.retentionDays) == nil
      ? .forever
      : RecordingRetention(rawValue: defaults.integer(forKey: Key.retentionDays)) ?? .forever
    lastSeenVersion = defaults.string(forKey: Key.lastSeenVersion) ?? ""
    if ProcessInfo.processInfo.arguments.contains("UI_TESTING_ONBOARDING") {
      hasCompletedOnboarding = false
    } else if ProcessInfo.processInfo.arguments.contains("UI_TESTING") {
      hasCompletedOnboarding = true
    }
  }

  // MARK: - 私有方法

  /// 把全部偏好一次性写回 UserDefaults。
  /// - 副作用：UserDefaults 写入（每次属性变更都会触发）。
  private func persist() {
    defaults.set(summaryProvider.rawValue, forKey: Key.summaryProvider)
    defaults.set(summaryBaseURL, forKey: Key.summaryBaseURL)
    defaults.set(summaryModel, forKey: Key.summaryModel)
    defaults.set(visualSummaryEnabled, forKey: Key.visualSummaryEnabled)
    defaults.set(visualSummaryVerifiedFingerprint, forKey: Key.visualSummaryVerifiedFingerprint)
    defaults.set(transcriptionProvider.rawValue, forKey: Key.transcriptionProvider)
    defaults.set(transcriptionBaseURL, forKey: Key.transcriptionBaseURL)
    defaults.set(transcriptionModel, forKey: Key.transcriptionModel)
    defaults.set(language, forKey: Key.language)
    defaults.set(summaryIntervalSeconds, forKey: Key.summaryInterval)
    defaults.set(hasCompletedOnboarding, forKey: Key.hasCompletedOnboarding)
    defaults.set(appearance.rawValue, forKey: Key.appearance)
    defaults.set(summaryTemplate.rawValue, forKey: Key.summaryTemplate)
    defaults.set(processingQuality.rawValue, forKey: Key.processingQuality)
    defaults.set(glossary, forKey: Key.glossary)
    defaults.set(hotwordDomains, forKey: Key.hotwordDomains)
    defaults.set(retention.rawValue, forKey: Key.retentionDays)
    defaults.set(lastSeenVersion, forKey: Key.lastSeenVersion)
  }

  /// 当前 Provider / Base URL / 模型三元组的稳定指纹（不含 API Key）。
  var visualSummaryConfigurationFingerprint: String {
    [
      summaryProvider.rawValue,
      summaryBaseURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")),
      summaryModel.trimmingCharacters(in: .whitespacesAndNewlines)
    ].joined(separator: "|")
  }

  var visualSummaryIsVerified: Bool {
    visualSummaryEnabled
      && summaryProvider == .openAICompatible
      && !visualSummaryVerifiedFingerprint.isEmpty
      && visualSummaryVerifiedFingerprint == visualSummaryConfigurationFingerprint
  }

  func markVisualSummaryVerified() {
    visualSummaryVerifiedFingerprint = visualSummaryConfigurationFingerprint
  }

  private func invalidateVisualVerificationIfNeeded(_ oldValue: String, _ newValue: String) {
    if oldValue != newValue { visualSummaryVerifiedFingerprint = "" }
    persist()
  }
}
