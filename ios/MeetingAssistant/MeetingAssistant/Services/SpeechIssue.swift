//
//  SpeechIssue.swift
//  MeetingAssistant
//
//  系统语音识别用不了的原因，以及录音中断掉后的重试节奏。都是纯逻辑，便于单测。
//  所属层：服务层（RecordingCoordinator 与 AudioImportCoordinator 共用）。
//

import Foundation

/// 系统语音识别用不了的原因。未归类的错误带上系统的错误域与代码，方便对照排查。
enum SpeechIssue: Equatable {
  case permissionDenied
  case languageUnsupported
  /// 系统设置里没有打开听写；SFSpeechRecognizer 依赖它。
  case dictationDisabled
  /// 系统正在识别另一段音频：同一时刻只允许一个识别任务。
  case busy
  case offline
  case unavailable(code: String?)

  /// 把识别错误归类；返回 nil 表示不是故障（没人说话、任务被主动取消）。
  static func classify(_ error: Error) -> SpeechIssue? {
    let error = error as NSError
    if error.domain == NSURLErrorDomain { return .offline }
    switch (error.domain, error.code) {
    // 没有检测到语音 / 任务已取消。
    case ("kAFAssistantErrorDomain", 1110), ("kAFAssistantErrorDomain", 216), ("kLSRErrorDomain", 301):
      return nil
    case ("kLSRErrorDomain", 201):
      return .dictationDisabled
    case ("kAFAssistantErrorDomain", 209):
      return .busy
    default:
      return .unavailable(code: "\(error.domain) \(error.code)")
    }
  }

  /// 重试也不会自己好的原因：第一次出现就提示。
  var needsUserAction: Bool {
    switch self {
    case .permissionDenied, .languageUnsupported, .dictationDisabled: true
    case .busy, .offline, .unavailable: false
    }
  }

  /// 录音中的提示。权限只能在录完后改：在系统设置里改权限会让系统结束应用。
  var liveMessage: String {
    switch self {
    case .permissionDenied:
      "没有语音识别权限。录音照常保存；结束后在系统设置里允许 MinuteFlow 使用语音识别，再重新转录。"
    case .languageUnsupported:
      "系统不支持当前的转录语言。录音照常保存；结束后换一种语言，再重新转录。"
    case .dictationDisabled:
      "系统听写没有打开。到系统「设置 → 通用 → 键盘」打开「启用听写」，转写会自动恢复。"
    case .busy:
      "系统正在识别另一段音频，完成后转写会自动恢复。录音照常保存。"
    case .offline:
      "连不上 Apple 的语音识别服务，正在自动重试。录音照常保存。"
    case .unavailable(let code):
      "系统语音识别暂时用不了\(Self.suffix(code))，正在自动重试。录音照常保存，结束后可以重新转录。"
    }
  }

  /// 导入、重新转录失败时的提示。
  var fileMessage: String {
    switch self {
    case .permissionDenied:
      "没有语音识别权限。请在系统设置里允许 MinuteFlow 使用语音识别，再重试。"
    case .languageUnsupported:
      "系统不支持当前的转录语言，请换一种语言再重试。"
    case .dictationDisabled:
      "系统听写没有打开。请到系统「设置 → 通用 → 键盘」打开「启用听写」，再重试。"
    case .busy:
      "系统正在识别另一段音频（例如正在录音），请等它完成后再重试。"
    case .offline:
      "连不上 Apple 的语音识别服务，请检查网络后重试。"
    case .unavailable(let code):
      "系统语音识别没有成功\(Self.suffix(code))。请稍后重试，或在「设置 → 转录设置」里改用在线服务。"
    }
  }

  private static func suffix(_ code: String?) -> String {
    code.map { "（\($0)）" } ?? ""
  }
}

/// 录音中识别断掉后的重试节奏：一直重试到录音结束，间隔逐步拉长但不超过 10 秒，
/// 一出字就清零。
struct SpeechRetryPolicy: Equatable {
  private static let delays: [TimeInterval] = [1, 2, 4, 8, 10]

  /// 连续多少次没出字就断掉。
  private(set) var failures = 0
  /// 应当告诉用户的原因；nil 表示正常或还在悄悄重试。
  private(set) var visibleIssue: SpeechIssue?
  private(set) var nextAttempt: Date?

  /// 识别流断掉。`producedText` 是这一条流出过字（例如到了系统的单次时长上限），
  /// `issue` 为 nil 表示不是故障；这两种都尽快接上，只防止空转。
  mutating func streamEnded(issue: SpeechIssue?, producedText: Bool, streamAge: TimeInterval, now: Date) {
    if producedText { recovered() }
    guard let issue else {
      nextAttempt = now.addingTimeInterval(streamAge >= 1 ? 0 : 1)
      return
    }
    if producedText, !issue.needsUserAction {
      nextAttempt = now
      return
    }
    failures += 1
    nextAttempt = now.addingTimeInterval(Self.delays[min(failures, Self.delays.count) - 1])
    if issue.needsUserAction || failures >= 2 { visibleIssue = issue }
  }

  mutating func recovered() {
    failures = 0
    visibleIssue = nil
  }

  func isDue(at now: Date) -> Bool {
    nextAttempt.map { now >= $0 } ?? true
  }
}
