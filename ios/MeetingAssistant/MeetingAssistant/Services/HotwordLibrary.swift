//
//  HotwordLibrary.swift
//  MeetingAssistant
//
//  内置领域热词库与用户术语表（移植自桌面端 shared/hotword-domains.mjs 与
//  electron/services/hotwords.mjs）：
//  - 领域数据来自 Resources/hotword-domains.json（由 scripts/design/generate-ios-resources.mjs
//    从桌面端同一份源生成，勿手改）；
//  - 按会议标题/目标/笔记/转写自动挑选 1–2 个领域，叠加用户常驻领域；
//  - 产出两类用途：识别阶段的上下文热词（Apple Speech contextualStrings / Whisper prompt），
//    以及 AI 校对阶段的「误听 → 标准写法」别名提示。
//

import Foundation

/// 一条领域热词。
struct DomainHotwordEntry: Codable, Hashable {
  let term: String
  let aliases: [String]
  let weight: Double
}

/// 一个内置热词领域。
struct HotwordDomain: Codable, Identifiable, Hashable {
  let id: String
  let label: String
  let triggers: [String]
  let terms: [DomainHotwordEntry]
}

/// 用户术语条目：标准写法 + 常见误听。
struct GlossaryEntry: Hashable {
  var term: String
  var aliases: [String]

  /// 解析单条术语（与桌面端 parseGlossaryEntry 一致）：
  /// `术语`、`术语 = 误听A、误听B`、`误听 -> 术语`。
  static func parse(_ raw: String) -> GlossaryEntry? {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    let splitAliases: (String, String) -> [String] = { source, term in
      var seen = Set<String>()
      return source
        .split(whereSeparator: { "、,，;；/".contains($0) })
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && $0 != term && $0.count <= 32 && seen.insert($0).inserted }
    }
    for arrow in ["->", "=>", "→"] {
      if let range = text.range(of: arrow) {
        let term = text[range.upperBound...].trimmingCharacters(in: .whitespaces)
        let aliasText = String(text[..<range.lowerBound])
        guard !term.isEmpty, term.count <= 40 else { return nil }
        return GlossaryEntry(term: term, aliases: splitAliases(aliasText, term))
      }
    }
    if let index = text.firstIndex(where: { "=＝｜".contains($0) }) {
      let term = text[..<index].trimmingCharacters(in: .whitespaces)
      let aliasText = String(text[text.index(after: index)...])
      guard !term.isEmpty, term.count <= 40 else { return nil }
      return GlossaryEntry(term: term, aliases: splitAliases(aliasText, term))
    }
    guard text.count <= 40 else { return nil }
    return GlossaryEntry(term: text, aliases: [])
  }

  /// 序列化回偏好存储格式。
  var formatted: String {
    aliases.isEmpty ? term : "\(term) = \(aliases.joined(separator: "、"))"
  }
}

/// 一条「误听 → 标准写法」提示。
struct HotwordAlias: Hashable {
  let alias: String
  let canonical: String
  let matchedInText: Bool
}

/// 某场会议最终生效的热词集合。
struct MeetingHotwords {
  /// 按优先级排序的热词（术语表 > 参与者 > 内置领域），最多 24 条。
  var terms: [String]
  /// 误听别名提示（命中原文的排前面）。
  var aliases: [HotwordAlias]
  /// 生效的领域 id。
  var domainIDs: [String]

  static let empty = MeetingHotwords(terms: [], aliases: [], domainIDs: [])

  /// Whisper prompt：用顿号拼接，桌面端同样控制在约 220 字内。
  var whisperPrompt: String {
    var result = ""
    for term in terms {
      let next = result.isEmpty ? term : "\(result)、\(term)"
      if next.count > 220 { break }
      result = next
    }
    return result
  }

  /// 给 AI 校对用的提示段落。
  var correctionHint: String {
    var lines: [String] = []
    if !terms.isEmpty {
      lines.append("标准写法优先参考：\(terms.joined(separator: "、"))")
    }
    let hinted = aliases.prefix(40).map { "「\($0.alias)」→「\($0.canonical)」" }
    if !hinted.isEmpty {
      lines.append("常见误听：\(hinted.joined(separator: "，"))")
    }
    return lines.joined(separator: "\n")
  }
}

/// 热词库入口。
enum HotwordLibrary {
  /// 内置领域（启动后首次访问时从资源加载）。
  static let domains: [HotwordDomain] = {
    guard
      let url = Bundle.main.url(forResource: "hotword-domains", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let decoded = try? JSONDecoder().decode([HotwordDomain].self, from: data)
    else { return [] }
    return decoded
  }()

  static func domain(id: String) -> HotwordDomain? {
    domains.first { $0.id == id }
  }

  /// 确定应激活的领域：显式常驻领域 + 自动检测的至多 2 个（评分规则与桌面端一致）。
  static func detectDomains(
    title: String,
    meta: String,
    transcript: String,
    selected: [String],
    autoDetect: Bool = true
  ) -> [String] {
    var explicit: [String] = []
    for id in selected where domain(id: id) != nil && !explicit.contains(id) {
      explicit.append(id)
    }
    guard autoDetect else { return explicit }
    let titleText = title.lowercased()
    let metaText = String(meta.prefix(1500)).lowercased()
    let transcriptText = String(transcript.prefix(3000)).lowercased()

    var scored: [(id: String, score: Double)] = []
    for domain in domains where !explicit.contains(domain.id) {
      var score = 0.0
      for raw in domain.triggers {
        let trigger = raw.lowercased()
        if titleText.contains(trigger) { score += 4 }
        if metaText.contains(trigger) { score += 2 }
        if transcriptText.contains(trigger) { score += 1.2 }
      }
      for entry in domain.terms {
        for alias in entry.aliases where alias.count >= 2 {
          let lower = alias.lowercased()
          if titleText.contains(lower) || transcriptText.contains(lower) { score += 3.5 }
        }
      }
      if score >= 3 { scored.append((domain.id, score)) }
    }
    scored.sort { $0.score > $1.score }
    return explicit + scored.prefix(2).map(\.id)
  }

  /// 汇总一场会议的热词：术语表 > 参与者姓名 > 内置领域（按上下文命中加权）。
  @MainActor
  static func hotwords(
    title: String,
    meta: String,
    participants: [String],
    transcript: String,
    preferences: AppPreferences,
    maxTerms: Int = 24
  ) -> MeetingHotwords {
    let domainIDs = detectDomains(
      title: title,
      meta: meta,
      transcript: transcript,
      selected: preferences.hotwordDomains
    )
    let context = (title + "\n" + meta + "\n" + transcript).lowercased()

    var terms: [String] = []
    var seen = Set<String>()
    func add(_ term: String) {
      let key = term.lowercased()
      guard !term.isEmpty, seen.insert(key).inserted else { return }
      terms.append(term)
    }
    var aliases: [HotwordAlias] = []

    for raw in preferences.glossary {
      guard let entry = GlossaryEntry.parse(raw) else { continue }
      add(entry.term)
      for alias in entry.aliases {
        aliases.append(
          HotwordAlias(alias: alias, canonical: entry.term, matchedInText: context.contains(alias.lowercased()))
        )
      }
    }
    for name in participants where name != "我" { add(name) }

    var weighted: [(term: String, weight: Double)] = []
    for id in domainIDs {
      guard let domain = domain(id: id) else { continue }
      for entry in domain.terms {
        var weight = entry.weight
        if context.contains(entry.term.lowercased()) { weight += 16 }
        for alias in entry.aliases {
          let matched = alias.count >= 2 && context.contains(alias.lowercased())
          if matched { weight += 24 }
          aliases.append(HotwordAlias(alias: alias, canonical: entry.term, matchedInText: matched))
        }
        weighted.append((entry.term, weight))
      }
    }
    for item in weighted.sorted(by: { $0.weight > $1.weight }) { add(item.term) }

    aliases.sort { $0.matchedInText && !$1.matchedInText }
    var aliasSeen = Set<String>()
    aliases = aliases.filter { aliasSeen.insert("\($0.alias)=>\($0.canonical)").inserted }
    return MeetingHotwords(terms: Array(terms.prefix(maxTerms)), aliases: aliases, domainIDs: domainIDs)
  }

  /// 便捷入口：直接从会议模型汇总热词。
  @MainActor
  static func hotwords(for meeting: MeetingRecord, preferences: AppPreferences) -> MeetingHotwords {
    hotwords(
      title: meeting.title,
      meta: [meeting.goal, meeting.agenda, meeting.personalNotes].joined(separator: "\n"),
      participants: meeting.participants,
      transcript: meeting.orderedSegments.prefix(60).map(\.text).joined(separator: " "),
      preferences: preferences
    )
  }
}
