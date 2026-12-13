//
//  MeetingSearch.swift
//  MeetingAssistant
//
//  会议全文搜索（移植自桌面端 shared/meeting-search.mjs 与 src/lib/library.ts）：
//  NFKC + 小写归一化，空白切分多关键词（AND 语义），按命中位置打分排序；
//  标题未覆盖全部关键词时提取一行居中命中摘要；提供高亮切片与会议库时间分组。
//

import Foundation

enum MeetingSearch {
  // MARK: - 归一化

  /// NFKC + 小写（全半角、大小写不敏感）。
  static func normalize(_ value: String) -> String {
    value.precomposedStringWithCompatibilityMapping.lowercased()
  }

  /// 切分为去重后的归一化词项。
  static func terms(_ query: String) -> [String] {
    var seen = Set<String>()
    return normalize(query)
      .split(whereSeparator: \.isWhitespace)
      .map(String.init)
      .filter { seen.insert($0).inserted }
  }

  // MARK: - 检索字段

  struct Fields {
    var title: String
    var meta: String
    var notes: String
    var summary: String
    var transcript: String
  }

  /// 只提取用户可见文本。
  @MainActor
  static func fields(of meeting: MeetingRecord) -> Fields {
    let summary = [
      meeting.summaryOverview,
      meeting.detectedMeetingType,
      meeting.summaryText,
      meeting.decisionsText,
      meeting.openQuestionsText,
      meeting.risksText,
      meeting.nextStepsText,
      meeting.actionItems.map { [$0.title, $0.owner].filter { !$0.isEmpty }.joined(separator: " ") }
        .joined(separator: "\n"),
    ].filter { !$0.isEmpty }.joined(separator: "\n")
    return Fields(
      title: meeting.title,
      meta: [meeting.participantsText, meeting.tagsText, meeting.goal, meeting.agenda]
        .filter { !$0.isEmpty }.joined(separator: "\n"),
      notes: meeting.personalNotes,
      summary: summary,
      transcript: meeting.orderedSegments.map { "\($0.speaker) \($0.text)" }.joined(separator: "\n")
    )
  }

  // MARK: - 打分与过滤

  /// 相关度：40 标题全命中 / 30 标题部分命中 / 20 纪要或元信息 / 15 笔记 / 10 仅逐字稿；0 不命中。
  static func score(_ fields: Fields, terms: [String]) -> Int {
    guard !terms.isEmpty else { return 1 }
    let title = normalize(fields.title)
    let meta = normalize(fields.meta)
    let notes = normalize(fields.notes)
    let summary = normalize(fields.summary)
    let transcript = normalize(fields.transcript)
    let all = [title, meta, notes, summary, transcript].joined(separator: "\n")
    guard terms.allSatisfy({ all.contains($0) }) else { return 0 }
    if terms.allSatisfy({ title.contains($0) }) { return 40 }
    if terms.contains(where: { title.contains($0) }) { return 30 }
    if terms.contains(where: { summary.contains($0) || meta.contains($0) }) { return 20 }
    if terms.contains(where: { notes.contains($0) }) { return 15 }
    return 10
  }

  /// 搜索结果：会议 + 摘要（标题已全命中时为 nil）。
  struct Hit: Identifiable {
    let meeting: MeetingRecord
    let snippet: String?
    var id: UUID { meeting.id }
  }

  /// 过滤并按相关度、时间倒序排列。
  @MainActor
  static func search(_ meetings: [MeetingRecord], query: String) -> [Hit] {
    let terms = terms(query)
    guard !terms.isEmpty else { return meetings.map { Hit(meeting: $0, snippet: nil) } }
    return meetings
      .map { meeting -> (MeetingRecord, Fields, Int) in
        let fields = fields(of: meeting)
        return (meeting, fields, score(fields, terms: terms))
      }
      .filter { $0.2 > 0 }
      .sorted { lhs, rhs in
        lhs.2 != rhs.2 ? lhs.2 > rhs.2 : lhs.0.startedAt > rhs.0.startedAt
      }
      .map { Hit(meeting: $0.0, snippet: snippet(fields: $0.1, terms: terms)) }
  }

  // MARK: - 命中摘要

  private static func cleanLine(_ line: String) -> String {
    line
      .replacingOccurrences(of: #"^\s*(?:#{1,6}\s+|[-*•·]\s+|\d+[.、)]\s+|>\s+)"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\*\*([^*]+)\*\*"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces)
  }

  /// 标题之外的命中摘要：依次在纪要 → 笔记 → 元信息 → 逐字稿里找命中词最多的一行并居中截取。
  static func snippet(fields: Fields, terms: [String], maxLength: Int = 32) -> String? {
    let title = normalize(fields.title)
    let missing = terms.filter { !title.contains($0) }
    guard !missing.isEmpty else { return nil }
    for source in [fields.summary, fields.notes, fields.meta, fields.transcript] where !source.isEmpty {
      var best: (line: String, hits: Int, index: Int, length: Int) = ("", 0, -1, 0)
      for raw in source.split(whereSeparator: \.isNewline) {
        let line = cleanLine(String(raw))
        guard !line.isEmpty else { continue }
        let normalized = normalize(line)
        var hits = 0
        var firstIndex = -1
        var firstLength = 0
        for term in missing {
          if let range = normalized.range(of: term) {
            hits += 1
            let index = normalized.distance(from: normalized.startIndex, to: range.lowerBound)
            if firstIndex == -1 || index < firstIndex {
              firstIndex = index
              firstLength = term.count
            }
          }
        }
        if hits > best.hits {
          best = (line, hits, firstIndex, firstLength)
          if hits == missing.count { break }
        }
      }
      if best.hits > 0, best.index >= 0 {
        return centeredExcerpt(best.line, matchIndex: best.index, matchLength: best.length, maxLength: maxLength)
      }
    }
    return nil
  }

  private static func centeredExcerpt(_ line: String, matchIndex: Int, matchLength: Int, maxLength: Int) -> String {
    let characters = Array(line)
    let maxBefore = max(4, min(8, (maxLength - matchLength) / 3))
    if characters.count <= maxLength && matchIndex <= maxBefore + 4 { return line }
    var start = max(0, matchIndex - maxBefore)
    let end = min(characters.count, start + maxLength)
    if end - start < maxLength && start > 0 { start = max(0, min(start, end - maxLength)) }
    let body = String(characters[start..<end]).trimmingCharacters(in: .whitespaces)
    return (start > 0 ? "…" : "") + body + (end < characters.count ? "…" : "")
  }

  // MARK: - 高亮

  /// 返回原文中所有命中区间（已合并重叠）；逐字符归一化后映射回原文位置。
  static func highlightRanges(in text: String, query: String) -> [Range<String.Index>] {
    let terms = terms(query)
    guard !terms.isEmpty, !text.isEmpty else { return [] }
    var normalized: [Character] = []
    var owners: [Range<String.Index>] = []
    var index = text.startIndex
    while index < text.endIndex {
      let next = text.index(after: index)
      for character in normalize(String(text[index..<next])) {
        normalized.append(character)
        owners.append(index..<next)
      }
      index = next
    }
    var ranges: [Range<String.Index>] = []
    for term in terms {
      let needle = Array(term)
      guard !needle.isEmpty, needle.count <= normalized.count else { continue }
      var cursor = 0
      while cursor + needle.count <= normalized.count {
        if Array(normalized[cursor..<(cursor + needle.count)]) == needle {
          ranges.append(owners[cursor].lowerBound..<owners[cursor + needle.count - 1].upperBound)
          cursor += needle.count
        } else {
          cursor += 1
        }
      }
    }
    ranges.sort { $0.lowerBound < $1.lowerBound }
    var merged: [Range<String.Index>] = []
    for range in ranges {
      if let last = merged.last, range.lowerBound <= last.upperBound {
        merged[merged.count - 1] = last.lowerBound..<max(last.upperBound, range.upperBound)
      } else {
        merged.append(range)
      }
    }
    return merged
  }

  /// 生成带高亮的 AttributedString。
  static func highlighted(_ text: String, query: String) -> AttributedString {
    var result = AttributedString()
    var cursor = text.startIndex
    for range in highlightRanges(in: text, query: query) {
      if cursor < range.lowerBound { result += AttributedString(String(text[cursor..<range.lowerBound])) }
      var match = AttributedString(String(text[range]))
      match.inlinePresentationIntent = .stronglyEmphasized
      match.backgroundColor = MeetingTheme.primary.opacity(0.18)
      result += match
      cursor = range.upperBound
    }
    if cursor < text.endIndex { result += AttributedString(String(text[cursor...])) }
    return result
  }
}

// MARK: - 会议库分组

/// 会议库分组：收藏置顶，其余按今天 / 本周 / 更早；搜索时不单列收藏。
struct LibraryGroup: Identifiable {
  enum Kind: String { case favorites, today, week, earlier }
  let kind: Kind
  let hits: [MeetingSearch.Hit]

  var id: String { kind.rawValue }

  var label: String {
    switch kind {
    case .favorites: "收藏"
    case .today: "今天"
    case .week: "本周"
    case .earlier: "更早"
    }
  }

  @MainActor
  static func group(_ hits: [MeetingSearch.Hit], searching: Bool, now: Date = .now) -> [LibraryGroup] {
    var favorites: [MeetingSearch.Hit] = []
    var today: [MeetingSearch.Hit] = []
    var week: [MeetingSearch.Hit] = []
    var earlier: [MeetingSearch.Hit] = []
    for hit in hits {
      if !searching && hit.meeting.isFavorite {
        favorites.append(hit)
        continue
      }
      let days = now.timeIntervalSince(hit.meeting.startedAt) / 86_400
      if days < 1 { today.append(hit) } else if days < 7 { week.append(hit) } else { earlier.append(hit) }
    }
    return [
      LibraryGroup(kind: .favorites, hits: favorites),
      LibraryGroup(kind: .today, hits: today),
      LibraryGroup(kind: .week, hits: week),
      LibraryGroup(kind: .earlier, hits: earlier),
    ].filter { !$0.hits.isEmpty }
  }
}
