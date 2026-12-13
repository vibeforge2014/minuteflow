//
//  ExportService.swift
//  MeetingAssistant
//
//  导出服务：与桌面端 shared/export-formatters.mjs + electron/services/exports.mjs 对齐。
//  按「交付物」组织格式——纪要文档（Word / PDF / Markdown）、原文转写（Markdown / 纯文本 /
//  Word）、字幕（SRT / VTT）、音频与备份（原始音频 / 完整备份包 / JSON）、视觉纪要（PNG）。
//  预览与写盘共用同一份排版（ExportFormatter），预览看到的就是文件里有的。
//  所属层：服务层（无状态）。
//

import Foundation
import SwiftUI

// MARK: - 导出格式

/// 支持的导出格式。rawValue 保持旧值，已有调用方（测试、菜单）不受影响。
enum MeetingExportFormat: String, CaseIterable, Identifiable, Sendable {
  case markdown = "Markdown"
  case text = "TXT"
  case subtitles = "SRT"
  case webVTT = "VTT"
  case word = "Word"
  case pdf = "PDF"
  case audio = "原始音频"
  case archive = "完整备份包"
  case backup = "JSON 备份"
  case visualPNG = "视觉纪要图"

  var id: String { rawValue }

  /// 默认文件扩展名（原始音频以源文件扩展名为准）。
  var fileExtension: String {
    switch self {
    case .markdown: "md"
    case .text: "txt"
    case .subtitles: "srt"
    case .webVTT: "vtt"
    case .word: "docx"
    case .pdf: "pdf"
    case .audio: "m4a"
    case .archive: "zip"
    case .backup: "json"
    case .visualPNG: "png"
    }
  }

  /// 文档类格式按范围加「-纪要 / -转写」后缀，避免两种交付物同名互相覆盖。
  var usesScopeSuffix: Bool {
    switch self {
    case .markdown, .text, .word, .pdf: true
    default: false
    }
  }
}

/// 导出范围：all = 纪要 + 转写，summary = 只有纪要，transcript = 只有逐字稿。
enum ExportScope: String, Sendable {
  case all
  case summary
  case transcript

  /// 文件名后缀（与桌面端 exportNameSuffix 一致）。
  var nameSuffix: String {
    switch self {
    case .all: ""
    case .summary: "-纪要"
    case .transcript: "-转写"
    }
  }
}

/// 导出选项；时间戳 / 发言人只作用于逐字稿与字幕。
struct ExportOptions: Equatable, Sendable {
  var scope: ExportScope = .all
  var includeTimestamps = true
  var includeSpeakers = true
}

// MARK: - 导出目录（分组）

/// 一个可选的导出交付物（同一格式、不同范围是两项）。
struct ExportChoice: Identifiable, Hashable, Sendable {
  let id: String
  let format: MeetingExportFormat
  let scope: ExportScope
  let label: String
  let systemImage: String

  /// 是否提供「带时间戳」：只有逐字稿正文里有时间戳。
  var offersTimestamps: Bool { scope == .transcript && format != .subtitles && format != .webVTT }
  /// 是否提供「带发言人」：逐字稿与字幕。
  var offersSpeakers: Bool { scope == .transcript || format == .subtitles || format == .webVTT }
}

/// 一组导出交付物。
struct ExportGroup: Identifiable, Hashable, Sendable {
  let id: String
  let label: String
  let choices: [ExportChoice]
}

enum ExportCatalog {
  /// 与桌面端 ExportDialog 同一套分组；不可用的格式直接隐藏，而不是置灰解释。
  static func groups(hasTranscript: Bool, hasAudio: Bool, visualReady: Bool) -> [ExportGroup] {
    var groups = [
      ExportGroup(id: "summary", label: "纪要文档", choices: [
        ExportChoice(id: "summary-docx", format: .word, scope: .summary, label: "Word 文档", systemImage: "doc.richtext"),
        ExportChoice(id: "summary-pdf", format: .pdf, scope: .summary, label: "PDF", systemImage: "doc.text"),
        ExportChoice(id: "summary-md", format: .markdown, scope: .summary, label: "Markdown", systemImage: "number"),
      ]),
    ]
    if hasTranscript {
      groups.append(ExportGroup(id: "transcript", label: "原文转写", choices: [
        ExportChoice(id: "transcript-md", format: .markdown, scope: .transcript, label: "Markdown", systemImage: "number"),
        ExportChoice(id: "transcript-txt", format: .text, scope: .transcript, label: "纯文本", systemImage: "text.alignleft"),
        ExportChoice(id: "transcript-docx", format: .word, scope: .transcript, label: "Word 文档", systemImage: "doc.richtext"),
      ]))
      groups.append(ExportGroup(id: "subtitle", label: "字幕", choices: [
        ExportChoice(id: "subtitle-srt", format: .subtitles, scope: .transcript, label: "SRT 字幕", systemImage: "captions.bubble"),
        ExportChoice(id: "subtitle-vtt", format: .webVTT, scope: .transcript, label: "VTT 字幕", systemImage: "captions.bubble"),
      ]))
    }
    var media: [ExportChoice] = []
    if hasAudio {
      media.append(ExportChoice(id: "media-audio", format: .audio, scope: .all, label: "原始音频", systemImage: "waveform"))
    }
    media.append(ExportChoice(id: "media-zip", format: .archive, scope: .all, label: "完整备份包", systemImage: "doc.zipper"))
    media.append(ExportChoice(id: "media-json", format: .backup, scope: .all, label: "结构化 JSON", systemImage: "curlybraces"))
    groups.append(ExportGroup(id: "media", label: "音频与备份", choices: media))
    if visualReady {
      groups.append(ExportGroup(id: "visual", label: "视觉纪要", choices: [
        ExportChoice(id: "visual-png", format: .visualPNG, scope: .all, label: "PNG 长图", systemImage: "photo"),
      ]))
    }
    return groups
  }
}

// MARK: - 会议快照

/// 导出用的会议值快照：在主线程从 SwiftData 模型读取一次，之后可以在后台线程排版写盘，
/// 也让预览与最终文件基于同一份数据。
struct MeetingExportSnapshot: Sendable {
  struct Segment: Sendable, Equatable {
    var startTime: TimeInterval
    var endTime: TimeInterval
    var speaker: String
    var text: String
  }

  struct Action: Sendable, Equatable {
    var title: String
    var owner: String
    var dueDate: Date?
    var status: ActionItemStatus
  }

  var title: String
  var startedAt: Date
  var duration: TimeInterval
  var participants: [String] = []
  var tags: [String] = []
  var meetingMode: String = ""
  var goal: String = ""
  var agenda: String = ""
  var notes: String = ""
  var overview: String = ""
  var meetingType: String = ""
  var summaryText: String = ""
  var decisions: [String] = []
  var openQuestions: [String] = []
  var risks: [String] = []
  var nextSteps: [String] = []
  var actions: [Action] = []
  var segments: [Segment] = []
  var audioFilename: String?
  var audioURL: URL?
  var visualSummary: VisualSummary?

  /// 测试与预览用的成员初始化（全部可选字段带默认值）。
  init(title: String, startedAt: Date = .now, duration: TimeInterval = 0) {
    self.title = title
    self.startedAt = startedAt
    self.duration = duration
  }

  /// 从会议模型读取快照（必须在主线程：SwiftData 模型不跨线程）。
  @MainActor
  init(meeting: MeetingRecord) {
    title = meeting.title
    startedAt = meeting.startedAt
    duration = meeting.duration
    participants = meeting.participants
    tags = meeting.tags
    meetingMode = meeting.meetingMode
    goal = meeting.goal
    agenda = meeting.agenda
    notes = meeting.personalNotes
    overview = meeting.summaryOverview
    meetingType = meeting.detectedMeetingType
    summaryText = meeting.summaryText
    decisions = ExportFormatter.listItems(meeting.decisionsText)
    openQuestions = ExportFormatter.listItems(meeting.openQuestionsText)
    risks = ExportFormatter.listItems(meeting.risksText)
    nextSteps = ExportFormatter.listItems(meeting.nextStepsText)
    actions = meeting.orderedActionItems.map {
      Action(title: $0.title, owner: $0.owner, dueDate: $0.dueDate, status: $0.status)
    }
    segments = meeting.orderedSegments
      .filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      .map { Segment(startTime: $0.startTime, endTime: $0.endTime, speaker: $0.speaker, text: $0.text) }
    audioFilename = meeting.audioFilename
    audioURL = meeting.audioFilename.flatMap { MeetingPlayer.resolvableAudioURL(forFilename: $0) }
    visualSummary = meeting.visualSummary
  }

  /// 视觉纪要已生成且未过期。
  var visualReady: Bool { visualSummary.map { !$0.stale } ?? false }
}

// MARK: - 文本排版

/// 纯文本排版（无副作用），与桌面端 markdown() / subtitle() 同一版式。
enum ExportFormatter {
  /// 预览截断长度（与桌面端 PREVIEW_LIMIT 一致）。
  static let previewLimit = 2_600

  /// 秒 → HH:mm:ss（会议时长与转录时间戳共用，向下取整）。
  static func clock(_ seconds: TimeInterval) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    return String(format: "%02d:%02d:%02d", total / 3_600, (total % 3_600) / 60, total % 60)
  }

  /// 多行列表字段 → 条目（去掉「• / - / *」前缀与空行）。
  static func listItems(_ text: String) -> [String] {
    text.split(whereSeparator: \.isNewline)
      .map {
        String($0)
          .replacingOccurrences(of: #"^\s*[•\-\*]\s*"#, with: "", options: .regularExpression)
          .trimmingCharacters(in: .whitespaces)
      }
      .filter { !$0.isEmpty }
  }

  /// 标题 → 安全文件名：去掉路径分隔符、控制字符与前导点，避免写到预期目录之外。
  static func safeFileName(_ title: String) -> String {
    let cleaned = title
      .replacingOccurrences(of: #"[/\\:*?"<>|\x00-\x1F]"#, with: "_", options: .regularExpression)
      .replacingOccurrences(of: #"\.{2,}"#, with: ".", options: .regularExpression)
      .replacingOccurrences(of: #"^[._]+"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? "未命名会议" : String(cleaned.prefix(120))
  }

  /// 导出文件名（预览卡片与写盘共用）。
  static func fileName(_ snapshot: MeetingExportSnapshot, format: MeetingExportFormat, scope: ExportScope) -> String {
    let base = safeFileName(snapshot.title)
    let suffix = format.usesScopeSuffix ? scope.nameSuffix : ""
    var ext = format.fileExtension
    if format == .audio, let source = snapshot.audioURL?.pathExtension, !source.isEmpty {
      ext = source
    }
    return "\(base)\(suffix).\(ext)"
  }

  // MARK: Markdown

  /// 会议 Markdown：标题 + 元信息；纪要部分按桌面端章节顺序；逐字稿按选项带时间戳 / 发言人。
  static func markdown(_ meeting: MeetingExportSnapshot, options: ExportOptions = ExportOptions()) -> String {
    let list: ([String]) -> String = { items in
      items.isEmpty ? "- 暂无" : items.map { "- \($0)" }.joined(separator: "\n")
    }
    var blocks = [
      "# \(meeting.title)",
      [
        "- 时间：\(MeetingFormatters.dateTime(meeting.startedAt))",
        "- 参与者：\(meeting.participants.isEmpty ? "未填写" : meeting.participants.joined(separator: "、"))",
        "- 时长：\(clock(meeting.duration))",
      ].joined(separator: "\n"),
    ]

    if options.scope != .transcript {
      let overview = meeting.overview.trimmingCharacters(in: .whitespacesAndNewlines)
      if !overview.isEmpty { blocks.append("## 会议概览\n\n\(overview)") }

      // 纪要正文里的「决策 / 行动项 / …」与下方结构化字段同源：结构化字段有内容时以它为准，
      // 正文里的同名小节跳过，避免同一条决策出现两次。
      var covered: Set<String> = []
      if !meeting.actions.isEmpty { covered.insert("行动项") }
      if !meeting.decisions.isEmpty { covered.formUnion(["决策", "已确认决策"]) }
      if !meeting.openQuestions.isEmpty { covered.insert("未决问题") }
      if !meeting.risks.isEmpty { covered.insert("风险") }
      if !meeting.nextSteps.isEmpty { covered.insert("下一步") }
      blocks.append(contentsOf: summarySections(meeting.summaryText, skipping: covered))

      if !meeting.actions.isEmpty {
        let lines = meeting.actions.map { item in
          let owner = item.owner.trimmingCharacters(in: .whitespaces)
          let due = item.dueDate.map(dayString) ?? "待确认"
          return "- [\(item.status == .done ? "x" : " ")] \(item.title)｜负责人：\(owner.isEmpty ? "待确认" : owner)｜截止：\(due)"
        }
        blocks.append("## 行动项\n\(lines.joined(separator: "\n"))")
      }
      let sections: [(String, [String])] = [
        ("已确认决策", meeting.decisions),
        ("未决问题", meeting.openQuestions),
        ("风险", meeting.risks),
        ("下一步", meeting.nextSteps),
        ("会议目标", listItems(meeting.goal)),
        ("议程", listItems(meeting.agenda)),
        ("我的记录", listItems(meeting.notes)),
      ]
      for (title, items) in sections where !items.isEmpty {
        blocks.append("## \(title)\n\(list(items))")
      }
    }

    if options.scope != .summary {
      let lines = meeting.segments.map { segment in
        let time = options.includeTimestamps ? "[\(clock(segment.startTime))] " : ""
        let speaker = options.includeSpeakers && !segment.speaker.isEmpty ? "**\(segment.speaker)**：" : ""
        return "- \(time)\(speaker)\(singleLine(segment.text))"
      }
      blocks.append("## 完整转录\n\(lines.isEmpty ? "- 暂无" : lines.joined(separator: "\n"))")
    }

    return blocks.joined(separator: "\n\n") + "\n"
  }

  /// 纯文本：去掉 Markdown 标记（标题井号、粗体、列表短横），只留正文。
  static func plainText(_ meeting: MeetingExportSnapshot, options: ExportOptions = ExportOptions()) -> String {
    markdown(meeting, options: options)
      .components(separatedBy: "\n")
      .map { line in
        line
          .replacingOccurrences(of: #"^#{1,6}\s+"#, with: "", options: .regularExpression)
          .replacingOccurrences(of: #"^- "#, with: "", options: .regularExpression)
          .replacingOccurrences(of: "**", with: "")
      }
      .joined(separator: "\n")
  }

  // MARK: 字幕

  enum SubtitleKind {
    case srt
    case vtt
  }

  /// 字幕：SRT 逗号毫秒 + 序号；VTT 点毫秒 + WEBVTT 头。
  static func subtitle(_ meeting: MeetingExportSnapshot, kind: SubtitleKind, includeSpeakers: Bool = true) -> String {
    let separator = kind == .srt ? "," : "."
    let cues = meeting.segments.enumerated().map { index, segment in
      // 缺结束时间（或结束早于开始）时以「开始 + 3 秒」兜底，保证时间轴合法。
      let end = segment.endTime > segment.startTime ? segment.endTime : segment.startTime + 3
      let timing = "\(subtitleTime(segment.startTime, separator)) --> \(subtitleTime(end, separator))"
      let speaker = includeSpeakers && !segment.speaker.isEmpty ? "\(segment.speaker)：" : ""
      let body = "\(speaker)\(singleLine(segment.text))"
      return kind == .srt ? "\(index + 1)\n\(timing)\n\(body)" : "\(timing)\n\(body)"
    }
    .joined(separator: "\n\n")
    return kind == .srt ? "\(cues)\n" : "WEBVTT\n\n\(cues)\n"
  }

  /// 秒 → HH:MM:SS{sep}mmm（负数归零，毫秒四舍五入）。
  static func subtitleTime(_ seconds: TimeInterval, _ separator: String) -> String {
    let total = max(0, Int((seconds * 1_000).rounded()))
    let clock = String(
      format: "%02d:%02d:%02d",
      total / 3_600_000,
      (total % 3_600_000) / 60_000,
      (total % 60_000) / 1_000
    )
    return clock + separator + String(format: "%03d", total % 1_000)
  }

  // MARK: JSON 备份

  /// JSON 备份载荷：旧字段名保持不变，新增字段全部追加（旧版读取方忽略即可）。
  private struct MeetingBackup: Encodable {
    let title: String
    let startedAt: Date
    let duration: TimeInterval
    let participants: [String]
    let agenda: String
    let goal: String
    let notes: String
    let summary: String
    let transcript: [TranscriptBackup]
    let actionItems: [ActionBackup]
    let visualSummary: VisualSummary?
    // 与桌面端对齐新增
    let overview: String
    let meetingType: String
    let meetingMode: String
    let tags: [String]
    let decisions: [String]
    let openQuestions: [String]
    let risks: [String]
    let nextSteps: [String]
    let audioFilename: String?
  }

  private struct TranscriptBackup: Encodable {
    let startTime: TimeInterval
    let endTime: TimeInterval
    let speaker: String
    let text: String
  }

  private struct ActionBackup: Encodable {
    let title: String
    let owner: String
    let dueDate: Date?
    let status: String
    let done: Bool
  }

  /// 结构化 JSON（ISO 8601 日期、键排序、易读缩进）。
  static func backupJSON(_ meeting: MeetingExportSnapshot) throws -> Data {
    let backup = MeetingBackup(
      title: meeting.title,
      startedAt: meeting.startedAt,
      duration: meeting.duration,
      participants: meeting.participants,
      agenda: meeting.agenda,
      goal: meeting.goal,
      notes: meeting.notes,
      summary: meeting.summaryText,
      transcript: meeting.segments.map {
        TranscriptBackup(startTime: $0.startTime, endTime: $0.endTime, speaker: $0.speaker, text: $0.text)
      },
      actionItems: meeting.actions.map {
        ActionBackup(title: $0.title, owner: $0.owner, dueDate: $0.dueDate, status: $0.status.title, done: $0.status == .done)
      },
      visualSummary: meeting.visualSummary,
      overview: meeting.overview,
      meetingType: meeting.meetingType,
      meetingMode: meeting.meetingMode,
      tags: meeting.tags,
      decisions: meeting.decisions,
      openQuestions: meeting.openQuestions,
      risks: meeting.risks,
      nextSteps: meeting.nextSteps,
      audioFilename: meeting.audioFilename
    )
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    encoder.dateEncodingStrategy = .iso8601
    return try encoder.encode(backup)
  }

  // MARK: 预览

  /// 将要写进文件的文本（截断到 previewLimit）；音频与图片返回 nil。
  static func preview(_ meeting: MeetingExportSnapshot, format: MeetingExportFormat, options: ExportOptions) -> String? {
    let full: String
    switch format {
    case .markdown, .word, .pdf:
      full = markdown(meeting, options: options)
    case .text:
      full = plainText(meeting, options: options)
    case .subtitles:
      full = subtitle(meeting, kind: .srt, includeSpeakers: options.includeSpeakers)
    case .webVTT:
      full = subtitle(meeting, kind: .vtt, includeSpeakers: options.includeSpeakers)
    case .backup:
      full = (try? backupJSON(meeting)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    case .archive:
      let base = safeFileName(meeting.title)
      var lines = ["\(base).md", "\(base).json", "\(base).srt"]
      if let audio = meeting.audioURL { lines.append("audio/\(audio.lastPathComponent)") }
      full = lines.joined(separator: "\n")
    case .audio, .visualPNG:
      return nil
    }
    guard full.count > previewLimit else { return full }
    return String(full.prefix(previewLimit)) + "\n…"
  }

  // MARK: 私有

  /// 拆分纪要 Markdown 为「## 小节」块；跳过已由结构化字段覆盖的小节，无标题的开头内容归入「会议纪要」。
  private static func summarySections(_ markdown: String, skipping covered: Set<String>) -> [String] {
    var sections: [(heading: String?, lines: [String])] = [(nil, [])]
    for rawLine in markdown.components(separatedBy: .newlines) {
      let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
      let hashes = trimmed.prefix { $0 == "#" }.count
      if (1...2).contains(hashes), trimmed.dropFirst(hashes).first == " " {
        sections.append((trimmed.dropFirst(hashes).trimmingCharacters(in: .whitespaces), []))
      } else {
        sections[sections.count - 1].lines.append(rawLine)
      }
    }
    return sections.compactMap { heading, lines in
      let body = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !body.isEmpty else { return nil }
      if let heading, covered.contains(heading) { return nil }
      return "## \(heading ?? "会议纪要")\n\(body)"
    }
  }

  /// 逐字稿一条一行：内部换行折成空格，避免打断列表 / 字幕块。
  private static func singleLine(_ text: String) -> String {
    text.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
      .joined(separator: " ")
  }

  private static func dayString(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
  }
}

// MARK: - 导出服务

/// 导出错误。
enum ExportError: LocalizedError {
  case noAudio
  case noVisualSummary
  case renderFailed

  var errorDescription: String? {
    switch self {
    case .noAudio: "这场会议没有可导出的录音文件"
    case .noVisualSummary: "这场会议还没有可导出的视觉纪要"
    case .renderFailed: "无法生成导出文件"
    }
  }
}

/// 导出器：写入临时目录，再交给系统分享面板。
struct ExportService {
  /// 导出文件所在的临时目录。
  static var exportDirectory: URL {
    FileManager.default.temporaryDirectory
      .appendingPathComponent("MeetingAssistantExports", isDirectory: true)
  }

  /// 同步生成导出文件（主线程；小会议与测试使用）。
  ///
  /// - Returns: 临时目录中的文件 URL（同名覆盖）。
  @MainActor
  func makeFile(
    meeting: MeetingRecord,
    format: MeetingExportFormat,
    options: ExportOptions = ExportOptions()
  ) throws -> URL {
    let snapshot = MeetingExportSnapshot(meeting: meeting)
    if format == .visualPNG { return try writeVisualPNG(meeting: meeting, snapshot: snapshot) }
    return try Self.write(snapshot, format: format, options: options)
  }

  /// 异步导出：排版与写盘在后台进行（长会议的 PDF / 备份包不阻塞界面）；
  /// 视觉纪要 PNG 依赖 SwiftUI 渲染，留在主线程。
  @MainActor
  func export(
    snapshot: MeetingExportSnapshot,
    meeting: MeetingRecord,
    format: MeetingExportFormat,
    options: ExportOptions
  ) async throws -> URL {
    if format == .visualPNG { return try writeVisualPNG(meeting: meeting, snapshot: snapshot) }
    return try await Task.detached(priority: .userInitiated) {
      try Self.write(snapshot, format: format, options: options)
    }.value
  }

  /// 把快照按格式写入导出目录（任意线程）。
  static func write(
    _ snapshot: MeetingExportSnapshot,
    format: MeetingExportFormat,
    options: ExportOptions
  ) throws -> URL {
    let url = try destination(for: ExportFormatter.fileName(snapshot, format: format, scope: options.scope))
    switch format {
    case .markdown:
      try ExportFormatter.markdown(snapshot, options: options).write(to: url, atomically: true, encoding: .utf8)
    case .text:
      try ExportFormatter.plainText(snapshot, options: options).write(to: url, atomically: true, encoding: .utf8)
    case .subtitles:
      try ExportFormatter.subtitle(snapshot, kind: .srt, includeSpeakers: options.includeSpeakers)
        .write(to: url, atomically: true, encoding: .utf8)
    case .webVTT:
      try ExportFormatter.subtitle(snapshot, kind: .vtt, includeSpeakers: options.includeSpeakers)
        .write(to: url, atomically: true, encoding: .utf8)
    case .word:
      try ExportDocxWriter.document(markdown: ExportFormatter.markdown(snapshot, options: options), title: snapshot.title)
        .write(to: url, options: .atomic)
    case .pdf:
      try ExportPDFRenderer.write(
        markdown: ExportFormatter.markdown(snapshot, options: options),
        title: snapshot.title,
        to: url
      )
    case .audio:
      guard let source = snapshot.audioURL else { throw ExportError.noAudio }
      // 原样带出：不转码、不重新封装。同卷优先硬链接（瞬间完成、不占额外空间），失败再拷贝。
      do {
        try FileManager.default.linkItem(at: source, to: url)
      } catch {
        try FileManager.default.copyItem(at: source, to: url)
      }
    case .archive:
      let base = ExportFormatter.safeFileName(snapshot.title)
      let zip = try ZipArchiveWriter(url: url)
      try zip.addEntry(path: "\(base).md", text: ExportFormatter.markdown(snapshot))
      try zip.addEntry(path: "\(base).json", data: ExportFormatter.backupJSON(snapshot))
      try zip.addEntry(path: "\(base).srt", text: ExportFormatter.subtitle(snapshot, kind: .srt))
      if let audio = snapshot.audioURL {
        try zip.addFile(path: "audio/\(ExportFormatter.safeFileName(audio.lastPathComponent))", contentsOf: audio)
      }
      try zip.finalize()
    case .backup:
      try ExportFormatter.backupJSON(snapshot).write(to: url, options: .atomic)
    case .visualPNG:
      throw ExportError.renderFailed
    }
    return url
  }

  // MARK: - 私有

  /// 准备目标路径：建目录并删掉同名旧文件（硬链接与拷贝都要求目标不存在）。
  private static func destination(for fileName: String) throws -> URL {
    let directory = exportDirectory
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent(fileName)
    if FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
    return url
  }

  @MainActor
  private func writeVisualPNG(meeting: MeetingRecord, snapshot: MeetingExportSnapshot) throws -> URL {
    guard let visual = meeting.visualSummary, !visual.stale else { throw ExportError.noVisualSummary }
    let renderer = ImageRenderer(
      content: VisualSummaryPoster(meeting: meeting, visual: visual)
        .frame(width: 1_200)
        .fixedSize(horizontal: false, vertical: true)
        .padding(48)
        .background(Color.white)
    )
    renderer.proposedSize = ProposedViewSize(width: 1_296, height: nil)
    renderer.scale = 4.0 / 3.0
    guard let data = renderer.uiImage?.pngData() else { throw ExportError.renderFailed }
    let url = try Self.destination(for: ExportFormatter.fileName(snapshot, format: .visualPNG, scope: .all))
    try data.write(to: url, options: .atomic)
    return url
  }
}
