import XCTest

@testable import MeetingAssistant

/// 录音/回放/问答移植的纯逻辑：时间戳回链解析、继续录音的时间轴平移、
/// 段落置信度、静音检测与倍速文案。
final class ChatCitationTests: XCTestCase {
  // MARK: - 时间戳回链

  func testCitationLabelsParseToSeconds() {
    XCTAssertEqual(ChatCitationParser.seconds(from: "03:12"), 192)
    XCTAssertEqual(ChatCitationParser.seconds(from: "75:01"), 4_501)
    XCTAssertEqual(ChatCitationParser.seconds(from: "1:02:03"), 3_723)
    XCTAssertEqual(ChatCitationParser.seconds(from: "01:02:03"), 3_723)
    // 秒/分越界不是时间戳。
    XCTAssertNil(ChatCitationParser.seconds(from: "12:75"))
    XCTAssertNil(ChatCitationParser.seconds(from: "1:61:00"))
    XCTAssertNil(ChatCitationParser.seconds(from: "abc"))
  }

  func testCitationLabelFormatsLikeTranscriptContext() {
    XCTAssertEqual(ChatCitationParser.label(for: 0), "00:00")
    XCTAssertEqual(ChatCitationParser.label(for: 192.9), "03:12")
    XCTAssertEqual(ChatCitationParser.label(for: 3_723), "1:02:03")
    // 格式化结果能被解析回去（上下文行 ↔ 回答回链同一格式）。
    for value in [0.0, 59, 600, 3_599, 3_600, 7_384] {
      XCTAssertEqual(
        ChatCitationParser.seconds(from: ChatCitationParser.label(for: value)),
        value
      )
    }
  }

  func testPiecesSplitTextAndCitationsWithoutLosingCharacters() {
    let text = "张三负责接口联调[03:12]，周五前交付[1:02:03]。见 [12:99] 与 [abc]"
    let pieces = ChatCitationParser.pieces(in: text)
    XCTAssertEqual(pieces, [
      .text("张三负责接口联调"),
      .citation(label: "03:12", seconds: 192),
      .text("，周五前交付"),
      .citation(label: "1:02:03", seconds: 3_723),
      .text("。见 [12:99] 与 [abc]"),
    ])
    XCTAssertEqual(ChatCitationParser.pieces(in: "没有引用"), [.text("没有引用")])
    XCTAssertEqual(ChatCitationParser.pieces(in: ""), [])
  }

  func testCitationURLRoundTrip() throws {
    let url = try XCTUnwrap(ChatCitationParser.url(for: 192))
    XCTAssertEqual(url.scheme, ChatCitationParser.urlScheme)
    XCTAssertEqual(ChatCitationParser.seconds(from: url), 192)
    XCTAssertNil(ChatCitationParser.seconds(from: URL(string: "https://example.com/?t=3")!))
  }

  func testAttributedAnswerLinksCitationsAndKeepsMarkdownText() {
    let attributed = ChatCitationParser.attributedAnswer("**决定**：采用方案 B [03:12]，待确认 [1:02:03]")
    let plain = String(attributed.characters)
    // 括号去掉、Markdown 标记被解析，正文不丢。
    XCTAssertEqual(plain, "决定：采用方案 B 03:12，待确认 1:02:03")
    let links = attributed.runs.compactMap { run -> (String, URL)? in
      guard let link = run.link else { return nil }
      return (String(attributed[run.range].characters), link)
    }
    XCTAssertEqual(links.map(\.0), ["03:12", "1:02:03"])
    XCTAssertEqual(links.map { ChatCitationParser.seconds(from: $0.1) }, [192, 3_723])
  }

  // MARK: - 问答上下文

  func testTranscriptContextKeepsLatestLinesWithTimestamps() {
    let lines = (0..<405).map {
      ChatTranscriptLine(startTime: TimeInterval($0 * 10), speaker: "我", text: "第\($0)段")
    }
    let text = MeetingChatStore.transcriptContextText(lines)
    XCTAssertTrue(text.hasPrefix("（仅保留最近 400 段，此前还有 5 段。）"))
    XCTAssertFalse(text.contains("第4段\n"))
    XCTAssertTrue(text.contains("[00:50] 我：第5段"))
    XCTAssertTrue(text.contains("[1:07:20] 我：第404段"))
    XCTAssertEqual(
      MeetingChatStore.transcriptContextText([]),
      "（本场会议还没有转写内容。）"
    )
  }

  func testChatSystemPromptCarriesMeetingMaterialsAndCitationRule() {
    let context = ChatMeetingContext(
      title: "产品周会",
      participants: ["我", "刘婷"],
      goal: "确认发布节奏",
      notes: "",
      summary: "本周完成灰度。",
      decisions: "采用方案 B",
      openQuestions: "",
      actionItems: ["- 接口联调（负责人：刘婷；截止：待确认）"],
      transcriptLines: [ChatTranscriptLine(startTime: 75, speaker: "刘婷", text: "我来负责联调。")]
    )
    let prompt = MeetingChatStore.chatSystemPrompt(context)
    XCTAssertTrue(prompt.contains("会议标题：产品周会"))
    XCTAssertTrue(prompt.contains("参与者：我、刘婷"))
    XCTAssertTrue(prompt.contains("会议目标：确认发布节奏"))
    XCTAssertTrue(prompt.contains("个人笔记：（无）"))
    XCTAssertTrue(prompt.contains("采用方案 B"))
    XCTAssertTrue(prompt.contains("[01:15] 刘婷：我来负责联调。"))
    XCTAssertTrue(prompt.contains("[mm:ss]"))
  }

  func testStoppedTurnKeepsOnlyRevealedText() {
    var turn = ChatTurn(role: "assistant", text: "", isStreaming: true)
    turn.appendTarget("已经生成的内容")
    _ = turn.revealOneCharacter()
    _ = turn.revealOneCharacter()
    turn.stop()
    XCTAssertTrue(turn.isStopped)
    XCTAssertFalse(turn.isStreaming)
    XCTAssertEqual(turn.displayedText, "已经")
    XCTAssertEqual(turn.remainingBuffer, 0)
  }

  // MARK: - 继续录音

  func testContinuationOffsetPrefersAudioDurationAndNeverOverlapsTranscript() {
    // 有原音频：以实际音频时长为准（回放对齐）。
    XCTAssertEqual(
      RecordingContinuation.timelineOffset(audioDuration: 125.4, meetingDuration: 125, lastSegmentEnd: 120),
      125.4
    )
    // 原音频缺失：退回会议时长。
    XCTAssertEqual(
      RecordingContinuation.timelineOffset(audioDuration: nil, meetingDuration: 300, lastSegmentEnd: 280),
      300
    )
    // 转录末尾晚于音频：新段落接在转录之后，绝不插到旧段落中间。
    XCTAssertEqual(
      RecordingContinuation.timelineOffset(audioDuration: 60, meetingDuration: 0, lastSegmentEnd: 64.5),
      64.5
    )
    // 新会议：从 0 开始。
    XCTAssertEqual(
      RecordingContinuation.timelineOffset(audioDuration: nil, meetingDuration: 0, lastSegmentEnd: nil),
      0
    )
    // 非法时长被忽略。
    XCTAssertEqual(
      RecordingContinuation.timelineOffset(audioDuration: .nan, meetingDuration: 42, lastSegmentEnd: nil),
      42
    )
  }

  func testNeedsMergeOnlyWhenThereIsSomethingToAppendTo() {
    XCTAssertFalse(RecordingContinuation.needsMerge(timelineOffset: 0, hasExistingAudio: false))
    XCTAssertTrue(RecordingContinuation.needsMerge(timelineOffset: 0, hasExistingAudio: true))
    XCTAssertTrue(RecordingContinuation.needsMerge(timelineOffset: 90, hasExistingAudio: false))
  }

  func testContinuedParagraphsShiftOntoMeetingTimeline() {
    let fragments = [
      TranscriptFragment(startTime: 0, endTime: 2, speaker: "我", text: "继续刚才的话题，", confidence: 0.9),
      TranscriptFragment(startTime: 2, endTime: 4, speaker: "我", text: "我们看下一步。", confidence: 0.5),
    ]
    let paragraphs = NaturalTranscriptParagraphBuilder.paragraphs(from: fragments)
    XCTAssertEqual(paragraphs.count, 1)
    let shifted = paragraphs.map { $0.shifted(by: 125) }
    XCTAssertEqual(shifted[0].startTime, 125)
    XCTAssertEqual(shifted[0].endTime, 129)
    XCTAssertEqual(shifted[0].id, paragraphs[0].id)
    XCTAssertEqual(shifted[0].text, paragraphs[0].text)
    XCTAssertEqual(paragraphs[0].shifted(by: 0), paragraphs[0])
  }

  // MARK: - 置信度

  func testParagraphConfidenceIsCharacterWeightedAverage() throws {
    let merged = NaturalTranscriptParagraphBuilder.paragraphs(from: [
      // 4 个字 × 0.9 + 2 个字 × 0.3 → (3.6 + 0.6) / 6 = 0.7
      TranscriptFragment(startTime: 0, endTime: 1, speaker: "我", text: "先看目标", confidence: 0.9),
      TranscriptFragment(startTime: 1, endTime: 2, speaker: "我", text: "再说", confidence: 0.3),
    ])
    XCTAssertEqual(merged.count, 1)
    XCTAssertEqual(try XCTUnwrap(merged[0].confidence), 0.7, accuracy: 0.0001)

    // 只有部分片段带置信度：只统计带的那部分。
    let partial = NaturalTranscriptParagraphBuilder.paragraphs(from: [
      TranscriptFragment(startTime: 0, endTime: 1, speaker: "我", text: "先看目标"),
      TranscriptFragment(startTime: 1, endTime: 2, speaker: "我", text: "再说", confidence: 0.4),
    ])
    XCTAssertEqual(try XCTUnwrap(partial[0].confidence), 0.4, accuracy: 0.0001)

    // 没有任何置信度：nil（不被误判为低置信）。
    let unknown = NaturalTranscriptParagraphBuilder.paragraphs(from: [
      TranscriptFragment(startTime: 0, endTime: 1, speaker: "我", text: "没有置信度"),
    ])
    XCTAssertNil(unknown[0].confidence)
  }

  // MARK: - 静音检测

  func testSilentMicrophoneDetectorNeedsSixQuietSecondsAndResetsOnSound() {
    var detector = SilentMicrophoneDetector()
    for _ in 0..<5 {
      XCTAssertFalse(detector.record(peakLevel: 0))
    }
    XCTAssertTrue(detector.record(peakLevel: 0))
    XCTAssertTrue(detector.record(peakLevel: 0.001))
    // 一有声音立即复位。
    XCTAssertFalse(detector.record(peakLevel: 0.2))
    XCTAssertEqual(detector.silentSeconds, 0)
  }

  // MARK: - 回放倍速

  func testPlaybackRateLadderAndLabels() {
    XCTAssertEqual(MeetingPlayer.rateLadder, [0.75, 1, 1.25, 1.5, 2, 3])
    XCTAssertEqual(MeetingPlayer.rateLabel(0.75), "0.75×")
    XCTAssertEqual(MeetingPlayer.rateLabel(1), "1×")
    XCTAssertEqual(MeetingPlayer.rateLabel(1.25), "1.25×")
    XCTAssertEqual(MeetingPlayer.rateLabel(1.5), "1.5×")
    XCTAssertEqual(MeetingPlayer.rateLabel(3), "3×")
  }
}
