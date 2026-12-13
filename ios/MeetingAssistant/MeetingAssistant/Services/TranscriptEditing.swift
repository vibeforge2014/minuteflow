//
//  TranscriptEditing.swift
//  MeetingAssistant
//
//  逐字稿批量编辑的纯逻辑（移植自桌面端 src/lib/transcript.ts 与 meeting-merge.ts）：
//  - 查找 / 替换：不区分大小写、字面量匹配（不走正则，`$&` 之类原样写入）；
//  - 一级撤销快照：只回滚「仍等于替换结果」的段落，请求后又被改过的段落保持不动；
//  - 发言人统计、改名与合并（iOS 片段只有展示名，合并即把来源名改为目标名）；
//  - 文本变更后标记纪要过期。
//  所属层：服务层（无 UI；模型操作需在主线程调用）。
//

import Foundation

// MARK: - 查找

/// 逐字稿查找与字面量替换（不区分大小写）。
enum TranscriptFind {
  /// needle 在 text 中所有不重叠出现位置（不区分大小写）。
  static func ranges(of needle: String, in text: String) -> [Range<String.Index>] {
    guard !needle.isEmpty, !text.isEmpty else { return [] }
    var result: [Range<String.Index>] = []
    var start = text.startIndex
    while start < text.endIndex,
      let range = text.range(of: needle, options: [.caseInsensitive], range: start..<text.endIndex)
    {
      guard range.upperBound > range.lowerBound else { break }
      result.append(range)
      start = range.upperBound
    }
    return result
  }

  /// needle 在 text 中出现的次数（与查找同一口径）。
  static func count(of needle: String, in text: String) -> Int {
    ranges(of: needle, in: text).count
  }

  /// 把 needle 替换为 replacement。occurrence 为 nil 时全部替换，否则只替换第 occurrence 处（0 起）。
  static func replacing(
    _ needle: String,
    with replacement: String,
    in text: String,
    occurrence: Int? = nil
  ) -> (text: String, count: Int) {
    let found = ranges(of: needle, in: text)
    guard !found.isEmpty else { return (text, 0) }
    let targets: [Range<String.Index>]
    if let occurrence {
      guard found.indices.contains(occurrence) else { return (text, 0) }
      targets = [found[occurrence]]
    } else {
      targets = found
    }
    var output = ""
    var cursor = text.startIndex
    for range in targets {
      output += text[cursor..<range.lowerBound]
      output += replacement
      cursor = range.upperBound
    }
    output += text[cursor...]
    return (output, targets.count)
  }
}

// MARK: - 撤销快照

/// 一段文本改动的撤销记录：改动前后的文本与改动前的原稿状态。
struct TextUndoEntry: Equatable {
  let id: UUID
  let before: String
  let after: String
  let rawTextBefore: String?
  let isCorrectedBefore: Bool
}

/// 一次批量改动（全部替换 / AI 校对 / 恢复原稿）的撤销快照。
struct TextUndoSnapshot: Equatable {
  var entries: [TextUndoEntry]
  /// 实际改动的处数（替换按出现次数，校对按段数）。
  var occurrences: Int

  var segmentCount: Int { entries.count }
  var isEmpty: Bool { entries.isEmpty }
}

/// 撤销结果：回滚的段落数与因之后又被改过而跳过的段落数。
struct UndoOutcome: Equatable {
  var restored: Int
  var skipped: Int
}

/// 发言人统计。
struct SpeakerTally: Identifiable, Equatable, Hashable {
  let name: String
  let count: Int
  var id: String { name }
}

// MARK: - 模型编辑

/// 作用在 SwiftData 片段上的批量编辑；调用方负责保存上下文。
@MainActor
enum TranscriptEditing {
  /// 文本或发言人改动后：刷新会议更新时间；已生成过纪要时标记纪要过期。
  static func markTranscriptEdited(_ meeting: MeetingRecord?) {
    guard let meeting else { return }
    meeting.updatedAt = .now
    if meeting.lastSummaryAt != nil {
      meeting.summaryIsStale = true
    }
  }

  /// 预览全部替换会影响多少段、多少处。
  static func replacePreview(
    needle: String,
    in segments: [TranscriptSegmentRecord]
  ) -> (segments: Int, occurrences: Int) {
    var segmentCount = 0
    var occurrences = 0
    for segment in segments {
      let count = TranscriptFind.count(of: needle, in: segment.text)
      if count > 0 {
        segmentCount += 1
        occurrences += count
      }
    }
    return (segmentCount, occurrences)
  }

  /// 在给定片段内全部替换；返回撤销快照（未命中时为空快照）。
  @discardableResult
  static func replaceAll(
    needle: String,
    with replacement: String,
    in segments: [TranscriptSegmentRecord]
  ) -> TextUndoSnapshot {
    var snapshot = TextUndoSnapshot(entries: [], occurrences: 0)
    guard !needle.isEmpty else { return snapshot }
    for segment in segments {
      let result = TranscriptFind.replacing(needle, with: replacement, in: segment.text)
      guard result.count > 0, result.text != segment.text else { continue }
      snapshot.entries.append(
        TextUndoEntry(
          id: segment.id,
          before: segment.text,
          after: result.text,
          rawTextBefore: segment.rawText,
          isCorrectedBefore: segment.isCorrected
        )
      )
      snapshot.occurrences += result.count
      segment.text = result.text
    }
    return snapshot
  }

  /// 只替换某一段的第 occurrence 处。
  @discardableResult
  static func replace(
    needle: String,
    with replacement: String,
    occurrence: Int,
    in segment: TranscriptSegmentRecord
  ) -> TextUndoSnapshot {
    let result = TranscriptFind.replacing(needle, with: replacement, in: segment.text, occurrence: occurrence)
    guard result.count > 0, result.text != segment.text else {
      return TextUndoSnapshot(entries: [], occurrences: 0)
    }
    let entry = TextUndoEntry(
      id: segment.id,
      before: segment.text,
      after: result.text,
      rawTextBefore: segment.rawText,
      isCorrectedBefore: segment.isCorrected
    )
    segment.text = result.text
    return TextUndoSnapshot(entries: [entry], occurrences: result.count)
  }

  /// 撤销一次批量改动：只回滚当前文本仍等于改动结果的段落。
  @discardableResult
  static func undo(_ snapshot: TextUndoSnapshot, in segments: [TranscriptSegmentRecord]) -> UndoOutcome {
    let byID = Dictionary(segments.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var outcome = UndoOutcome(restored: 0, skipped: 0)
    for entry in snapshot.entries {
      guard let segment = byID[entry.id], segment.text == entry.after else {
        outcome.skipped += 1
        continue
      }
      segment.text = entry.before
      segment.rawText = entry.rawTextBefore
      segment.isCorrected = entry.isCorrectedBefore
      outcome.restored += 1
    }
    return outcome
  }

  /// 恢复原稿：文本回到 rawText，清除校对标记；返回可撤销的记录。
  static func restoreOriginal(_ segment: TranscriptSegmentRecord) -> TextUndoSnapshot? {
    guard let raw = segment.rawText else { return nil }
    let entry = TextUndoEntry(
      id: segment.id,
      before: segment.text,
      after: raw,
      rawTextBefore: segment.rawText,
      isCorrectedBefore: segment.isCorrected
    )
    segment.text = raw
    segment.rawText = nil
    segment.isCorrected = false
    return TextUndoSnapshot(entries: [entry], occurrences: 1)
  }

  /// 应用 AI 校对结果（合并安全）：只改请求期间用户没动过的段落，保留原稿并打上校对标记。
  /// - Parameters:
  ///   - edits: 片段 id → 校对后文本。
  ///   - before: 发起请求时的片段 id → 文本快照。
  /// - Returns: 撤销快照与因用户已改动而跳过的段数。
  static func applyCorrections(
    _ edits: [UUID: String],
    before: [UUID: String],
    to segments: [TranscriptSegmentRecord]
  ) -> (snapshot: TextUndoSnapshot, skippedEdited: Int) {
    let current = Dictionary(segments.map { ($0.id, $0.text) }, uniquingKeysWith: { first, _ in first })
    let plan = TranscriptCorrectionMerge.mergeable(edits: edits, before: before, current: current)
    var snapshot = TextUndoSnapshot(entries: [], occurrences: 0)
    for segment in segments {
      guard let next = plan.apply[segment.id] else { continue }
      snapshot.entries.append(
        TextUndoEntry(
          id: segment.id,
          before: segment.text,
          after: next,
          rawTextBefore: segment.rawText,
          isCorrectedBefore: segment.isCorrected
        )
      )
      segment.rawText = segment.rawText ?? segment.text
      segment.text = next
      segment.isCorrected = true
    }
    snapshot.occurrences = snapshot.entries.count
    return (snapshot, plan.skipped)
  }

  // MARK: 发言人

  /// 按首次出现顺序统计发言人及其片段数。
  static func speakerTallies(_ segments: [TranscriptSegmentRecord]) -> [SpeakerTally] {
    SpeakerRoster.tallies(names: segments.map(\.speaker))
  }

  /// 把 source 名下的全部片段改为 target（改名与合并共用）；返回被改动的片段 id。
  @discardableResult
  static func reassignSpeaker(
    from source: String,
    to target: String,
    in segments: [TranscriptSegmentRecord]
  ) -> [UUID] {
    let name = target.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name != source else { return [] }
    var changed: [UUID] = []
    for segment in segments where segment.speaker == source {
      segment.speaker = name
      changed.append(segment.id)
    }
    return changed
  }

  /// 撤销发言人改名 / 合并：只回滚仍是 target 的片段。
  @discardableResult
  static func undoReassign(
    ids: [UUID],
    from source: String,
    to target: String,
    in segments: [TranscriptSegmentRecord]
  ) -> Int {
    let idSet = Set(ids)
    var restored = 0
    for segment in segments where idSet.contains(segment.id) && segment.speaker == target {
      segment.speaker = source
      restored += 1
    }
    return restored
  }
}

/// 发言人名单的纯逻辑。
enum SpeakerRoster {
  /// 按首次出现顺序统计。
  static func tallies(names: [String]) -> [SpeakerTally] {
    var order: [String] = []
    var counts: [String: Int] = [:]
    for name in names {
      if counts[name] == nil { order.append(name) }
      counts[name, default: 0] += 1
    }
    return order.map { SpeakerTally(name: $0, count: counts[$0] ?? 0) }
  }

  /// 合并后的名单：source 的计数并入 target。
  static func merged(_ tallies: [SpeakerTally], source: String, into target: String) -> [SpeakerTally] {
    guard source != target, let moved = tallies.first(where: { $0.name == source }) else { return tallies }
    let hasTarget = tallies.contains { $0.name == target }
    return tallies.compactMap { tally in
      if tally.name == source {
        return hasTarget ? nil : SpeakerTally(name: target, count: tally.count)
      }
      if tally.name == target { return SpeakerTally(name: target, count: tally.count + moved.count) }
      return tally
    }
  }
}
