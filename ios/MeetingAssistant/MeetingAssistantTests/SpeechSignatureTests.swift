//
//  SpeechSignatureTests.swift
//  MeetingAssistantTests
//

import XCTest

@testable import MeetingAssistant

final class SpeechSignatureTests: XCTestCase {
  func testEmptyTranscriptHasNoSignature() {
    XCTAssertEqual(SpeechSignature.densities(spans: [], duration: 600, buckets: 10), [])
    XCTAssertEqual(
      SpeechSignature.densities(spans: [.init(start: 0, end: 10, characters: 20)], duration: 0, buckets: 0),
      []
    )
  }

  func testDenseStretchPeaksAndSilenceStaysZero() {
    // 0–10 秒说了 100 字，50–60 秒说了 25 字，中间安静。
    let spans: [SpeechSignature.Span] = [
      .init(start: 0, end: 10, characters: 100),
      .init(start: 50, end: 60, characters: 25),
    ]
    let values = SpeechSignature.densities(spans: spans, duration: 60, buckets: 6)
    XCTAssertEqual(values.count, 6)
    XCTAssertEqual(values[0], 1, accuracy: 0.0001)
    XCTAssertEqual(values[2], 0)
    // 平方根压缩：四分之一的字数显示为一半高度，安静段之外的发言仍清晰可见。
    XCTAssertEqual(values[5], 0.5, accuracy: 0.0001)
  }

  func testSpanAcrossBucketsIsSplitByOverlap() {
    let values = SpeechSignature.densities(
      spans: [.init(start: 5, end: 15, characters: 40)], duration: 20, buckets: 2
    )
    XCTAssertEqual(values, [1, 1])
  }

  func testTranscriptLongerThanRecordedDurationExtendsTimeline() {
    let values = SpeechSignature.densities(
      spans: [.init(start: 90, end: 100, characters: 10)], duration: 50, buckets: 10
    )
    XCTAssertEqual(values.last, 1)
    XCTAssertEqual(values.first, 0)
  }
}
