//
//  SpeechIssueTests.swift
//  MeetingAssistantTests
//

import XCTest

@testable import MeetingAssistant

final class SpeechIssueTests: XCTestCase {
  private let start = Date(timeIntervalSince1970: 0)

  private func issue(_ domain: String, _ code: Int) -> SpeechIssue? {
    .classify(NSError(domain: domain, code: code))
  }

  func testClassifiesSystemErrors() {
    XCTAssertEqual(issue("kLSRErrorDomain", 201), .dictationDisabled)
    XCTAssertEqual(issue("kAFAssistantErrorDomain", 209), .busy)
    XCTAssertEqual(issue(NSURLErrorDomain, -1009), .offline)
    XCTAssertEqual(issue("kLSRErrorDomain", 300), .unavailable(code: "kLSRErrorDomain 300"))
    // 没人说话、主动取消不是故障。
    XCTAssertNil(issue("kAFAssistantErrorDomain", 1110))
    XCTAssertNil(issue("kLSRErrorDomain", 301))
  }

  func testUnknownErrorKeepsSystemCodeInBothMessages() {
    let issue = SpeechIssue.unavailable(code: "kLSRErrorDomain 300")
    XCTAssertTrue(issue.liveMessage.contains("kLSRErrorDomain 300"))
    XCTAssertTrue(issue.fileMessage.contains("kLSRErrorDomain 300"))
  }

  /// 回归：连续快速失败后必须一直有下一次重试，不能停在「识别还在进行」的假象里。
  func testKeepsRetryingWithCappedDelay() {
    var policy = SpeechRetryPolicy()
    var now = start
    var delays: [TimeInterval] = []
    for _ in 0..<7 {
      policy.streamEnded(issue: .unavailable(code: "x 1"), producedText: false, streamAge: 0, now: now)
      let next = policy.nextAttempt!
      delays.append(next.timeIntervalSince(now))
      XCTAssertFalse(policy.isDue(at: now))
      XCTAssertTrue(policy.isDue(at: next))
      now = next
    }
    XCTAssertEqual(delays, [1, 2, 4, 8, 10, 10, 10])
  }

  func testTransientFailureStaysQuietUntilSecondTime() {
    var policy = SpeechRetryPolicy()
    policy.streamEnded(issue: .offline, producedText: false, streamAge: 0, now: start)
    XCTAssertNil(policy.visibleIssue)
    policy.streamEnded(issue: .offline, producedText: false, streamAge: 0, now: start)
    XCTAssertEqual(policy.visibleIssue, .offline)
    policy.recovered()
    XCTAssertNil(policy.visibleIssue)
    XCTAssertEqual(policy.failures, 0)
  }

  func testUserActionIssuesShowImmediately() {
    for issue in [SpeechIssue.permissionDenied, .languageUnsupported, .dictationDisabled] {
      var policy = SpeechRetryPolicy()
      policy.streamEnded(issue: issue, producedText: false, streamAge: 0, now: start)
      XCTAssertEqual(policy.visibleIssue, issue)
    }
  }

  /// 出过字的流到时长上限、或安静太久：立刻接上，不提示。
  func testNormalStreamEndReconnectsAtOnce() {
    var policy = SpeechRetryPolicy()
    policy.streamEnded(issue: .unavailable(code: "x 1"), producedText: true, streamAge: 60, now: start)
    XCTAssertTrue(policy.isDue(at: start))
    XCTAssertNil(policy.visibleIssue)
    policy.streamEnded(issue: nil, producedText: false, streamAge: 30, now: start)
    XCTAssertTrue(policy.isDue(at: start))
    // 刚开就结束的空流隔一秒再开，防止空转。
    policy.streamEnded(issue: nil, producedText: false, streamAge: 0, now: start)
    XCTAssertFalse(policy.isDue(at: start))
  }
}
