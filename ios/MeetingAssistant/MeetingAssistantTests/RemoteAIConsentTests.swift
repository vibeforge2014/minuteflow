//
//  RemoteAIConsentTests.swift
//  MeetingAssistantTests
//
//  第三方 AI 授权：记录与撤回、并发询问，以及四类发送入口在未同意时都不发请求。
//

import SwiftData
import XCTest

@testable import MeetingAssistant

@MainActor
final class RemoteAIConsentTests: XCTestCase {
  private var defaults: UserDefaults!
  private var suiteName = ""
  private var savedKeys: [String: String?] = [:]
  private var originalShared: RemoteAIConsent!

  override func setUp() async throws {
    suiteName = "RemoteAIConsentTests.\(UUID().uuidString)"
    defaults = UserDefaults(suiteName: suiteName)
    originalShared = RemoteAIConsent.shared
    for account in [KeychainService.summaryAPIKeyAccount, KeychainService.transcriptionAPIKeyAccount] {
      savedKeys[account] = try KeychainService().load(account: account)
      try KeychainService().save("test-key", account: account)
    }
    CountingProtocol.requestCount = 0
  }

  override func tearDown() async throws {
    RemoteAIConsent.shared = originalShared
    for (account, value) in savedKeys {
      if let value { try KeychainService().save(value, account: account) } else { try KeychainService().remove(account: account) }
    }
    defaults.removePersistentDomain(forName: suiteName)
  }

  private final class Log { var asked: [String] = [] }

  private func makeConsent(_ answer: RemoteAIConsent.Answer, log: Log = Log()) -> RemoteAIConsent {
    RemoteAIConsent(defaults: defaults) { kind, origin in
      log.asked.append("\(kind.rawValue)|\(origin)")
      try? await Task.sleep(for: .milliseconds(20))
      return answer
    }
  }

  private func makePreferences() -> AppPreferences {
    let preferences = AppPreferences(defaults: defaults)
    preferences.summaryProvider = .openAICompatible
    preferences.summaryBaseURL = "https://consent.invalid/v1"
    preferences.summaryModel = "test-model"
    preferences.transcriptionProvider = .remoteWhisper
    preferences.transcriptionBaseURL = "https://whisper.invalid/v1"
    return preferences
  }

  private func assertDeclined(_ work: () async throws -> Void, line: UInt = #line) async {
    do {
      try await work()
      XCTFail("未同意时不应继续", line: line)
    } catch {
      guard case RemoteAIConsentError.declined = error else {
        return XCTFail("应为未同意，实际：\(error)", line: line)
      }
    }
  }

  // MARK: - 记录

  func testOriginIgnoresPathCaseAndDefaultPort() {
    XCTAssertEqual(RemoteAIConsent.origin(of: " https://API.OpenAI.com:443/v1/ "), "https://api.openai.com")
    XCTAssertEqual(RemoteAIConsent.origin(of: "http://192.168.1.2:3000/v1"), "http://192.168.1.2:3000")
    XCTAssertNotEqual(RemoteAIConsent.origin(of: "http://a.com"), RemoteAIConsent.origin(of: "https://a.com"))
    XCTAssertNil(RemoteAIConsent.origin(of: "api.openai.com/v1"))
    XCTAssertNil(RemoteAIConsent.origin(of: ""))
  }

  func testConsentPersistsAndIsAskedOnlyOnce() async throws {
    let log = Log()
    let consent = makeConsent(.allowed, log: log)
    try await consent.require(.text, baseURL: "https://a.com/v1")
    try await consent.require(.text, baseURL: "https://A.com/other")
    XCTAssertEqual(log.asked, ["text|https://a.com"])
    let reloaded = makeConsent(.declined, log: log)
    try await reloaded.require(.text, baseURL: "https://a.com/v1")
    XCTAssertEqual(log.asked.count, 1)
  }

  func testOtherServiceAndOtherDataKindAskAgain() async throws {
    let log = Log()
    let consent = makeConsent(.allowed, log: log)
    try await consent.require(.text, baseURL: "https://a.com/v1")
    XCTAssertFalse(consent.isGranted(.audio, baseURL: "https://a.com/v1"))
    XCTAssertFalse(consent.isGranted(.text, baseURL: "https://b.com/v1"))
    try await consent.require(.audio, baseURL: "https://a.com/v1")
    try await consent.require(.text, baseURL: "https://b.com/v1")
    XCTAssertEqual(log.asked, ["text|https://a.com", "audio|https://a.com", "text|https://b.com"])
  }

  func testDeclineIsNotRememberedAndRevokeAsksAgain() async throws {
    let log = Log()
    let declining = makeConsent(.declined, log: log)
    await assertDeclined { try await declining.require(.text, baseURL: "https://a.com") }
    await assertDeclined { try await declining.require(.text, baseURL: "https://a.com") }
    XCTAssertEqual(log.asked.count, 2)
    XCTAssertTrue(declining.grants.isEmpty)

    let allowing = makeConsent(.allowed, log: log)
    try await allowing.require(.text, baseURL: "https://a.com")
    allowing.revoke(try XCTUnwrap(allowing.grants.first))
    XCTAssertFalse(allowing.isGranted(.text, baseURL: "https://a.com"))
    XCTAssertFalse(makeConsent(.declined).isGranted(.text, baseURL: "https://a.com"))
  }

  func testConcurrentRequestsShareOnePrompt() async throws {
    let log = Log()
    let consent = makeConsent(.allowed, log: log)
    async let first: Void = consent.require(.text, baseURL: "https://a.com")
    async let second: Void = consent.require(.text, baseURL: "https://a.com/v1")
    async let third: Void = consent.require(.text, baseURL: "https://a.com/v2")
    _ = try await (first, second, third)
    XCTAssertEqual(log.asked.count, 1)
  }

  func testPromptNamesServiceAndDataBeingSent() {
    XCTAssertEqual(
      RemoteAIConsentPrompt.title(for: "https://api.deepseek.com"),
      "允许把会议内容发送给 DeepSeek（api.deepseek.com）？")
    XCTAssertTrue(RemoteAIConsentPrompt.title(for: "https://ai.example.com").contains("ai.example.com"))
    XCTAssertTrue(RemoteAIConsentPrompt.message(for: .text).contains("录音不会发送"))
    XCTAssertTrue(RemoteAIConsentPrompt.message(for: .audio).contains("录音文件"))
  }

  // MARK: - 发送入口

  func testSummaryRequestIsBlockedUntilAllowed() async throws {
    let preferences = makePreferences()
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CountingProtocol.self]

    let blocked = SummaryService(sessionConfiguration: configuration, consent: makeConsent(.declined))
    await assertDeclined {
      _ = try await blocked.completeJSON(system: "s", user: "u", preferences: preferences, isFinal: true)
    }
    XCTAssertEqual(CountingProtocol.requestCount, 0)

    let allowed = SummaryService(sessionConfiguration: configuration, consent: makeConsent(.allowed))
    let json = try await allowed.completeJSON(system: "s", user: "u", preferences: preferences, isFinal: true)
    XCTAssertEqual(json, "{}")
    XCTAssertEqual(CountingProtocol.requestCount, 1)
  }

  func testVisualSummaryIsBlocked() async throws {
    let preferences = makePreferences()
    preferences.visualSummaryEnabled = true
    preferences.markVisualSummaryVerified()
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CountingProtocol.self]
    let service = SummaryService(sessionConfiguration: configuration, consent: makeConsent(.declined))
    let draft = try JSONDecoder().decode(SummaryDraft.self, from: Data(#"{"keyPoints":["结论"]}"#.utf8))
    await assertDeclined {
      _ = try await service.generateVisualSummary(
        title: "t", participants: [], summary: draft, sourceSummaryUpdatedAt: .now, preferences: preferences)
    }
    XCTAssertEqual(CountingProtocol.requestCount, 0)
  }

  func testChatCorrectionRunnerAndWhisperAreBlocked() async throws {
    let log = Log()
    RemoteAIConsent.shared = makeConsent(.declined, log: log)
    let preferences = makePreferences()
    let container = try ModelContainer(
      for: MeetingRecord.self, TranscriptSegmentRecord.self, ActionItemRecord.self, MeetingTopic.self,
      configurations: ModelConfiguration(isStoredInMemoryOnly: true))
    let meeting = MeetingRecord(title: "授权测试", status: .completed)
    container.mainContext.insert(meeting)
    meeting.transcriptSegments.append(
      TranscriptSegmentRecord(startTime: 0, endTime: 2, speaker: "我", text: "测试内容", meeting: meeting))

    let store = MeetingChatStore()
    await assertDeclined { try await store.send(question: "谁负责？", meeting: meeting, preferences: preferences) }
    XCTAssertTrue(store.turns(for: meeting.id).isEmpty)

    await assertDeclined {
      _ = try await TranscriptCorrectionService.run(meeting: meeting, preferences: preferences) { _, _ in }
    }

    // 纪要流水线先问一次；不能因为自动校对忽略失败而再问第二次。
    let before = log.asked.count
    await assertDeclined {
      try await MeetingSummaryRunner.run(
        meeting: meeting, template: .general, liveTail: "", context: container.mainContext, preferences: preferences
      ) { _ in }
    }
    XCTAssertEqual(log.asked.count, before + 1)

    await assertDeclined {
      _ = try await RemoteWhisperService().transcribe(
        audioURL: URL(fileURLWithPath: "/dev/null"), preferences: preferences)
    }
    XCTAssertEqual(log.asked.last, "audio|https://whisper.invalid")
  }
}

/// 只计数并返回空 JSON 对象，不联网。
private final class CountingProtocol: URLProtocol {
  nonisolated(unsafe) static var requestCount = 0

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    Self.requestCount += 1
    let response = HTTPURLResponse(
      url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(#"{"choices":[{"message":{"content":"{}"}}]}"#.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}
