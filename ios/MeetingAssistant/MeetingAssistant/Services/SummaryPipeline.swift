//
//  SummaryPipeline.swift
//  MeetingAssistant
//
//  多阶段纪要流水线（移植自桌面端 electron/services/summary-pipeline.mjs）：
//  - type_detect：规则识别 8 类会议（或使用非通用纪要模板），给出聚焦指导；
//  - fast：单次归纳；
//  - standard：转写 ≥ 4500 字时按停顿/话题转折分章（目标 4200、上限 6000 字），
//    各章并行提取（并发 3）后全局综合；
//  - high：在 standard 基础上做事实核验与定点修订，核验失败保留草稿并注明。
//  另提供「AI 深度提炼关键结论」：只重写关键结论，其余纪要不动。
//

import Foundation

// MARK: - 输入与输出

/// 一条带时间戳的转录证据行。
struct SummaryEvidenceLine: Equatable {
  let time: TimeInterval
  let speaker: String
  let text: String

  var formatted: String {
    "[\(SummaryPipeline.clock(time))] \(speaker)：\(text)"
  }
}

struct SummaryRequest {
  var title: String
  var goal: String
  var agenda: String
  var participants: [String]
  var notes: String
  var lines: [SummaryEvidenceLine]
  /// 录音中尚未固化为片段的实时文本。
  var liveTail: String = ""
  var template: SummaryTemplate
  var quality: ProcessingQuality
  /// 术语/热词提示（标准写法），让纪要里的专有名词写对。
  var hotwordHint: String = ""
  /// 会后终稿为 true；录音中的滚动纪要为 false（不发送思考档位）。
  var isFinal = true

  var transcriptText: String {
    (lines.map(\.formatted) + (liveTail.isEmpty ? [] : [liveTail])).joined(separator: "\n")
  }

  @MainActor
  static func from(
    meeting: MeetingRecord,
    liveTail: String,
    template: SummaryTemplate,
    quality: ProcessingQuality,
    preferences: AppPreferences
  ) -> SummaryRequest {
    SummaryRequest(
      title: meeting.title,
      goal: meeting.goal,
      agenda: meeting.agenda,
      participants: meeting.participants,
      notes: meeting.personalNotes,
      lines: meeting.orderedSegments.map {
        SummaryEvidenceLine(time: $0.startTime, speaker: $0.speaker, text: $0.text)
      },
      liveTail: liveTail,
      template: template,
      quality: quality,
      hotwordHint: HotwordLibrary.hotwords(for: meeting, preferences: preferences).terms.joined(separator: "、"),
      isFinal: meeting.status != .recording
    )
  }
}

struct SummaryOutcome {
  var draft: SummaryDraft
  var meetingType: String
  var verificationNote: String
  var stages: [String]
}

/// 识别出的会议类型。
struct MeetingTypeGuess: Equatable {
  let label: String
  let focus: String
}

// MARK: - 流水线

enum SummaryPipeline {
  static let longMeetingThreshold = 4_500
  static let chapterTarget = 4_200
  static let chapterMax = 6_000
  static let chapterConcurrency = 3
  static let verifyExcerptLimit = 14_000
  static let refineExcerptLimit = 24_000

  /// 阶段进度文案回调（主线程）。
  typealias Progress = @MainActor (String) -> Void

  @MainActor
  static func run(
    _ request: SummaryRequest,
    preferences: AppPreferences,
    service: SummaryService? = nil,
    progress: Progress = { _ in }
  ) async throws -> SummaryOutcome {
    let service = service ?? SummaryService()
    let type = detectMeetingType(request)
    var stages = ["type_detect"]
    var draft: SummaryDraft

    let transcript = request.transcriptText
    if request.quality == .fast || transcript.count < longMeetingThreshold {
      progress("正在归纳纪要…")
      draft = try await singleStage(request, type: type, preferences: preferences, service: service)
      stages.append("single_stage_summary")
    } else {
      let chapters = splitChapters(request.lines, liveTail: request.liveTail)
      stages.append("semantic_segment")
      var extracted = [SummaryDraft?](repeating: nil, count: chapters.count)
      var finished = 0
      progress("正在分章提取 0/\(chapters.count)…")
      try await withThrowingTaskGroup(of: (Int, SummaryDraft).self) { group in
        var next = 0
        func enqueue() {
          guard next < chapters.count else { return }
          let index = next
          next += 1
          group.addTask {
            let result = try await extractChapter(
              chapters[index], index: index, total: chapters.count,
              request: request, type: type, preferences: preferences, service: service
            )
            return (index, result)
          }
        }
        for _ in 0..<min(chapterConcurrency, chapters.count) { enqueue() }
        while let (index, result) = try await group.next() {
          extracted[index] = result
          finished += 1
          progress("正在分章提取 \(finished)/\(chapters.count)…")
          enqueue()
        }
      }
      stages.append("chapter_extract")
      progress("正在综合全局纪要…")
      draft = try await synthesize(extracted.compactMap { $0 }, request: request, type: type, preferences: preferences, service: service)
      stages.append("global_synthesis")
    }

    var note = ""
    if request.quality == .high {
      progress("正在核验事实…")
      do {
        let verified = try await verify(draft, request: request, preferences: preferences, service: service)
        draft = verified.draft
        note = verified.note
        stages.append("fact_verify")
      } catch {
        note = "事实核验未完成，当前为未核验草稿"
      }
    }
    return SummaryOutcome(draft: draft, meetingType: type.label, verificationNote: note, stages: stages)
  }

  // MARK: 会议类型

  private static let typeRules: [(label: String, keywords: [String], focus: String)] = [
    ("经营分析会", ["营收", "毛利", "完成率", "缺口", "预算", "KPI", "GMV", "转化率", "客单价", "利润", "业绩", "回款", "达成率", "环比", "同比", "各单位", "经营"],
     "逐单位或逐业务线保留已完成值、目标值、预计值、缺口与统计口径；区分实际达成与预测预估。"),
    ("技术研讨会", ["架构", "接口", "API", "延迟", "QPS", "TPS", "部署", "数据库", "迁移", "重构", "性能", "并发", "缓存", "模型", "微服务", "算法", "压测", "方案评审", "SDK"],
     "明确技术方案对比、选型理由、性能指标/约束边界、依赖接口与上线风险，区分已拍板架构和待验证方案。"),
    ("产品需求会", ["需求", "PRD", "交互", "原型", "埋点", "用户体验", "功能", "版本", "改版", "弹窗", "流程", "验收标准", "MVP", "排期"],
     "突出需求范围、核心用户场景、不做的边界、交互/文案争议点及研发排期依赖。"),
    ("项目进度会", ["进度", "里程碑", "联调", "提测", "发布", "阻塞", "卡点", "上线", "周会", "站会", "同步", "延期", "排期", "交付"],
     "按工作项清晰区分已完成、进行中、延期风险与阻塞卡点，行动项明确交付物、负责人与时间节点。"),
    ("项目复盘会", ["复盘", "事故", "根因", "故障", "教训", "改进措施", "反思", "回顾", "止损", "排查", "复现", "责任"],
     "按时间线或维度区分直接现象、根本原因、已有止损措施与可落地的长期预防机制。"),
    ("访谈调研", ["访谈", "调研", "候选人", "面试", "受访者", "痛点", "使用习惯", "反馈", "用户说", "问卷", "体验"],
     "保留核心观察、受访者原话支撑的痛点/诉求及待验证假设，不把个人观点包装成团队决策。"),
    ("客户交流会", ["客户", "报价", "合同", "POC", "签约", "商务", "交付", "售后", "试用", "采购", "招投标", "甲方"],
     "梳理客户核心诉求、明确承诺边界、待内部评估的定制项、商务/交付节点与跟进责任人。"),
    ("工作部署会", ["部署", "分工", "考核", "专项", "督办", "合规", "红线", "要求", "通报", "落实", "整改", "责任单位"],
     "明确区分硬性合规要求、适用条件/例外与讨论建议，逐项列出牵头方、配合方与时间红线。"),
  ]

  /// 识别会议类型：非通用模板直接采用模板视角；否则按关键词加权（标题 ×6、目标/笔记 ×3、转写 ×1.5，阈值 4.5）。
  static func detectMeetingType(_ request: SummaryRequest) -> MeetingTypeGuess {
    if request.template != .general {
      return MeetingTypeGuess(label: request.template.label, focus: request.template.guidance)
    }
    let title = request.title.lowercased()
    let meta = [request.goal, request.agenda, request.notes].joined(separator: " ").lowercased()
    let sample = String(request.lines.prefix(80).map(\.text).joined(separator: " ").prefix(4_000)).lowercased()
    var best: (label: String, focus: String, score: Double)?
    for rule in typeRules {
      var score = 0.0
      for raw in rule.keywords {
        let keyword = raw.lowercased()
        if title.contains(keyword) { score += 6 }
        if meta.contains(keyword) { score += 3 }
        if sample.contains(keyword) { score += 1.5 }
      }
      if score >= 4.5, score > (best?.score ?? 0) { best = (rule.label, rule.focus, score) }
    }
    guard let best else {
      return MeetingTypeGuess(label: "通用会议", focus: "突出核心结论、已确认决定、待澄清问题与明确行动项，避免复述过程性寒暄。")
    }
    return MeetingTypeGuess(label: best.label, focus: best.focus)
  }

  // MARK: 分章

  private static let topicShift = try! NSRegularExpression(
    pattern: "(?:接下来|下一个议题|下个议题|换个话题|下面讲|下面看|下面说|第二点|第三点|第四点|另外一个|还有一件事|进入下一|最后总结|总结一下|回到刚才)"
  )

  /// 按字数切章：超过目标长度后在停顿 ≥ 6 秒或话题转折处断开，硬上限 6000 字；相邻章重叠 2 行保上下文。
  static func splitChapters(_ lines: [SummaryEvidenceLine], liveTail: String = "") -> [[String]] {
    var chapters: [[String]] = []
    var current: [String] = []
    var length = 0
    for (index, line) in lines.enumerated() {
      let text = line.formatted
      let gap = index > 0 ? line.time - lines[index - 1].time : 0
      let range = NSRange(line.text.startIndex..., in: line.text)
      let shift = topicShift.firstMatch(in: line.text, range: range) != nil
      let softBreak = length >= chapterTarget && (gap >= 6 || shift)
      if !current.isEmpty && (softBreak || length + text.count > chapterMax) {
        chapters.append(current)
        current = Array(current.suffix(2))
        length = current.reduce(0) { $0 + $1.count }
      }
      current.append(text)
      length += text.count
    }
    if !liveTail.isEmpty { current.append(liveTail) }
    if !current.isEmpty { chapters.append(current) }
    return chapters
  }

  // MARK: 提示词

  /// 会上改过口的事项只写最终结果，所有生成与核验提示词共用。
  static let latestWinsRule = """
    同一事项以会上最后一次确认的为准：被推翻的方案、收回的任务、更正前的数字、已当场回答的问题都不保留。
    """

  private static let schemaInstruction = """
    只输出严格 JSON，不要 Markdown 围栏。字段：overview（字符串，一句话概括会议）、topics、keyPoints、decisions、\
    actionItems、openQuestions、risks、nextSteps（均为字符串数组）。不要编造负责人或截止日期，会上没说就写「待确认」；\
    无法确认的内容放入 openQuestions。关键结论可在句末用 [mm:ss] 标注依据的转录时间。
    \(latestWinsRule)
    """

  private static func context(_ request: SummaryRequest, type: MeetingTypeGuess) -> String {
    var parts = ["会议标题：\(request.title)", "会议类型：\(type.label)", "归纳重点：\(type.focus)"]
    if request.template == .general { parts.append("写法要求：\(request.template.guidance)") }
    if !request.participants.isEmpty { parts.append("参与者：\(request.participants.joined(separator: "、"))") }
    if !request.goal.isEmpty { parts.append("会议目标：\(request.goal)") }
    if !request.agenda.isEmpty { parts.append("议程：\(request.agenda)") }
    if !request.hotwordHint.isEmpty { parts.append("专有名词标准写法：\(request.hotwordHint)") }
    return parts.joined(separator: "\n")
  }

  /// 转录被截断时提醒模型：纪要里的最终结果可能来自未附上的后半场，不能按前半场改回去。
  private static func excerptNote(_ request: SummaryRequest, limit: Int) -> String {
    request.transcriptText.count > limit
      ? "下面的转录只有会议前半部分，纪要与它不一致时可能是后来改了口，这种情况保留纪要的说法。" : ""
  }

  private static let systemPrompt = "你是严谨的中文会议纪要助手，输出结构化、可追溯且不夸大的会议纪要。"

  @MainActor
  private static func decode(_ json: String) throws -> SummaryDraft {
    guard let data = json.data(using: .utf8), let draft = try? JSONDecoder().decode(SummaryDraft.self, from: data) else {
      throw SummaryServiceError.invalidResponse
    }
    return draft
  }

  @MainActor
  private static func singleStage(
    _ request: SummaryRequest, type: MeetingTypeGuess, preferences: AppPreferences, service: SummaryService
  ) async throws -> SummaryDraft {
    let prompt = """
      \(context(request, type: type))
      \(schemaInstruction)

      转录：
      \(request.transcriptText)

      我的记录：
      \(request.notes)
      """
    return try decode(try await service.completeJSON(system: systemPrompt, user: prompt, preferences: preferences, isFinal: request.isFinal))
  }

  @MainActor
  private static func extractChapter(
    _ chapter: [String], index: Int, total: Int, request: SummaryRequest,
    type: MeetingTypeGuess, preferences: AppPreferences, service: SummaryService
  ) async throws -> SummaryDraft {
    let prompt = """
      \(context(request, type: type))
      这是长会议的第 \(index + 1)/\(total) 章，只提取本章内容，不要推测其他章节。
      本章若推翻、收回、更正或回答了更早的内容，要写明，供合并时更新前面章节。
      \(schemaInstruction)

      本章转录：
      \(chapter.joined(separator: "\n"))
      """
    return try decode(try await service.completeJSON(system: systemPrompt, user: prompt, preferences: preferences, isFinal: request.isFinal))
  }

  @MainActor
  private static func synthesize(
    _ chapters: [SummaryDraft], request: SummaryRequest, type: MeetingTypeGuess,
    preferences: AppPreferences, service: SummaryService
  ) async throws -> SummaryDraft {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let chapterJSON = chapters.enumerated().map { index, draft in
      "第 \(index + 1) 章：\(String(data: (try? encoder.encode(draft)) ?? Data(), encoding: .utf8) ?? "{}")"
    }.joined(separator: "\n")
    let prompt = """
      \(context(request, type: type))
      下面是按章节提取的纪要片段。请合并为一份全局纪要：去重、合并同一事项、保留数字与时间依据，\
      后面章节推翻、收回、更正或回答了前面的内容时以后者为准，只写最终结果。
      \(schemaInstruction)

      \(chapterJSON)

      我的记录：
      \(request.notes)
      """
    return try decode(try await service.completeJSON(system: systemPrompt, user: prompt, preferences: preferences, isFinal: request.isFinal))
  }

  // MARK: 事实核验

  private struct VerificationPayload: Decodable {
    var issuesFound: Int?
    var issuesFixed: Int?
    var notes: [String]?
    var summary: SummaryDraft?
  }

  @MainActor
  private static func verify(
    _ draft: SummaryDraft, request: SummaryRequest, preferences: AppPreferences, service: SummaryService
  ) async throws -> (draft: SummaryDraft, note: String) {
    let encoder = JSONEncoder()
    let draftJSON = String(data: try encoder.encode(draft), encoding: .utf8) ?? "{}"
    let excerpt = String(request.transcriptText.prefix(verifyExcerptLimit))
    let prompt = """
      请逐条核对纪要与转录是否一致：数字、负责人、时间、决定是否被夸大或写错，是否遗漏明确的决定或待办。
      只做必要的定点修订，不要改写措辞。\(latestWinsRule)\(excerptNote(request, limit: verifyExcerptLimit))
      输出严格 JSON：
      {"issuesFound": 整数, "issuesFixed": 整数, "notes": [无法核实的说明], "summary": 修订后的完整纪要（字段同输入）}

      纪要：
      \(draftJSON)

      转录：
      \(excerpt)
      """
    let json = try await service.completeJSON(system: systemPrompt, user: prompt, preferences: preferences, isFinal: request.isFinal, temperature: 0)
    guard
      let data = json.data(using: .utf8),
      let payload = try? JSONDecoder().decode(VerificationPayload.self, from: data)
    else {
      throw SummaryServiceError.invalidResponse
    }
    let found = payload.issuesFound ?? 0
    let fixed = payload.issuesFixed ?? 0
    var verified = payload.summary ?? draft
    if verified.overview == nil { verified.overview = draft.overview }
    var note = found == 0 ? "已核验，未发现与转录不符之处" : "已核验：发现 \(found) 处，修订 \(fixed) 处"
    if let extra = payload.notes?.filter({ !$0.isEmpty }), !extra.isEmpty {
      note += "；待人工确认：\(extra.prefix(3).joined(separator: "；"))"
    }
    return (verified, note)
  }

  // MARK: 深度提炼关键结论

  private struct KeyPointsPayload: Decodable { var keyPoints: [String] }

  /// 基于完整转写与现有纪要重新凝练关键结论（3–8 条），只返回关键结论。
  @MainActor
  static func refineKeyPoints(
    _ request: SummaryRequest,
    currentSummary: String,
    preferences: AppPreferences,
    service: SummaryService? = nil
  ) async throws -> [String] {
    let service = service ?? SummaryService()
    let type = detectMeetingType(request)
    let prompt = """
      \(context(request, type: type))
      请基于完整转录与现有纪要，重新凝练 3–8 条真正重要的关键结论：每条一句话、先结论后依据，\
      保留关键数字，句末用 [mm:ss] 标注依据时间。不要复述过程。
      \(latestWinsRule)\(excerptNote(request, limit: refineExcerptLimit))
      只输出严格 JSON：{"keyPoints": [字符串]}

      现有纪要：
      \(currentSummary)

      转录：
      \(String(request.transcriptText.prefix(refineExcerptLimit)))
      """
    let json = try await service.completeJSON(system: systemPrompt, user: prompt, preferences: preferences, isFinal: request.isFinal)
    guard
      let data = json.data(using: .utf8),
      let payload = try? JSONDecoder().decode(KeyPointsPayload.self, from: data)
    else {
      throw SummaryServiceError.invalidResponse
    }
    let points = payload.keyPoints.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard !points.isEmpty else { throw SummaryServiceError.invalidResponse }
    return points
  }

  // MARK: 工具

  static func clock(_ time: TimeInterval) -> String {
    let total = max(0, Int(time))
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let seconds = total % 60
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, seconds)
      : String(format: "%02d:%02d", minutes, seconds)
  }
}
