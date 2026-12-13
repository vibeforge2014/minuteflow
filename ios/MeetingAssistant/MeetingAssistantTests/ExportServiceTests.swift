import PDFKit
import SwiftData
import XCTest

@testable import MeetingAssistant

/// 导出：Markdown 范围与选项、字幕时间码、ZIP 结构、DOCX 包、PDF 与备份包。
final class ExportServiceTests: XCTestCase {
  private var container: ModelContainer!

  @MainActor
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

  override func tearDown() {
    container = nil
  }

  /// 一场带纪要、决策、行动项与两段转录的会议。
  @MainActor
  private func makeMeeting() throws -> MeetingRecord {
    let context = container.mainContext
    let meeting = MeetingRecord(
      title: "产品/周会: 登录改版",
      duration: 3_725,
      participantsText: "刘婷、王磊",
      goal: "确定灰度方案",
      personalNotes: "🔖 关注留存",
      summaryText: "## 关键结论\n- 第一阶段聚焦核心任务\n\n## 决策\n- 采用方案 B",
      decisionsText: "• 采用方案 B"
    )
    meeting.summaryOverview = "讨论登录改版的灰度节奏。"
    context.insert(meeting)
    meeting.transcriptSegments.append(
      TranscriptSegmentRecord(startTime: 2.5, endTime: 7.25, speaker: "刘婷", text: "开始评审", meeting: meeting)
    )
    meeting.transcriptSegments.append(
      TranscriptSegmentRecord(startTime: 3_661.004, endTime: 3_662, speaker: "王磊", text: "同意<方案>", meeting: meeting)
    )
    let action = ActionItemRecord(title: "完成接口联调", meeting: meeting)
    action.owner = "王磊"
    action.status = .done
    meeting.actionItems.append(action)
    try context.save()
    return meeting
  }

  // MARK: - Markdown

  @MainActor
  func testMarkdownSummaryScopeHasSummaryOnlyAndNoDuplicateDecision() throws {
    let snapshot = MeetingExportSnapshot(meeting: try makeMeeting())
    let text = ExportFormatter.markdown(snapshot, options: ExportOptions(scope: .summary))

    XCTAssertTrue(text.hasPrefix("# 产品/周会: 登录改版\n\n- 时间："))
    XCTAssertTrue(text.contains("- 参与者：刘婷、王磊"))
    XCTAssertTrue(text.contains("- 时长：01:02:05"))
    XCTAssertTrue(text.contains("## 会议概览\n\n讨论登录改版的灰度节奏。"))
    XCTAssertTrue(text.contains("## 关键结论\n- 第一阶段聚焦核心任务"))
    XCTAssertTrue(text.contains("## 行动项\n- [x] 完成接口联调｜负责人：王磊｜截止：待确认"))
    XCTAssertTrue(text.contains("## 已确认决策\n- 采用方案 B"))
    XCTAssertTrue(text.contains("## 会议目标\n- 确定灰度方案"))
    XCTAssertTrue(text.contains("## 我的记录\n- 🔖 关注留存"))
    // 正文里的「## 决策」与结构化决策同源，只出现一次。
    XCTAssertEqual(text.components(separatedBy: "采用方案 B").count - 1, 1)
    XCTAssertFalse(text.contains("## 完整转录"))
    XCTAssertTrue(text.hasSuffix("\n"))
  }

  @MainActor
  func testMarkdownTranscriptScopeRespectsTimestampAndSpeakerOptions() throws {
    let snapshot = MeetingExportSnapshot(meeting: try makeMeeting())

    let full = ExportFormatter.markdown(snapshot, options: ExportOptions(scope: .transcript))
    XCTAssertTrue(full.contains("## 完整转录\n- [00:00:02] **刘婷**：开始评审\n- [01:01:01] **王磊**：同意<方案>"))
    XCTAssertFalse(full.contains("## 已确认决策"))
    XCTAssertFalse(full.contains("## 会议概览"))

    let bare = ExportFormatter.markdown(
      snapshot,
      options: ExportOptions(scope: .transcript, includeTimestamps: false, includeSpeakers: false)
    )
    XCTAssertTrue(bare.contains("- 开始评审\n- 同意<方案>"))
    XCTAssertFalse(bare.contains("[00:00:02]"))
    XCTAssertFalse(bare.contains("刘婷**"))

    let all = ExportFormatter.markdown(snapshot)
    XCTAssertTrue(all.contains("## 已确认决策"))
    XCTAssertTrue(all.contains("## 完整转录"))

    let plain = ExportFormatter.plainText(snapshot, options: ExportOptions(scope: .transcript))
    XCTAssertTrue(plain.contains("[00:00:02] 刘婷：开始评审"))
    XCTAssertFalse(plain.contains("#"))
    XCTAssertFalse(plain.contains("**"))
  }

  func testEmptyTranscriptAndFileNames() {
    var snapshot = MeetingExportSnapshot(title: "../a/b:c")
    XCTAssertTrue(ExportFormatter.markdown(snapshot, options: ExportOptions(scope: .transcript)).contains("## 完整转录\n- 暂无"))
    XCTAssertEqual(ExportFormatter.safeFileName("../a/b:c"), "a_b_c")
    XCTAssertEqual(ExportFormatter.safeFileName("  "), "未命名会议")
    XCTAssertEqual(ExportFormatter.fileName(snapshot, format: .word, scope: .summary), "a_b_c-纪要.docx")
    XCTAssertEqual(ExportFormatter.fileName(snapshot, format: .text, scope: .transcript), "a_b_c-转写.txt")
    XCTAssertEqual(ExportFormatter.fileName(snapshot, format: .subtitles, scope: .transcript), "a_b_c.srt")
    snapshot.audioURL = URL(fileURLWithPath: "/tmp/rec.caf")
    XCTAssertEqual(ExportFormatter.fileName(snapshot, format: .audio, scope: .all), "a_b_c.caf")
  }

  // MARK: - 字幕

  @MainActor
  func testSubtitleTimestamps() throws {
    let snapshot = MeetingExportSnapshot(meeting: try makeMeeting())

    let srt = ExportFormatter.subtitle(snapshot, kind: .srt)
    XCTAssertTrue(srt.hasPrefix("1\n00:00:02,500 --> 00:00:07,250\n刘婷：开始评审\n\n2\n01:01:01,004 --> 01:01:02,000\n"))

    let vtt = ExportFormatter.subtitle(snapshot, kind: .vtt, includeSpeakers: false)
    XCTAssertTrue(vtt.hasPrefix("WEBVTT\n\n00:00:02.500 --> 00:00:07.250\n开始评审\n\n"))
    XCTAssertFalse(vtt.contains("刘婷"))

    // 结束时间缺失时以「开始 + 3 秒」兜底。
    var broken = MeetingExportSnapshot(title: "x")
    broken.segments = [.init(startTime: 10, endTime: 0, speaker: "", text: "a")]
    XCTAssertEqual(ExportFormatter.subtitle(broken, kind: .srt), "1\n00:00:10,000 --> 00:00:13,000\na\n")
  }

  // MARK: - ZIP

  func testCRC32KnownVector() {
    XCTAssertEqual(CRC32.checksum(Data("123456789".utf8)), 0xCBF4_3926)
    XCTAssertEqual(CRC32.checksum(Data()), 0)
  }

  func testZipWriterProducesParseableArchive() throws {
    let zip = ZipArchiveWriter()
    try zip.addEntry(path: "会议.md", text: "# 标题\n正文")
    try zip.addEntry(path: "audio/rec.bin", data: Data((0..<4_096).map { UInt8($0 % 251) }))
    let data = try XCTUnwrap(try zip.finalize())

    let entries = try ZipTestReader.entries(in: data)
    XCTAssertEqual(entries.map(\.name), ["会议.md", "audio/rec.bin"])
    XCTAssertEqual(entries[0].data, Data("# 标题\n正文".utf8))
    XCTAssertEqual(entries[1].data.count, 4_096)
    for entry in entries {
      XCTAssertEqual(entry.crc, CRC32.checksum(entry.data))
    }
    XCTAssertThrowsError(try ZipArchiveWriter().addEntry(path: "../evil", text: ""))
  }

  // MARK: - DOCX

  func testDocxPackageContainsWellFormedDocument() throws {
    let markdown = "# 周会 <A&B>\n\n- 时间：今天\n\n## 决策\n- 采用**方案 B**\n- [x] 已完成\n\n| 项目 | 状态 |\n| --- | --- |\n| 接口 | 完成 |\n"
    let data = try ExportDocxWriter.document(markdown: markdown, title: "周会")
    let entries = try ZipTestReader.entries(in: data)
    let names = entries.map(\.name)
    XCTAssertEqual(names.first, "[Content_Types].xml")
    for required in ["_rels/.rels", "word/document.xml", "word/styles.xml", "word/numbering.xml"] {
      XCTAssertTrue(names.contains(required), required)
    }
    for entry in entries where entry.name.hasSuffix(".xml") || entry.name.hasSuffix(".rels") {
      XCTAssertTrue(XMLParser(data: entry.data).parse(), "\(entry.name) 不是合法 XML")
    }
    let document = try XCTUnwrap(entries.first { $0.name == "word/document.xml" }.flatMap { String(data: $0.data, encoding: .utf8) })
    XCTAssertTrue(document.contains("<w:pStyle w:val=\"Title\"/>"))
    XCTAssertTrue(document.contains("周会 &lt;A&amp;B&gt;"))
    XCTAssertTrue(document.contains("<w:pStyle w:val=\"Meta\"/>"))
    XCTAssertTrue(document.contains("<w:pStyle w:val=\"Heading1\"/>"))
    XCTAssertTrue(document.contains("<w:numId w:val=\"1\"/>"))
    XCTAssertTrue(document.contains("<w:b/>"))
    XCTAssertTrue(document.contains("<w:tbl>"))
    XCTAssertTrue(document.contains("☑ "))
  }

  func testMarkdownParserBlocks() {
    let blocks = ExportMarkdownParser.blocks(from: "# T\n- 时间：x\n\n## 小节\n- a\n### 子\n正文")
    XCTAssertEqual(blocks, [
      .title("T"), .meta("时间：x"), .heading(level: 1, text: "小节"),
      .bullet(text: "a", checked: nil), .heading(level: 2, text: "子"), .paragraph("正文"),
    ])
    XCTAssertEqual(ExportMarkdownParser.plain("**刘婷**：好"), "刘婷：好")
    XCTAssertEqual(ExportMarkdownParser.plain("a ** b"), "a ** b")
  }

  // MARK: - 写盘

  @MainActor
  func testPDFAndArchiveExports() throws {
    let meeting = try makeMeeting()

    let pdfURL = try ExportService().makeFile(meeting: meeting, format: .pdf, options: ExportOptions(scope: .summary))
    XCTAssertTrue(pdfURL.lastPathComponent.hasSuffix("-纪要.pdf"))
    let pdf = try XCTUnwrap(PDFDocument(url: pdfURL))
    XCTAssertGreaterThanOrEqual(pdf.pageCount, 1)
    XCTAssertTrue(pdf.string?.contains("已确认决策") ?? false)

    let docxURL = try ExportService().makeFile(meeting: meeting, format: .word, options: ExportOptions(scope: .transcript))
    let docx = try ZipTestReader.entries(in: Data(contentsOf: docxURL))
    XCTAssertTrue(docx.contains { $0.name == "word/document.xml" })

    let zipURL = try ExportService().makeFile(meeting: meeting, format: .archive)
    let names = try ZipTestReader.entries(in: Data(contentsOf: zipURL)).map(\.name)
    let base = ExportFormatter.safeFileName(meeting.title)
    XCTAssertEqual(names, ["\(base).md", "\(base).json", "\(base).srt"])

    let jsonURL = try ExportService().makeFile(meeting: meeting, format: .backup)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: jsonURL)) as? [String: Any])
    // 旧字段保持原名。
    for key in ["title", "startedAt", "duration", "participants", "agenda", "goal", "notes", "summary", "transcript", "actionItems"] {
      XCTAssertNotNil(json[key], key)
    }
    XCTAssertEqual(json["decisions"] as? [String], ["采用方案 B"])

    XCTAssertThrowsError(try ExportService().makeFile(meeting: meeting, format: .audio))
  }

  @MainActor
  func testCatalogHidesUnavailableFormats() {
    let minimal = ExportCatalog.groups(hasTranscript: false, hasAudio: false, visualReady: false)
    XCTAssertEqual(minimal.map(\.id), ["summary", "media"])
    XCTAssertFalse(minimal.flatMap(\.choices).contains { $0.format == .audio })

    let full = ExportCatalog.groups(hasTranscript: true, hasAudio: true, visualReady: true)
    XCTAssertEqual(full.map(\.id), ["summary", "transcript", "subtitle", "media", "visual"])
    XCTAssertEqual(full[3].choices.first?.format, .audio)

    let transcriptMD = full[1].choices[0]
    XCTAssertTrue(transcriptMD.offersTimestamps && transcriptMD.offersSpeakers)
    let srt = full[2].choices[0]
    XCTAssertTrue(srt.offersSpeakers)
    XCTAssertFalse(srt.offersTimestamps)
    XCTAssertFalse(full[0].choices[0].offersSpeakers)
  }

  func testPreviewTruncatesLongContent() {
    var snapshot = MeetingExportSnapshot(title: "长会")
    snapshot.segments = (0..<400).map { .init(startTime: Double($0), endTime: Double($0) + 1, speaker: "A", text: "这是一段比较长的发言内容") }
    let preview = try? XCTUnwrap(ExportFormatter.preview(snapshot, format: .markdown, options: ExportOptions(scope: .transcript)))
    XCTAssertEqual(preview?.count, ExportFormatter.previewLimit + 2)
    XCTAssertTrue(preview?.hasSuffix("\n…") ?? false)
    XCTAssertNil(ExportFormatter.preview(snapshot, format: .audio, options: ExportOptions()))
  }
}

// MARK: - 测试用 ZIP 读取

/// 只读存储模式 ZIP：从结尾记录找中央目录，再按本地头偏移取数据。
private enum ZipTestReader {
  struct Entry {
    let name: String
    let crc: UInt32
    let data: Data
  }

  enum Failure: Error { case malformed(String) }

  static func entries(in archive: Data) throws -> [Entry] {
    let bytes = [UInt8](archive)
    func u16(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 }
    func u32(_ at: Int) -> UInt32 {
      UInt32(bytes[at]) | UInt32(bytes[at + 1]) << 8 | UInt32(bytes[at + 2]) << 16 | UInt32(bytes[at + 3]) << 24
    }
    guard bytes.count >= 22, u32(0) == 0x0403_4B50 else { throw Failure.malformed("local header") }
    let end = bytes.count - 22
    guard u32(end) == 0x0605_4B50 else { throw Failure.malformed("end record") }
    let count = u16(end + 10)
    guard u16(end + 8) == count else { throw Failure.malformed("count") }
    var cursor = Int(u32(end + 16))
    var result: [Entry] = []
    for _ in 0..<count {
      guard u32(cursor) == 0x0201_4B50 else { throw Failure.malformed("central header") }
      let crc = u32(cursor + 16)
      let size = Int(u32(cursor + 20))
      let nameLength = u16(cursor + 28)
      let extra = u16(cursor + 30)
      let comment = u16(cursor + 32)
      let localOffset = Int(u32(cursor + 42))
      let name = String(decoding: bytes[(cursor + 46)..<(cursor + 46 + nameLength)], as: UTF8.self)
      guard u32(localOffset) == 0x0403_4B50, u16(localOffset + 8) == 0, u32(localOffset + 14) == crc else {
        throw Failure.malformed("local entry \(name)")
      }
      let dataStart = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28)
      result.append(Entry(name: name, crc: crc, data: Data(bytes[dataStart..<(dataStart + size)])))
      cursor += 46 + nameLength + extra + comment
    }
    return result
  }
}
