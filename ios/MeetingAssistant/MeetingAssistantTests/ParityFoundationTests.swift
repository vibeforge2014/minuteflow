import SwiftData
import XCTest

@testable import MeetingAssistant

/// 与桌面端对齐的纯逻辑：搜索、分组、术语表、热词、会议类型、分章、启动维护。
@MainActor
final class ParityFoundationTests: XCTestCase {
  private var container: ModelContainer!
  private var context: ModelContext { container.mainContext }

  override func setUpWithError() throws {
    let schema = Schema([
      MeetingRecord.self,
      TranscriptSegmentRecord.self,
      ActionItemRecord.self,
      MeetingTopic.self,
    ])
    container = try ModelContainer(
      for: schema,
      configurations: [ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)]
    )
  }

  private func meeting(_ title: String, summary: String = "", transcript: [String] = [], daysAgo: Double = 0) -> MeetingRecord {
    let record = MeetingRecord(title: title, startedAt: Date(timeIntervalSinceNow: -daysAgo * 86_400), summaryText: summary)
    context.insert(record)
    for (index, text) in transcript.enumerated() {
      record.transcriptSegments.append(
        TranscriptSegmentRecord(startTime: TimeInterval(index * 5), endTime: TimeInterval(index * 5 + 4), speaker: "我", text: text, meeting: record)
      )
    }
    return record
  }

  // MARK: 搜索

  func testSearchTermsAreNormalizedAndDeduplicated() {
    XCTAssertEqual(MeetingSearch.terms("  ＡＰＩ  api 预算 "), ["api", "预算"])
    XCTAssertEqual(MeetingSearch.terms("   "), [])
  }

  func testSearchUsesAndSemanticsAndRanksTitleFirst() {
    let titleHit = meeting("预算评审会", daysAgo: 3)
    let summaryHit = meeting("周会", summary: "## 关键结论\n- 预算需要压缩", daysAgo: 1)
    _ = meeting("闲聊", transcript: ["今天天气不错"])
    let hits = MeetingSearch.search([summaryHit, titleHit], query: "预算")
    XCTAssertEqual(hits.map(\.meeting.title), ["预算评审会", "周会"])
    XCTAssertNil(hits[0].snippet, "标题已覆盖全部关键词时不显示摘要")
    XCTAssertEqual(hits[1].snippet, "预算需要压缩")
    XCTAssertTrue(MeetingSearch.search([titleHit, summaryHit], query: "预算 不存在").isEmpty)
  }

  func testSnippetCentersOnLateMatch() {
    let record = meeting("项目会", transcript: [String(repeating: "前文", count: 30) + "关键词在这里" + String(repeating: "后文", count: 30)])
    let snippet = MeetingSearch.search([record], query: "关键词").first?.snippet
    XCTAssertNotNil(snippet)
    XCTAssertTrue(snippet!.hasPrefix("…"))
    XCTAssertTrue(snippet!.contains("关键词"))
    XCTAssertLessThanOrEqual(snippet!.count, 34)
  }

  func testHighlightRangesMergeAndMapBackToOriginalText() {
    let text = "ＡＰＩ 网关和 api 文档"
    let ranges = MeetingSearch.highlightRanges(in: text, query: "api")
    XCTAssertEqual(ranges.map { String(text[$0]) }, ["ＡＰＩ", "api"])
  }

  func testLibraryGroupingPinsFavoritesOnlyWhenNotSearching() {
    let today = meeting("今天", daysAgo: 0.1)
    let week = meeting("本周", daysAgo: 3)
    let old = meeting("更早", daysAgo: 30)
    old.isFavorite = true
    let hits = [today, week, old].map { MeetingSearch.Hit(meeting: $0, snippet: nil) }
    XCTAssertEqual(LibraryGroup.group(hits, searching: false).map(\.kind), [.favorites, .today, .week])
    XCTAssertEqual(LibraryGroup.group(hits, searching: true).map(\.kind), [.today, .week, .earlier])
  }

  func testLibrarySnapshotFiltersByTopic() {
    let topic = MeetingTopic(name: "客户A", color: .sky)
    context.insert(topic)
    let inTopic = meeting("客户A 沟通")
    inTopic.topicID = topic.id
    let other = meeting("内部周会")
    let snapshot = LibrarySnapshot(meetings: [inTopic, other], topicID: topic.id, query: "")
    XCTAssertEqual(snapshot.groups.flatMap(\.hits).map(\.meeting.title), ["客户A 沟通"])
  }

  func testRelativeDateFormatting() {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
    let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 13, hour: 15))!
    let yesterday = calendar.date(byAdding: .day, value: -1, to: now)!
    let lastYear = calendar.date(from: DateComponents(year: 2025, month: 3, day: 2, hour: 9))!
    XCTAssertTrue(LibraryDate.relative(yesterday, now: now, calendar: calendar).hasPrefix("昨天"))
    XCTAssertEqual(LibraryDate.relative(lastYear, now: now, calendar: calendar), "2025年3月2日")
  }

  // MARK: 术语表与热词

  func testGlossaryEntryParsingMatchesDesktopSyntax() {
    XCTAssertEqual(GlossaryEntry.parse("MinuteFlow"), GlossaryEntry(term: "MinuteFlow", aliases: []))
    XCTAssertEqual(
      GlossaryEntry.parse("MinuteFlow = 密尼特弗洛、迷你特弗洛"),
      GlossaryEntry(term: "MinuteFlow", aliases: ["密尼特弗洛", "迷你特弗洛"])
    )
    XCTAssertEqual(GlossaryEntry.parse("卡夫卡 -> Kafka"), GlossaryEntry(term: "Kafka", aliases: ["卡夫卡"]))
    XCTAssertNil(GlossaryEntry.parse("   "))
    XCTAssertEqual(GlossaryEntry(term: "Kafka", aliases: ["卡夫卡"]).formatted, "Kafka = 卡夫卡")
  }

  func testBuiltInDomainsLoadAndAutoDetect() {
    XCTAssertEqual(HotwordLibrary.domains.map(\.id), ["software", "ai", "product", "finance", "business"])
    let detected = HotwordLibrary.detectDomains(
      title: "后端架构评审",
      meta: "",
      transcript: "接口延迟和数据库迁移",
      selected: ["finance"]
    )
    XCTAssertEqual(detected.first, "finance", "常驻领域排在最前")
    XCTAssertTrue(detected.contains("software"))
  }

  func testMeetingHotwordsPrioritizeGlossaryAndParticipants() {
    let defaults = UserDefaults(suiteName: "ParityFoundationTests.\(UUID().uuidString)")!
    let preferences = AppPreferences(defaults: defaults)
    preferences.glossary = ["MinuteFlow = 密尼特弗洛"]
    let hotwords = HotwordLibrary.hotwords(
      title: "架构评审",
      meta: "",
      participants: ["我", "王磊"],
      transcript: "卡夫卡 消息积压",
      preferences: preferences
    )
    XCTAssertEqual(Array(hotwords.terms.prefix(2)), ["MinuteFlow", "王磊"])
    XCTAssertTrue(hotwords.terms.contains("Kafka"))
    XCTAssertTrue(hotwords.aliases.contains { $0.alias == "卡夫卡" && $0.matchedInText })
    XCTAssertLessThanOrEqual(hotwords.whisperPrompt.count, 220)
  }

  // MARK: 纪要流水线

  func testMeetingTypeDetection() {
    var request = SummaryRequest(
      title: "Q3 经营分析",
      goal: "",
      agenda: "",
      participants: [],
      notes: "",
      lines: [SummaryEvidenceLine(time: 0, speaker: "我", text: "营收完成率 92%，毛利缺口还在")],
      template: .general,
      quality: .standard
    )
    XCTAssertEqual(SummaryPipeline.detectMeetingType(request).label, "经营分析会")
    request.template = .retro
    XCTAssertEqual(SummaryPipeline.detectMeetingType(request).label, "项目复盘")
    request.template = .general
    request.title = "随便聊聊"
    request.lines = []
    XCTAssertEqual(SummaryPipeline.detectMeetingType(request).label, "通用会议")
  }

  func testChapterSplittingRespectsTargetAndOverlap() {
    let lines = (0..<200).map { index in
      SummaryEvidenceLine(time: TimeInterval(index * 10), speaker: "我", text: String(repeating: "内容", count: 30))
    }
    let chapters = SummaryPipeline.splitChapters(lines)
    XCTAssertGreaterThan(chapters.count, 1)
    for chapter in chapters {
      XCTAssertLessThanOrEqual(chapter.reduce(0) { $0 + $1.count }, SummaryPipeline.chapterMax + 200)
    }
    XCTAssertEqual(Array(chapters[0].suffix(2)), Array(chapters[1].prefix(2)), "相邻章重叠 2 行")
  }

  func testLenientSummaryDecodingFillsMissingLists() throws {
    let json = #"{"overview":"一句话","keyPoints":["结论A"],"decisions":"只有一条"}"#
    let draft = try JSONDecoder().decode(SummaryDraft.self, from: Data(json.utf8))
    XCTAssertEqual(draft.overview, "一句话")
    XCTAssertEqual(draft.keyPoints, ["结论A"])
    XCTAssertEqual(draft.decisions, ["只有一条"])
    XCTAssertEqual(draft.risks, [])
    XCTAssertThrowsError(try JSONDecoder().decode(SummaryDraft.self, from: Data(#"{"foo":1}"#.utf8)))
  }

  func testApplyingSummaryClearsStaleAndRecordsMetadata() {
    let record = meeting("周会", transcript: ["第一段"])
    record.apply(
      outcome: SummaryOutcome(
        draft: SummaryDraft(topics: [], keyPoints: ["A"], decisions: [], actionItems: [], openQuestions: [], risks: [], nextSteps: [], overview: "概览"),
        meetingType: "项目进度会",
        verificationNote: "已核验，未发现与转录不符之处",
        stages: []
      ),
      template: .weekly,
      quality: .high
    )
    XCTAssertEqual(record.summaryOverview, "概览")
    XCTAssertEqual(record.detectedMeetingType, "项目进度会")
    XCTAssertEqual(record.summaryTemplateID, "weekly")
    XCTAssertFalse(record.summaryIsStale)
    record.markSummaryStaleIfNeeded()
    XCTAssertTrue(record.summaryIsStale)
  }

  // MARK: 导入与启动维护

  func testImportTermsSplitAndCap() {
    XCTAssertEqual(ImportOptions.parseTerms("Kafka、Redis，Kafka;\nK8s"), ["Kafka", "Redis", "K8s"])
    XCTAssertLessThanOrEqual(ImportOptions.parseTerms(String(repeating: "词、", count: 200)).count, 90)
  }

  func testLaunchMaintenanceMarksOrphanedRecordingAsInterrupted() throws {
    let defaults = UserDefaults(suiteName: "ParityFoundationTests.\(UUID().uuidString)")!
    let preferences = AppPreferences(defaults: defaults)
    let orphan = meeting("被系统终止的会议")
    orphan.status = .recording
    let active = meeting("正在录音的会议")
    active.status = .recording
    try context.save()
    let report = LaunchMaintenance.run(modelContext: context, preferences: preferences, activeRecordingMeetingID: active.id)
    XCTAssertEqual(report.interruptedTitles, ["被系统终止的会议"])
    XCTAssertEqual(orphan.status, .interrupted)
    XCTAssertEqual(active.status, .recording)
  }

  func testTopicColorRotation() {
    XCTAssertEqual(TopicColor.rotating(after: 0), .coral)
    XCTAssertEqual(TopicColor.rotating(after: 7), .amber)
  }
}
