//
//  AudioImportCoordinator.swift
//  MeetingAssistant
//
//  音频导入服务：把用户选择的外部音频安全复制进 App 沙盒，创建“导入录音”会议，
//  再按偏好走 Apple Speech 或远程 Whisper 完成整段转录后落库。
//  所属层：服务层（@Observable 环境对象，负责导入进度与错误展示）。
//

import AVFAudio
import Foundation
import Observation
import Speech
import SwiftData

// MARK: - 错误定义

/// 音频导入/转录失败的具体原因（权限、语言、空结果）。
enum AudioImportError: LocalizedError {
  case permissionDenied
  case unsupportedLanguage
  case noTranscription
  case speechFailed(SpeechIssue)
  case timedOut

  var errorDescription: String? {
    switch self {
    case .permissionDenied:
      SpeechIssue.permissionDenied.fileMessage
    case .unsupportedLanguage:
      SpeechIssue.languageUnsupported.fileMessage
    case .noTranscription:
      "音频中没有识别到可用文本"
    case .speechFailed(let issue):
      issue.fileMessage
    case .timedOut:
      "系统语音识别一直没有返回结果。请稍后重试，或在「设置 → 转录设置」里改用在线服务。"
    }
  }
}

/// 重新转录的前置校验错误（与桌面端文案一致）。
/// 已复制进沙盒、等待确认导入的音频。
struct StagedImport: Identifiable, Equatable {
  let url: URL
  let originalName: String
  let duration: TimeInterval
  let byteCount: Int

  var id: URL { url }
}

/// 本次导入的处理选项（对齐桌面端导入抽屉）。
struct ImportOptions {
  var title: String
  var language: String
  /// 本次导入额外术语（≤180 字，按、，,；; 与换行拆分）。
  var extraTerms: [String] = []
  var autoSummarize = true
  var topicID: UUID? = nil

  static func parseTerms(_ text: String) -> [String] {
    var seen = Set<String>()
    return String(text.prefix(180))
      .split(whereSeparator: { "、，,；;".contains($0) || $0.isNewline })
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty && seen.insert($0).inserted }
  }
}

enum RetranscribeError: LocalizedError {
  case noArchivedAudio
  case recordingActive

  var errorDescription: String? {
    switch self {
    case .noArchivedAudio:
      "这场会议没有已归档的录音文件"
    case .recordingActive:
      "这场会议正在录音，请先结束后再重新转录。"
    }
  }
}

// MARK: - 导入协调器

/// 音频导入协调器：一次处理一段导入，暴露进度文案与错误信息供全局遮罩/弹窗展示。
@MainActor
@Observable
final class AudioImportCoordinator {
  // MARK: - 状态属性

  /// 是否正在导入（驱动全屏进度遮罩）。
  private(set) var isImporting = false
  /// 当前进度文案（复制中/转录中）。
  private(set) var progressText = ""
  /// 最近一次导入错误；由 AppRootView 以 alert 展示。
  var errorMessage: String?

  // MARK: - 导入流程

  /// 把文件选择器返回的音频复制进沙盒（确认导入前先暂存，取消时删除）。
  func stage(_ sourceURL: URL) throws -> StagedImport {
    let didStartAccess = sourceURL.startAccessingSecurityScopedResource()
    defer { if didStartAccess { sourceURL.stopAccessingSecurityScopedResource() } }
    let url = try copyIntoAppStorage(sourceURL)
    return StagedImport(
      url: url,
      originalName: sourceURL.deletingPathExtension().lastPathComponent,
      duration: audioDuration(at: url),
      byteCount: (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    )
  }

  /// 放弃暂存的导入文件。
  func discard(_ staged: StagedImport) {
    try? FileManager.default.removeItem(at: staged.url)
  }

  /// 兼容入口：按默认选项直接导入。
  func importAudio(
    from sourceURL: URL,
    preferences: AppPreferences,
    modelContext: ModelContext
  ) async throws -> MeetingRecord {
    let staged = try stage(sourceURL)
    return try await importStaged(
      staged,
      options: ImportOptions(title: staged.originalName, language: preferences.language),
      preferences: preferences,
      modelContext: modelContext
    )
  }

  /// 导入已暂存的音频：建会议占位 → 转录（带热词）→ 可选自动生成纪要。
  /// - 副作用：插入并保存 SwiftData；失败时会议停留在 processing 状态并记录错误。
  func importStaged(
    _ staged: StagedImport,
    options: ImportOptions,
    preferences: AppPreferences,
    modelContext: ModelContext
  ) async throws -> MeetingRecord {
    isImporting = true
    progressText = "正在准备音频…"
    errorMessage = nil
    defer {
      isImporting = false
      progressText = ""
    }

    let title = options.title.trimmingCharacters(in: .whitespacesAndNewlines)
    let meeting = MeetingRecord(
      title: title.isEmpty ? staged.originalName : title,
      status: .processing,
      meetingMode: "导入录音",
      tagsText: "导入",
      audioFilename: staged.url.lastPathComponent
    )
    meeting.topicID = options.topicID
    modelContext.insert(meeting)
    try modelContext.save()

    progressText = "正在转录「\(meeting.title)」…"
    do {
      let hotwords = hotwords(for: meeting, extraTerms: options.extraTerms, preferences: preferences)
      let recognition = try await recognize(
        url: staged.url,
        language: options.language,
        hotwords: hotwords,
        preferences: preferences
      )
      append(recognition, to: meeting)
      meeting.duration = max(meeting.duration, staged.duration)
      meeting.status = .completed
      meeting.updatedAt = .now
      try modelContext.save()
    } catch {
      meeting.status = .processing
      errorMessage = error.localizedDescription
      try? modelContext.save()
      throw error
    }

    if options.autoSummarize && preferences.summaryProvider == .openAICompatible {
      progressText = "正在生成纪要…"
      do {
        let template = preferences.summaryTemplate
        let request = SummaryRequest.from(
          meeting: meeting,
          liveTail: "",
          template: template,
          quality: preferences.processingQuality,
          preferences: preferences
        )
        let outcome = try await SummaryPipeline.run(request, preferences: preferences) { [weak self] stage in
          self?.progressText = stage
        }
        meeting.apply(outcome: outcome, template: template, quality: preferences.processingQuality)
        try modelContext.save()
      } catch {
        // 转写已保存；纪要失败不影响导入结果，由调用方提示。
        summaryFailure = error.localizedDescription
      }
    }
    return meeting
  }

  /// 最近一次导入后自动纪要的失败原因（转写已成功保存）。
  var summaryFailure: String?

  // MARK: - 重新转录

  /// 用已归档录音重跑整场转录并整体替换现有转写（与桌面端「重新转录」同一契约）。
  ///
  /// 典型场景是录音时转写不可用、会后换一条转写路径补跑整场：
  /// 笔记、纪要与会议状态保留（不把已完成降级），说话人回落为导入同款 Speaker 1。
  /// - Throws: 无归档录音、会议正在录音、识别失败等可读错误（由调用方 alert 展示）。
  func retranscribe(
    meeting: MeetingRecord,
    preferences: AppPreferences,
    modelContext: ModelContext
  ) async throws {
    guard meeting.status != .recording else {
      throw RetranscribeError.recordingActive
    }
    guard let filename = meeting.audioFilename,
          let audioURL = MeetingPlayer.resolvableAudioURL(forFilename: filename) else {
      throw RetranscribeError.noArchivedAudio
    }

    isImporting = true
    progressText = "正在重新转录…"
    errorMessage = nil
    defer {
      isImporting = false
      progressText = ""
    }

    // 与导入相同的转写路径选择，并带上本场会议的热词。
    let recognition = try await recognize(
      url: audioURL,
      language: preferences.language,
      hotwords: hotwords(for: meeting, extraTerms: [], preferences: preferences),
      preferences: preferences
    )

    // 用识别片段重建自然段并整体替换旧转写；纪要/笔记字段原样保留。
    for segment in meeting.transcriptSegments {
      modelContext.delete(segment)
    }
    append(recognition, to: meeting)
    meeting.markSummaryStaleIfNeeded()
    meeting.updatedAt = .now
    try modelContext.save()
  }

  // MARK: - 私有方法

  /// 本场会议的热词（术语表、参与者、内置领域）+ 本次导入额外术语。
  private func hotwords(for meeting: MeetingRecord, extraTerms: [String], preferences: AppPreferences) -> MeetingHotwords {
    var result = HotwordLibrary.hotwords(for: meeting, preferences: preferences)
    let extra = extraTerms.filter { !result.terms.contains($0) }
    result.terms = Array((extra + result.terms).prefix(24))
    return result
  }

  /// 按偏好选择转写路径：Apple Speech（系统）或远程 Whisper。
  private func recognize(
    url: URL,
    language: String,
    hotwords: MeetingHotwords,
    preferences: AppPreferences
  ) async throws -> TranscriptRecognitionResult {
    switch preferences.transcriptionProvider {
    case .appleSpeech:
      return try await transcribe(url: url, language: language, contextualStrings: hotwords.terms)
    case .remoteWhisper:
      return try await RemoteWhisperService().transcribe(
        audioURL: url,
        preferences: preferences,
        language: language,
        prompt: hotwords.whisperPrompt
      )
    }
  }

  /// 把识别结果按自然发言边界固化为转录片段。
  private func append(_ recognition: TranscriptRecognitionResult, to meeting: MeetingRecord) {
    let paragraphs = NaturalTranscriptParagraphBuilder.paragraphs(from: recognition.fragments)
    for paragraph in paragraphs {
      meeting.transcriptSegments.append(
        TranscriptSegmentRecord(
          id: paragraph.id,
          startTime: paragraph.startTime,
          endTime: paragraph.endTime,
          speaker: paragraph.speaker,
          text: paragraph.text,
          confidence: paragraph.confidence,
          meeting: meeting
        )
      )
    }
  }

  /// 使用 Apple Speech 对音频文件做一次性整段转录。
  ///
  /// - Parameters:
  ///   - url: 已复制到沙盒内的音频文件。
  ///   - language: BCP 47 语言标记。
  /// - Returns: 识别全文与带时间片的原子片段。
  /// - 副作用：若授权状态为未决定，会触发系统语音识别授权弹窗
  ///   （SFSpeechRecognizer.requestAuthorization）。
  private func transcribe(
    url: URL,
    language: String,
    contextualStrings: [String] = []
  ) async throws -> TranscriptRecognitionResult {
    let authorization = SFSpeechRecognizer.authorizationStatus()
    let resolvedAuthorization: SFSpeechRecognizerAuthorizationStatus
    if authorization == .notDetermined {
      resolvedAuthorization = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status)
        }
      }
    } else {
      resolvedAuthorization = authorization
    }
    guard resolvedAuthorization == .authorized else {
      throw AudioImportError.permissionDenied
    }
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)) else {
      throw AudioImportError.unsupportedLanguage
    }

    // 以文件 URL 发起一次性识别；定稿、出错、超时三者只有第一个生效。
    // 识别器与任务要持有到结束：提前释放时系统可能不再回调。
    let gate = BackfillResultGate()
    let holder = BackfillTaskHolder()
    holder.recognizer = recognizer
    defer { holder.timeoutTask?.cancel() }
    let timeout = max(180, audioDuration(at: url) * 2)
    return try await withCheckedThrowingContinuation { continuation in
      holder.timeoutTask = Task {
        try? await Task.sleep(for: .seconds(timeout))
        guard !Task.isCancelled else { return }
        gate.finish {
          holder.task?.cancel()
          continuation.resume(throwing: AudioImportError.timedOut)
        }
      }
      let request = SFSpeechURLRecognitionRequest(url: url)
      request.shouldReportPartialResults = false
      request.addsPunctuation = true
      request.contextualStrings = Array(contextualStrings.prefix(100))
      holder.task = recognizer.recognitionTask(with: request) { result, error in
        if let result, result.isFinal {
          gate.finish {
            let transcription = result.bestTranscription
            let text = transcription.formattedString
            guard !text.isEmpty else {
              continuation.resume(throwing: AudioImportError.noTranscription)
              return
            }
            let fragments = transcription.segments.map { segment in
              TranscriptFragment(
                startTime: segment.timestamp,
                endTime: segment.timestamp + max(0.001, segment.duration),
                speaker: "Speaker 1",
                text: segment.substring,
                confidence: segment.confidence > 0 ? Double(segment.confidence) : nil
              )
            }
            let resolvedFragments = fragments.isEmpty
              ? NaturalTranscriptParagraphBuilder.timedFragments(
                text: text,
                startTime: 0,
                endTime: max(0.001, self.audioDuration(at: url)),
                speaker: "Speaker 1"
              )
              : fragments
            continuation.resume(returning: TranscriptRecognitionResult(
              text: text,
              fragments: resolvedFragments
            ))
          }
        } else if let error {
          gate.finish {
            // 没有归类为故障的只有「没检测到语音」和「已取消」，都等于没有文字。
            continuation.resume(
              throwing: SpeechIssue.classify(error).map(AudioImportError.speechFailed) ?? .noTranscription
            )
          }
        }
      }
    }
  }

  private func audioDuration(at url: URL) -> TimeInterval {
    guard let file = try? AVAudioFile(forReading: url), file.processingFormat.sampleRate > 0 else {
      return 0.001
    }
    return TimeInterval(file.length) / file.processingFormat.sampleRate
  }

  /// 把源音频复制到 Application Support/Imports（UUID 重命名避免覆盖）。
  ///
  /// - Parameter sourceURL: 源文件 URL。
  /// - Returns: 目标文件 URL。
  /// - 副作用：按需创建 Imports 目录并复制文件。
  private func copyIntoAppStorage(_ sourceURL: URL) throws -> URL {
    let root = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    )[0]
    let directory = root.appendingPathComponent("Imports", isDirectory: true)
    try FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true
    )
    let filename = "\(UUID().uuidString).\(sourceURL.pathExtension)"
    let destination = directory.appendingPathComponent(filename)
    try FileManager.default.copyItem(at: sourceURL, to: destination)
    return destination
  }
}
