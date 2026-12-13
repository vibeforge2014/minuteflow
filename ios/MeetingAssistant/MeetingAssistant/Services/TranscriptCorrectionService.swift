//
//  TranscriptCorrectionService.swift
//  MeetingAssistant
//
//  受控 AI 校对（移植自桌面端 electron/services/transcript-correction.mjs）：
//  1. 只修同音错别字、术语/人名拼写与明显标点，不润色、不补事实；
//  2. 安全护栏：数值/金额/日期、否定极性不得变动，长度不得异常漂移；
//     热词表里明确的「误听 → 标准写法」（如 尔开→二开）放行；
//  3. 滑窗：每批最多 20 段（约 2200 字）+ 3 段只读前文，低置信段标注 [低置信]；
//  4. 保留原稿 rawText，结果按「请求期间用户没改过」合并，避免覆盖用户编辑。
//  桌面端的拼音音近召回（phonetic-hotwords）未移植，仅用热词表别名提示。
//  所属层：服务层（纯逻辑 + 网络调用 + 全局任务中心）。
//

import Foundation
import Observation

// MARK: - 输入与结果

/// 送去校对的片段快照（与 SwiftData 解耦，便于测试与跨 await 持有）。
struct CorrectionSegment: Hashable {
  let id: UUID
  let speaker: String
  let text: String
  let confidence: Double?
  let isFinal: Bool

  init(id: UUID = UUID(), speaker: String = "发言人", text: String, confidence: Double? = nil, isFinal: Bool = true) {
    self.id = id
    self.speaker = speaker
    self.text = text
    self.confidence = confidence
    self.isFinal = isFinal
  }

  var isLowConfidence: Bool {
    guard let confidence, confidence.isFinite, confidence >= 0 else { return false }
    return confidence < TranscriptCorrectionGuard.lowConfidenceThreshold
  }
}

/// 一个校对批次：只读前文 + 待校对段落。
struct CorrectionWindow: Equatable {
  var context: [CorrectionSegment]
  var target: [CorrectionSegment]
}

/// 护栏拒绝原因。
enum CorrectionRejectReason: String, Equatable {
  case empty
  case unchanged
  case lengthDrift
  case numericMismatch
  case negationFlip
}

/// 护栏判定。
enum CorrectionVerdict: Equatable {
  case accepted
  case rejected(CorrectionRejectReason)

  var isAccepted: Bool { self == .accepted }
}

/// 一次整场校对的结果。
struct CorrectionOutcome: Equatable {
  var corrected: Int
  var rejected: Int
  var skippedEdited: Int
  var failedBatches: Int

  /// 结果提示文案。
  var message: String {
    if corrected > 0 {
      var parts = ["已校对：修正 \(corrected) 段"]
      if rejected > 0 { parts.append("安全护栏拦截 \(rejected) 处") }
      if skippedEdited > 0 { parts.append("\(skippedEdited) 段你已改过，未覆盖") }
      return parts.joined(separator: "，")
    }
    if rejected > 0 { return "未采纳修改：安全护栏拦截 \(rejected) 处" }
    if failedBatches > 0 { return "有 \(failedBatches) 批结果无法解析，未作修改" }
    return "未发现明显错误"
  }
}

// MARK: - 安全护栏

/// 校对安全护栏（与桌面端 validateCorrectionSafety 同口径）。
enum TranscriptCorrectionGuard {
  static let lowConfidenceThreshold = 0.55

  private static let chineseNumeral = try! NSRegularExpression(
    pattern: "[零〇一二两三四五六七八九十百千万亿]+(?:\\s*(?:个|次|天|周|月|年|小时|分钟|秒|点|分|元|块|万|亿|千|百|倍|成|折|家|人|项|条|期|版|季度|楼|号))?"
  )
  private static let arabicNumeral = try! NSRegularExpression(
    pattern: "[0-9]+(?:[.,:/-][0-9]+)*(?:\\s*(?:%|‰|个|次|天|周|月|年|小时|分钟|秒|点|分|元|块|万|亿|千|百|k|K|m|M|ms|s|GB|MB|KB|TB|QPS|TPS|FPS))?"
  )
  private static let negation = try! NSRegularExpression(
    pattern: "(?:不能|不得|不可|不会|不要|不是|不再|没有|尚未|无法|无需|无须|禁止|拒绝|并非|切勿|切忌|取消|不|没|未|非|无|别|否)"
  )

  private static let cnDigits: [Character: Int] = [
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
  ]
  private static let cnUnits: [Character: Int] = ["十": 10, "百": 100, "千": 1000, "万": 10000, "亿": 100_000_000]

  private static func matches(_ regex: NSRegularExpression, in text: String) -> [String] {
    let ns = text as NSString
    return regex.matches(in: text, range: NSRange(location: 0, length: ns.length)).map { ns.substring(with: $0.range) }
  }

  /// 中文数字转阿拉伯数值（保留单位后缀，避免「三万」和「三天」混淆）。
  static func normalizeChineseNumber(_ raw: String) -> String {
    let text = raw.trimmingCharacters(in: .whitespaces)
    guard !text.isEmpty else { return "" }
    let body = String(text.prefix { cnDigits[$0] != nil || cnUnits[$0] != nil })
    guard !body.isEmpty else { return text }
    let suffix = String(text.dropFirst(body.count)).trimmingCharacters(in: .whitespaces)
    if !body.contains(where: { cnUnits[$0] != nil }) && body.count >= 2 {
      return body.map { String(cnDigits[$0] ?? 0) }.joined() + suffix
    }
    var total = 0
    var section = 0
    var current = 0
    for ch in body {
      if let digit = cnDigits[ch] {
        current = digit
      } else if let unit = cnUnits[ch] {
        if unit >= 10000 {
          section = (section + current).multipliedReportingOverflow(by: unit).partialValue
          total = total.addingReportingOverflow(section).partialValue
          section = 0
          current = 0
        } else {
          if current == 0 && unit == 10 { current = 1 }
          section += current * unit
          current = 0
        }
      }
    }
    return "\(total + section + current)\(suffix)"
  }

  /// 标准化数值记号（阿拉伯数字 + 明确的中文数量词）。
  static func numericTokens(in text: String) -> [String] {
    var tokens: [String] = []
    for match in matches(arabicNumeral, in: text) {
      tokens.append(
        match.replacingOccurrences(of: "\\s+", with: "", options: .regularExpression)
          .replacingOccurrences(of: ",", with: "")
          .lowercased()
      )
    }
    for match in matches(chineseNumeral, in: text) {
      let raw = match.trimmingCharacters(in: .whitespaces)
      // 单独的「一」多为副词（一下、一起），不当数量。
      if raw == "一" { continue }
      let normalized = normalizeChineseNumber(raw)
      if !normalized.isEmpty { tokens.append(normalized.lowercased()) }
    }
    return tokens
  }

  /// 否定词数量（捕获肯定↔否定翻转）。
  static func negationCount(in text: String) -> Int {
    let ns = text as NSString
    return negation.numberOfMatches(in: text, range: NSRange(location: 0, length: ns.length))
  }

  /// 中英混合语义长度：汉字/标点计 1，连续英文/数字串按长度计 1–3。
  static func semanticUnitLength(_ text: String) -> Int {
    let chars = Array(text.filter { !$0.isWhitespace })
    func isWordChar(_ c: Character) -> Bool {
      c.isASCII && (c.isLetter || c.isNumber || "._/-".contains(c))
    }
    var units = 0
    var index = 0
    while index < chars.count {
      if isWordChar(chars[index]) {
        var end = index
        while end < chars.count && isWordChar(chars[end]) { end += 1 }
        let length = end - index
        units += min(3, max(1, Int((Double(length) / 4).rounded(.up))))
        index = end
      } else {
        units += 1
        index += 1
      }
    }
    return units
  }

  private static func hasNumericOrNegationSignal(_ term: String) -> Bool {
    !numericTokens(in: term).isEmpty || negationCount(in: term) > 0
  }

  private static func stripUpTo(_ text: String, _ needle: String, limit: Int) -> String {
    guard limit > 0 else { return text }
    var output = text
    var remaining = limit
    while remaining > 0, let range = output.range(of: needle, options: .caseInsensitive) {
      output.removeSubrange(range)
      remaining -= 1
    }
    return output
  }

  /// 剥离明确由热词修正引入的数值/否定字差异（尔开→二开、吴感→无感），其余正文仍严格校验。
  static func neutralizeHotwordSubstitutions(
    raw: String,
    next: String,
    allowedHotwords: [String],
    allowedAliases: [HotwordAlias]
  ) -> (raw: String, next: String) {
    let active = Array(
      Set(
        allowedHotwords
          .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
          .filter { $0.count >= 2 && hasNumericOrNegationSignal($0) }
      )
    ).sorted { $0.count > $1.count }
    guard !active.isEmpty else { return (raw, next) }
    var rawCheck = raw
    var nextCheck = next
    for term in active {
      let added = TranscriptFind.count(of: term, in: nextCheck) - TranscriptFind.count(of: term, in: rawCheck)
      guard added > 0 else { continue }
      nextCheck = stripUpTo(nextCheck, term, limit: added)
      var remaining = added
      let spans = allowedAliases
        .filter { $0.canonical.lowercased() == term.lowercased() && !$0.alias.isEmpty }
        .map(\.alias)
      for span in spans where remaining > 0 {
        let removed = min(
          remaining,
          max(0, TranscriptFind.count(of: span, in: rawCheck) - TranscriptFind.count(of: span, in: nextCheck))
        )
        if removed > 0 {
          rawCheck = stripUpTo(rawCheck, span, limit: removed)
          remaining -= removed
        }
      }
    }
    return (rawCheck, nextCheck)
  }

  /// 判定一条校对结果能否采纳。
  static func validate(
    original: String,
    corrected: String,
    allowedHotwords: [String] = [],
    allowedAliases: [HotwordAlias] = []
  ) -> CorrectionVerdict {
    let raw = original.trimmingCharacters(in: .whitespacesAndNewlines)
    let next = corrected.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty, !next.isEmpty else { return .rejected(.empty) }
    guard raw != next else { return .rejected(.unchanged) }

    let rawLength = semanticUnitLength(raw)
    let nextLength = semanticUnitLength(next)
    if rawLength >= 10 {
      let ratio = Double(nextLength) / Double(rawLength)
      if ratio < 0.65 || ratio > 1.35 { return .rejected(.lengthDrift) }
    } else if nextLength > rawLength + 6 || nextLength < max(1, rawLength - 4) {
      return .rejected(.lengthDrift)
    }

    let checked = allowedHotwords.isEmpty
      ? (raw: raw, next: next)
      : neutralizeHotwordSubstitutions(
        raw: raw, next: next, allowedHotwords: allowedHotwords, allowedAliases: allowedAliases)

    if numericTokens(in: checked.raw) != numericTokens(in: checked.next) {
      return .rejected(.numericMismatch)
    }
    if negationCount(in: checked.raw) != negationCount(in: checked.next) {
      return .rejected(.negationFlip)
    }
    return .accepted
  }
}

// MARK: - 批次规划与提示词

enum TranscriptCorrectionPlanner {
  /// 按处理质量取批次大小：高精度更小批、更专注；快速更大批、更少请求。
  static func limits(for quality: ProcessingQuality) -> (segments: Int, chars: Int) {
    switch quality {
    case .fast: (30, 3_200)
    case .standard: (20, 2_200)
    case .high: (12, 1_400)
    }
  }

  /// 把定稿片段切成批次；每批附带前面若干段只读上下文。
  static func windows(
    for segments: [CorrectionSegment],
    maxSegments: Int = 20,
    maxChars: Int = 2_200,
    overlap: Int = 3
  ) -> [CorrectionWindow] {
    let eligible = segments.filter {
      $0.isFinal && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    guard !eligible.isEmpty, maxSegments > 0 else { return [] }
    var windows: [CorrectionWindow] = []
    var cursor = 0
    while cursor < eligible.count {
      var target: [CorrectionSegment] = []
      var chars = 0
      while cursor < eligible.count && target.count < maxSegments {
        let segment = eligible[cursor]
        let length = segment.text.count + 24
        if !target.isEmpty && chars + length > maxChars { break }
        target.append(segment)
        chars += length
        cursor += 1
      }
      let start = cursor - target.count
      let context = Array(eligible[max(0, start - overlap)..<start])
      windows.append(CorrectionWindow(context: context, target: target))
    }
    return windows
  }

  /// 挑出与当前批次相关的误听提示：命中原文的优先，其次是会议里出现过的。
  static func aliasHints(for target: [CorrectionSegment], aliases: [HotwordAlias], limit: Int = 24) -> [HotwordAlias] {
    let joined = target.map(\.text).joined(separator: "\n").lowercased()
    var matched: [HotwordAlias] = []
    var rest: [HotwordAlias] = []
    var seen = Set<String>()
    for item in aliases where !item.alias.isEmpty && !item.canonical.isEmpty {
      let key = "\(item.alias.lowercased())=>\(item.canonical.lowercased())"
      guard seen.insert(key).inserted else { continue }
      if joined.contains(item.alias.lowercased()) {
        matched.append(item)
      } else if item.matchedInText {
        rest.insert(item, at: 0)
      } else {
        rest.append(item)
      }
    }
    return Array((matched + rest).prefix(limit))
  }

  /// 校对提示词（与桌面端 buildCorrectionPrompt 同规则）。
  static func prompt(
    title: String,
    participants: [String],
    hotwords: [String],
    aliases: [HotwordAlias],
    window: CorrectionWindow,
    label: (CorrectionSegment) -> String
  ) -> String {
    func line(_ segment: CorrectionSegment, flagLowConfidence: Bool) -> String {
      let flag = flagLowConfidence && segment.isLowConfidence ? " [低置信]" : ""
      let speaker = segment.speaker.isEmpty ? "发言人" : segment.speaker
      return "[\(label(segment))]\(flag) \(speaker): \(segment.text)"
    }
    let hints = aliasHints(for: window.target, aliases: aliases)
    var parts: [String] = [
      "你是严谨的中文/中英混合语音转写校对员。请对下方「待校对段落」做最小化纠错，只修复明显的语音识别错误。",
      "严格遵守以下规则：",
      "1. 只允许修复：同音/近音错别字、专业术语/产品名/人名拼写错误、英文缩写大小写、明显遗漏或错位的标点。",
      "2. 严禁修改普通金额、数量、百分比、日期、版本号与时间；仅当修复明确命中「参考热词」的同音误听（例如把误听词改为热词表中的「二开」「三同步」「4A」「2+2」等标准写法）时，才允许改为对应热词。",
      "3. 严禁改变句子的否定含义（如「不/没/未/无/禁止/取消」绝对不能增删或翻转）；仅当否定字属于热词本身的一部分（如误听为「吴感」改为热词「无感」）时按热词修正。",
      "4. 严禁润色口语、删减内容、合并句子或补充说话人没有说过的信息。没有明显识别错误的段落不要出现在结果中。",
      "5. 标注 [低置信] 的段落最可能存在误识别，请结合前后文语境逐一核对：若确属误听则改为标准热词，若原词在当前语境下本意合理则保持原文不动。",
      "会议主题：\(title.isEmpty ? "未命名会议" : title)",
    ]
    if !participants.isEmpty { parts.append("参会人：\(participants.joined(separator: "、"))") }
    if !hotwords.isEmpty { parts.append("参考热词（优先采用这些标准写法）：\(hotwords.joined(separator: "、"))") }
    if !hints.isEmpty {
      parts.append(
        "常见同音误识别对照（结合语境确认为误听时，优先将左侧改为右侧标准词）："
          + hints.map { "\($0.alias)→\($0.canonical)" }.joined(separator: "；")
      )
    }
    if !window.context.isEmpty {
      parts.append(
        "前文上下文（仅供理解指代，请勿修改）：\n"
          + window.context.map { line($0, flagLowConfidence: false) }.joined(separator: "\n")
      )
    }
    parts.append("待校对段落：\n" + window.target.map { line($0, flagLowConfidence: true) }.joined(separator: "\n"))
    parts.append(
      "只输出一个 JSON 对象，格式严格为：{\"corrections\":[{\"id\":\"原段落id\",\"text\":\"修正后的完整文本\"}]}。若全部无需修改，输出 {\"corrections\":[]}。"
    )
    return parts.joined(separator: "\n\n")
  }

  /// 解析模型输出：容忍 <think>、代码围栏、数字 id 与「[12]」形式的 id。
  /// - Returns: 段落标签 → 校对文本；无法解析时返回 nil。
  static func parseCorrections(_ raw: String) -> [String: String]? {
    var text = raw.replacingOccurrences(of: "<think>[\\s\\S]*?</think>", with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let object: Any?
    if let first = text.firstIndex(of: "{"), let last = text.lastIndex(of: "}"), first < last {
      text = String(text[first...last])
      object = text.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }
    } else if let first = text.firstIndex(of: "["), let last = text.lastIndex(of: "]"), first < last {
      object = String(text[first...last]).data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }
    } else {
      object = nil
    }
    let list: [Any]
    if let dict = object as? [String: Any] {
      guard let items = dict["corrections"] as? [Any] else { return nil }
      list = items
    } else if let items = object as? [Any] {
      list = items
    } else {
      return nil
    }
    var result: [String: String] = [:]
    for case let item as [String: Any] in list {
      guard let value = item["text"] as? String else { continue }
      let id: String
      if let string = item["id"] as? String {
        id = string
      } else if let number = item["id"] as? NSNumber {
        id = number.stringValue
      } else {
        continue
      }
      let label = id.trimmingCharacters(in: CharacterSet(charactersIn: "[] ").union(.whitespacesAndNewlines))
      guard !label.isEmpty else { continue }
      result[label] = value
    }
    return result
  }

  /// 繁体转简体（模型偶尔输出繁体）。
  static func simplify(_ text: String) -> String {
    text.applyingTransform(StringTransform("Hant-Hans"), reverse: false) ?? text
  }
}

// MARK: - 合并

enum TranscriptCorrectionMerge {
  /// 只应用请求期间用户没改过、且仍存在的片段。
  /// - Returns: 可应用的改动与因用户已改动而跳过的段数。
  static func mergeable(
    edits: [UUID: String],
    before: [UUID: String],
    current: [UUID: String]
  ) -> (apply: [UUID: String], skipped: Int) {
    var apply: [UUID: String] = [:]
    var skipped = 0
    for (id, text) in edits {
      guard let now = current[id] else { continue }
      if let original = before[id], original != now {
        skipped += 1
        continue
      }
      if text != now { apply[id] = text }
    }
    return (apply, skipped)
  }
}

// MARK: - 网络客户端

/// 最小 OpenAI 兼容 chat/completions 客户端（非流式；单批文本短，不需要 SSE）。
struct TranscriptCorrectionClient {
  let endpoint: URL
  let apiKey: String
  let model: String

  private struct Message: Encodable {
    let role: String
    let content: String
  }

  private struct Request: Encodable {
    let model: String
    let messages: [Message]
    let temperature: Double
    let responseFormat: [String: String]?

    enum CodingKeys: String, CodingKey {
      case model, messages, temperature
      case responseFormat = "response_format"
    }
  }

  private struct Response: Decodable {
    struct Choice: Decodable {
      struct Body: Decodable { let content: String? }
      let message: Body?
    }
    let choices: [Choice]
  }

  /// 把 Base URL 归一化为 …/chat/completions。
  static func endpoint(baseURL: String) -> URL? {
    guard var components = URLComponents(string: baseURL.trimmingCharacters(in: .whitespacesAndNewlines)),
      components.scheme != nil
    else { return nil }
    var path = components.path
    if !path.hasSuffix("/") { path += "/" }
    if !path.hasSuffix("chat/completions/") { path += "chat/completions" }
    components.path = path
    return components.url
  }

  /// 发送一次请求；网关不认 response_format 时剥离后重试一次。
  func complete(system: String, user: String) async throws -> String {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 120
    config.timeoutIntervalForResource = 300
    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }

    var useResponseFormat = true
    for attempt in 0..<2 {
      var request = URLRequest(url: endpoint)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
      request.httpBody = try JSONEncoder().encode(
        Request(
          model: model,
          messages: [Message(role: "system", content: system), Message(role: "user", content: user)],
          temperature: 0.1,
          responseFormat: useResponseFormat ? ["type": "json_object"] : nil
        )
      )
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { throw SummaryServiceError.invalidResponse }
      guard (200..<300).contains(http.statusCode) else {
        let body = String(data: data, encoding: .utf8) ?? ""
        if useResponseFormat && attempt == 0
          && ([400, 404, 422].contains(http.statusCode) || body.lowercased().contains("response_format"))
        {
          useResponseFormat = false
          continue
        }
        throw SummaryServiceError.server("AI 校对请求失败（\(http.statusCode)）：\(body.prefix(200))")
      }
      guard let decoded = try? JSONDecoder().decode(Response.self, from: data) else {
        throw SummaryServiceError.invalidResponse
      }
      return decoded.choices.first?.message?.content ?? ""
    }
    throw SummaryServiceError.invalidResponse
  }
}

// MARK: - 执行

@MainActor
enum TranscriptCorrectionService {
  /// 是否已配置在线模型（AI 校对入口的显示条件）。
  static func isConfigured(_ preferences: AppPreferences) -> Bool {
    preferences.summaryProvider == .openAICompatible
      && !preferences.summaryModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && TranscriptCorrectionClient.endpoint(baseURL: preferences.summaryBaseURL) != nil
  }

  /// 对整场定稿转写执行校对并合并落库；取消时抛 CancellationError 且不改动任何段落。
  static func run(
    meeting: MeetingRecord,
    preferences: AppPreferences,
    onProgress: @escaping (Int, Int) -> Void
  ) async throws -> (outcome: CorrectionOutcome, undo: TextUndoSnapshot) {
    guard preferences.summaryProvider == .openAICompatible else {
      throw SummaryServiceError.server("请先在「设置 → AI 总结」配置在线模型。")
    }
    guard let apiKey = try KeychainService().load(account: KeychainService.summaryAPIKeyAccount), !apiKey.isEmpty
    else { throw SummaryServiceError.missingAPIKey }
    guard let endpoint = TranscriptCorrectionClient.endpoint(baseURL: preferences.summaryBaseURL) else {
      throw SummaryServiceError.invalidEndpoint
    }
    let client = TranscriptCorrectionClient(endpoint: endpoint, apiKey: apiKey, model: preferences.summaryModel)

    let ordered = meeting.orderedSegments
    let inputs = ordered.map {
      CorrectionSegment(id: $0.id, speaker: $0.speaker, text: $0.text, confidence: $0.confidence, isFinal: $0.isFinal)
    }
    let before = Dictionary(inputs.map { ($0.id, $0.text) }, uniquingKeysWith: { first, _ in first })
    var labels: [UUID: String] = [:]
    for (index, segment) in inputs.enumerated() { labels[segment.id] = "\(index + 1)" }

    let hotwords = HotwordLibrary.hotwords(
      title: meeting.title,
      meta: [meeting.goal, meeting.agenda, meeting.personalNotes].joined(separator: "\n"),
      participants: meeting.participants,
      transcript: inputs.prefix(60).map(\.text).joined(separator: " "),
      preferences: preferences,
      maxTerms: 64
    )
    let limits = TranscriptCorrectionPlanner.limits(for: preferences.processingQuality)
    let windows = TranscriptCorrectionPlanner.windows(
      for: inputs, maxSegments: limits.segments, maxChars: limits.chars)
    guard !windows.isEmpty else {
      return (CorrectionOutcome(corrected: 0, rejected: 0, skippedEdited: 0, failedBatches: 0), .init(entries: [], occurrences: 0))
    }

    var edits: [UUID: String] = [:]
    var rejected = 0
    var failed = 0
    for (index, window) in windows.enumerated() {
      try Task.checkCancellation()
      onProgress(index + 1, windows.count)
      let prompt = TranscriptCorrectionPlanner.prompt(
        title: meeting.title,
        participants: meeting.participants,
        hotwords: hotwords.terms,
        aliases: hotwords.aliases,
        window: window,
        label: { labels[$0.id] ?? "" }
      )
      let content: String
      do {
        content = try await client.complete(
          system: "你是严谨的语音转写校对员，只输出可解析的 JSON。",
          user: prompt
        )
      } catch SummaryServiceError.invalidResponse {
        failed += 1
        continue
      }
      guard let parsed = TranscriptCorrectionPlanner.parseCorrections(content) else {
        failed += 1
        continue
      }
      let byLabel = Dictionary(window.target.map { (labels[$0.id] ?? "", $0) }, uniquingKeysWith: { first, _ in first })
      for (label, text) in parsed {
        guard let original = byLabel[label] else { continue }
        let candidate = TranscriptCorrectionPlanner.simplify(text.trimmingCharacters(in: .whitespacesAndNewlines))
        let verdict = TranscriptCorrectionGuard.validate(
          original: original.text,
          corrected: candidate,
          allowedHotwords: hotwords.terms,
          allowedAliases: hotwords.aliases
        )
        switch verdict {
        case .accepted: edits[original.id] = candidate
        case .rejected(.unchanged): break
        case .rejected: rejected += 1
        }
      }
    }
    try Task.checkCancellation()

    let applied = TranscriptEditing.applyCorrections(edits, before: before, to: meeting.orderedSegments)
    if !applied.snapshot.isEmpty {
      TranscriptEditing.markTranscriptEdited(meeting)
      try? meeting.modelContext?.save()
    }
    let outcome = CorrectionOutcome(
      corrected: applied.snapshot.segmentCount,
      rejected: rejected,
      skippedEdited: applied.skippedEdited,
      failedBatches: failed
    )
    return (outcome, applied.snapshot)
  }
}

// MARK: - 任务中心

/// 全局校对任务：切换「纪要 | 转录」时面板会重建，进度与取消入口仍能找回同一任务。
@MainActor
@Observable
final class TranscriptCorrectionCenter {
  static let shared = TranscriptCorrectionCenter()

  struct Progress: Equatable {
    var current: Int
    var total: Int
  }

  private(set) var jobs: [UUID: Progress] = [:]
  @ObservationIgnored private var tasks: [UUID: Task<Void, Never>] = [:]

  func progress(for meetingID: UUID) -> Progress? { jobs[meetingID] }

  func isRunning(_ meetingID: UUID) -> Bool { jobs[meetingID] != nil }

  /// 开始校对；完成、失败或取消后回调一次。
  func start(
    meeting: MeetingRecord,
    preferences: AppPreferences,
    completion: @escaping (Result<(outcome: CorrectionOutcome, undo: TextUndoSnapshot), Error>) -> Void
  ) {
    let id = meeting.id
    guard tasks[id] == nil else { return }
    jobs[id] = Progress(current: 0, total: 0)
    tasks[id] = Task { [weak self] in
      let result: Result<(outcome: CorrectionOutcome, undo: TextUndoSnapshot), Error>
      do {
        let value = try await TranscriptCorrectionService.run(meeting: meeting, preferences: preferences) {
          current, total in
          self?.jobs[id] = Progress(current: current, total: total)
        }
        result = .success(value)
      } catch {
        result = .failure(error)
      }
      self?.jobs[id] = nil
      self?.tasks[id] = nil
      completion(result)
    }
  }

  func cancel(_ meetingID: UUID) {
    tasks[meetingID]?.cancel()
  }

  /// 判断错误是否来自用户取消。
  static func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    if let urlError = error as? URLError, urlError.code == .cancelled { return true }
    return false
  }
}
