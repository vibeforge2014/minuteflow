import SwiftData
import XCTest

@testable import MeetingAssistant

final class TranscriptCorrectionTests: XCTestCase {
  // MARK: - 安全护栏

  func testGuardAcceptsHomophoneFix() {
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "我们下周把青流程走完", corrected: "我们下周把审批流程走完"),
      .accepted
    )
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "这个接口用的是迪普西克的模型", corrected: "这个接口用的是DeepSeek的模型"),
      .accepted
    )
  }

  func testGuardRejectsUnchangedAndEmpty() {
    XCTAssertEqual(TranscriptCorrectionGuard.validate(original: "保持原样", corrected: "保持原样"), .rejected(.unchanged))
    XCTAssertEqual(TranscriptCorrectionGuard.validate(original: "有内容", corrected: "  "), .rejected(.empty))
  }

  func testGuardRejectsNumericChanges() {
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "预算控制在30万以内", corrected: "预算控制在50万以内"),
      .rejected(.numericMismatch)
    )
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "三天之内给到初稿", corrected: "五天之内给到初稿"),
      .rejected(.numericMismatch)
    )
    // 「三天」与「3天」视为同一数值，不误拦。
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "三天之内给到初稿吧", corrected: "3天之内给到初稿吧"),
      .accepted
    )
  }

  func testGuardRejectsNegationFlip() {
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "这个版本先不上线", corrected: "这个版本先上线了"),
      .rejected(.negationFlip)
    )
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "我们决定上线这个功能", corrected: "我们决定没上线这个功能"),
      .rejected(.negationFlip)
    )
  }

  func testGuardRejectsLengthDrift() {
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(
        original: "然后呢我们这边大概就是说先把那个首页的改版给做掉",
        corrected: "先做首页改版"
      ),
      .rejected(.lengthDrift)
    )
  }

  func testGuardAllowsGlossaryAliasWithDigits() {
    let aliases = [HotwordAlias(alias: "尔开", canonical: "二开", matchedInText: true)]
    // 没有热词时：「二」是新增数值，拦截。
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(original: "这块需要尔开一下", corrected: "这块需要二开一下"),
      .rejected(.numericMismatch)
    )
    // 热词表明确「尔开→二开」：放行。
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(
        original: "这块需要尔开一下",
        corrected: "这块需要二开一下",
        allowedHotwords: ["二开"],
        allowedAliases: aliases
      ),
      .accepted
    )
    // 热词放行不掩盖正文里的数值改动。
    XCTAssertEqual(
      TranscriptCorrectionGuard.validate(
        original: "这块需要尔开，预计3天",
        corrected: "这块需要二开，预计5天",
        allowedHotwords: ["二开"],
        allowedAliases: aliases
      ),
      .rejected(.numericMismatch)
    )
  }

  func testChineseNumberNormalization() {
    XCTAssertEqual(TranscriptCorrectionGuard.normalizeChineseNumber("三十五"), "35")
    XCTAssertEqual(TranscriptCorrectionGuard.normalizeChineseNumber("二零二六年"), "2026年")
    XCTAssertEqual(TranscriptCorrectionGuard.normalizeChineseNumber("十天"), "10天")
    XCTAssertEqual(TranscriptCorrectionGuard.normalizeChineseNumber("三万"), "30000")
  }

  // MARK: - 批次规划

  func testWindowPlanningRespectsSegmentAndCharLimits() {
    let segments = (0..<45).map { CorrectionSegment(text: "第\($0)段内容") }
    let windows = TranscriptCorrectionPlanner.windows(for: segments)
    XCTAssertEqual(windows.map(\.target.count), [20, 20, 5])
    XCTAssertTrue(windows[0].context.isEmpty)
    XCTAssertEqual(windows[1].context.map(\.id), segments[17..<20].map(\.id))
    XCTAssertEqual(windows[2].context.count, 3)

    let long = (0..<6).map { _ in CorrectionSegment(text: String(repeating: "长", count: 900)) }
    let charWindows = TranscriptCorrectionPlanner.windows(for: long)
    XCTAssertEqual(charWindows.map(\.target.count), [2, 2, 2])
  }

  func testWindowPlanningSkipsProvisionalAndBlankSegments() {
    let segments = [
      CorrectionSegment(text: "定稿"),
      CorrectionSegment(text: "   "),
      CorrectionSegment(text: "临时", isFinal: false),
      CorrectionSegment(text: "又一段"),
    ]
    let windows = TranscriptCorrectionPlanner.windows(for: segments)
    XCTAssertEqual(windows.count, 1)
    XCTAssertEqual(windows[0].target.map(\.text), ["定稿", "又一段"])
    XCTAssertTrue(TranscriptCorrectionPlanner.windows(for: []).isEmpty)
  }

  func testPromptFlagsLowConfidenceOnlyInTarget() {
    let context = CorrectionSegment(speaker: "我", text: "前文", confidence: 0.2)
    let target = CorrectionSegment(speaker: "刘婷", text: "待校对", confidence: 0.3)
    let prompt = TranscriptCorrectionPlanner.prompt(
      title: "周会",
      participants: ["刘婷"],
      hotwords: ["二开"],
      aliases: [HotwordAlias(alias: "尔开", canonical: "二开", matchedInText: false)],
      window: CorrectionWindow(context: [context], target: [target]),
      label: { $0.id == context.id ? "1" : "2" }
    )
    XCTAssertTrue(prompt.contains("[1] 我: 前文"))
    XCTAssertTrue(prompt.contains("[2] [低置信] 刘婷: 待校对"))
    XCTAssertTrue(prompt.contains("尔开→二开"))
  }

  func testParseCorrectionsToleratesWrappers() {
    let raw = """
      <think>想一想</think>
      ```json
      {"corrections":[{"id":"[3]","text":"甲"},{"id":4,"text":"乙"},{"id":"5"}]}
      ```
      """
    XCTAssertEqual(TranscriptCorrectionPlanner.parseCorrections(raw), ["3": "甲", "4": "乙"])
    XCTAssertEqual(TranscriptCorrectionPlanner.parseCorrections("{\"corrections\":[]}"), [:])
    XCTAssertNil(TranscriptCorrectionPlanner.parseCorrections("不是 JSON"))
  }

  func testOutcomeMessages() {
    XCTAssertEqual(CorrectionOutcome(corrected: 0, rejected: 0, skippedEdited: 0, failedBatches: 0).message, "未发现明显错误")
    XCTAssertEqual(
      CorrectionOutcome(corrected: 0, rejected: 2, skippedEdited: 0, failedBatches: 0).message,
      "未采纳修改：安全护栏拦截 2 处"
    )
    XCTAssertEqual(
      CorrectionOutcome(corrected: 3, rejected: 1, skippedEdited: 0, failedBatches: 0).message,
      "已校对：修正 3 段，安全护栏拦截 1 处"
    )
  }

  // MARK: - 合并

  func testMergeSkipsSegmentsEditedDuringRequest() {
    let a = UUID(), b = UUID(), c = UUID(), gone = UUID()
    let plan = TranscriptCorrectionMerge.mergeable(
      edits: [a: "甲改", b: "乙改", c: "丙", gone: "无"],
      before: [a: "甲", b: "乙", c: "丙", gone: "无原"],
      current: [a: "甲", b: "乙（用户改过）", c: "丙"]
    )
    XCTAssertEqual(plan.apply, [a: "甲改"])
    XCTAssertEqual(plan.skipped, 1)
  }

  @MainActor
  func testApplyCorrectionsKeepsRawTextAndUndo() throws {
    let (container, meeting) = try makeMeeting(texts: ["青流程", "保持", "用户在改"])
    _ = container
    let segments = meeting.orderedSegments
    let before = Dictionary(uniqueKeysWithValues: segments.map { ($0.id, $0.text) })
    segments[2].text = "用户已经改了"

    let result = TranscriptEditing.applyCorrections(
      [segments[0].id: "审批流程", segments[2].id: "AI 版本"],
      before: before,
      to: segments
    )
    XCTAssertEqual(result.snapshot.segmentCount, 1)
    XCTAssertEqual(result.skippedEdited, 1)
    XCTAssertEqual(segments[0].text, "审批流程")
    XCTAssertEqual(segments[0].rawText, "青流程")
    XCTAssertTrue(segments[0].isCorrected)
    XCTAssertEqual(segments[2].text, "用户已经改了")

    // 恢复原稿：回到 rawText 并清除标记。
    let restore = try XCTUnwrap(TranscriptEditing.restoreOriginal(segments[0]))
    XCTAssertEqual(segments[0].text, "青流程")
    XCTAssertNil(segments[0].rawText)
    XCTAssertFalse(segments[0].isCorrected)
    // 撤销恢复：校对结果与标记回来。
    XCTAssertEqual(TranscriptEditing.undo(restore, in: segments), UndoOutcome(restored: 1, skipped: 0))
    XCTAssertEqual(segments[0].text, "审批流程")
    XCTAssertEqual(segments[0].rawText, "青流程")
    XCTAssertTrue(segments[0].isCorrected)
  }

  // MARK: - 查找替换

  func testFindIsCaseInsensitiveAndLiteral() {
    XCTAssertEqual(TranscriptFind.count(of: "api", in: "API 与 Api 还有 api"), 3)
    XCTAssertEqual(TranscriptFind.replacing("api", with: "$&", in: "API 和 api").text, "$& 和 $&")
    XCTAssertEqual(TranscriptFind.replacing("aa", with: "b", in: "aaaa").count, 2)
    let second = TranscriptFind.replacing("x", with: "Y", in: "x-x-x", occurrence: 1)
    XCTAssertEqual(second.text, "x-Y-x")
    XCTAssertEqual(second.count, 1)
    XCTAssertEqual(TranscriptFind.replacing("", with: "Y", in: "abc").count, 0)
  }

  @MainActor
  func testReplaceAllAndUndoSkipsLaterEdits() throws {
    let (container, meeting) = try makeMeeting(texts: ["ToB 方案", "tob 和 TOB", "无关"])
    _ = container
    let segments = meeting.orderedSegments

    let preview = TranscriptEditing.replacePreview(needle: "tob", in: segments)
    XCTAssertEqual(preview.segments, 2)
    XCTAssertEqual(preview.occurrences, 3)

    let snapshot = TranscriptEditing.replaceAll(needle: "tob", with: "B 端", in: segments)
    XCTAssertEqual(snapshot.segmentCount, 2)
    XCTAssertEqual(snapshot.occurrences, 3)
    XCTAssertEqual(segments[0].text, "B 端 方案")
    XCTAssertEqual(segments[1].text, "B 端 和 B 端")

    // 替换后用户又改了第二段：撤销只回滚第一段。
    segments[1].text = "用户重写"
    let outcome = TranscriptEditing.undo(snapshot, in: segments)
    XCTAssertEqual(outcome, UndoOutcome(restored: 1, skipped: 1))
    XCTAssertEqual(segments[0].text, "ToB 方案")
    XCTAssertEqual(segments[1].text, "用户重写")
    XCTAssertEqual(segments[2].text, "无关")
  }

  @MainActor
  func testEditMarksSummaryStaleOnlyAfterSummary() throws {
    let (container, meeting) = try makeMeeting(texts: ["一段"])
    _ = container
    TranscriptEditing.markTranscriptEdited(meeting)
    XCTAssertFalse(meeting.summaryIsStale)
    meeting.lastSummaryAt = .now
    TranscriptEditing.markTranscriptEdited(meeting)
    XCTAssertTrue(meeting.summaryIsStale)
  }

  // MARK: - 发言人

  @MainActor
  func testSpeakerMergeAndUndo() throws {
    let (container, meeting) = try makeMeeting(
      texts: ["a", "b", "c", "d"],
      speakers: ["Speaker 1", "刘婷", "Speaker 1", "Speaker 2"]
    )
    _ = container
    let segments = meeting.orderedSegments
    XCTAssertEqual(
      TranscriptEditing.speakerTallies(segments),
      [
        SpeakerTally(name: "Speaker 1", count: 2),
        SpeakerTally(name: "刘婷", count: 1),
        SpeakerTally(name: "Speaker 2", count: 1),
      ]
    )

    let changed = TranscriptEditing.reassignSpeaker(from: "Speaker 1", to: "刘婷", in: segments)
    XCTAssertEqual(changed.count, 2)
    XCTAssertEqual(
      TranscriptEditing.speakerTallies(meeting.orderedSegments),
      [SpeakerTally(name: "刘婷", count: 3), SpeakerTally(name: "Speaker 2", count: 1)]
    )
    // 空名与同名不改动。
    XCTAssertTrue(TranscriptEditing.reassignSpeaker(from: "刘婷", to: "  ", in: segments).isEmpty)
    XCTAssertTrue(TranscriptEditing.reassignSpeaker(from: "刘婷", to: "刘婷", in: segments).isEmpty)

    XCTAssertEqual(TranscriptEditing.undoReassign(ids: changed, from: "Speaker 1", to: "刘婷", in: segments), 2)
    XCTAssertEqual(segments.map(\.speaker), ["Speaker 1", "刘婷", "Speaker 1", "Speaker 2"])
  }

  func testRosterMergePreview() {
    let tallies = [SpeakerTally(name: "A", count: 2), SpeakerTally(name: "B", count: 1)]
    XCTAssertEqual(SpeakerRoster.merged(tallies, source: "A", into: "B"), [SpeakerTally(name: "B", count: 3)])
    XCTAssertEqual(SpeakerRoster.merged(tallies, source: "A", into: "C"), [SpeakerTally(name: "C", count: 2), SpeakerTally(name: "B", count: 1)])
    XCTAssertEqual(SpeakerRoster.merged(tallies, source: "A", into: "A"), tallies)
  }

  // MARK: - 工具

  @MainActor
  private func makeMeeting(texts: [String], speakers: [String]? = nil) throws -> (ModelContainer, MeetingRecord) {
    let schema = Schema([
      MeetingRecord.self,
      TranscriptSegmentRecord.self,
      ActionItemRecord.self,
      MeetingTopic.self,
    ])
    let container = try ModelContainer(
      for: schema,
      configurations: [ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)]
    )
    let meeting = MeetingRecord(title: "校对测试")
    for (index, text) in texts.enumerated() {
      let segment = TranscriptSegmentRecord(
        startTime: TimeInterval(index * 10),
        endTime: TimeInterval(index * 10 + 8),
        speaker: speakers?[index] ?? "我",
        text: text,
        meeting: meeting
      )
      meeting.transcriptSegments.append(segment)
    }
    container.mainContext.insert(meeting)
    try container.mainContext.save()
    return (container, meeting)
  }
}
