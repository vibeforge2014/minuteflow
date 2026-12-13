//
//  MeetingTemplates.swift
//  MeetingAssistant
//
//  与桌面端共用语义的模板与档位枚举：
//  - MeetingTemplate：新建会议模板（预填标题与目标，NewMeetingDialog.tsx）
//  - SummaryTemplate：纪要模板，只改归纳视角不改结构（shared/summary-templates.mjs）
//  - ProcessingQuality：纪要与纠错质量档位（summary-pipeline.mjs）
//  - AppearanceMode：外观模式
//

import SwiftUI

/// 新建会议模板。
enum MeetingTemplate: String, CaseIterable, Identifiable {
  case blank, weekly, retro, interview, oneOnOne

  var id: String { rawValue }

  var title: String {
    switch self {
    case .blank: "空白会议"
    case .weekly: "团队周会"
    case .retro: "项目复盘"
    case .interview: "用户访谈"
    case .oneOnOne: "一对一沟通"
    }
  }

  var goal: String {
    switch self {
    case .blank: ""
    case .weekly: "对齐本周进展、风险、决策和行动项"
    case .retro: "总结做得好的、需要改进的和下一步行动"
    case .interview: "理解用户场景、痛点和真实需求"
    case .oneOnOne: "同步近况、反馈、成长目标和需要的支持"
    }
  }

  var systemImage: String {
    switch self {
    case .blank: "doc"
    case .weekly: "calendar"
    case .retro: "arrow.triangle.2.circlepath"
    case .interview: "person.wave.2"
    case .oneOnOne: "person.2"
    }
  }

  /// 模板对应的推荐纪要视角（一对一沿用通用）。
  var summaryTemplate: SummaryTemplate {
    switch self {
    case .weekly: .weekly
    case .retro: .retro
    case .interview: .interview
    case .blank, .oneOnOne: .general
    }
  }
}

/// 纪要模板：与 shared/summary-templates.mjs 文案保持一致。
enum SummaryTemplate: String, CaseIterable, Identifiable {
  case general, weekly, interview, retro

  var id: String { rawValue }

  var label: String {
    switch self {
    case .general: "通用会议"
    case .weekly: "周会同步"
    case .interview: "访谈调研"
    case .retro: "项目复盘"
    }
  }

  var detail: String {
    switch self {
    case .general: "决策、行动项与风险均衡呈现"
    case .weekly: "按进展、阻塞与下周安排组织"
    case .interview: "保留受访者原话观点与待跟进问题"
    case .retro: "做得好、待改进与根因、改进项"
    }
  }

  /// 写入提示词的归纳视角。
  var guidance: String {
    switch self {
    case .general:
      "按常规会议归纳：先结论后细节，行动项说清谁做什么，风险与未决问题单独列出。"
    case .weekly:
      "这是周期性同步会：topics 里优先区分「本期进展」「阻塞与依赖」两类。keyPoints 只保留本期实际发生的变化与结论，不复述例行汇报。actionItems 必须写明负责人与时间（会上没提到就写「待确认」，不要推测）。nextSteps 聚焦下一周期要推进的事项；risks 记录会阻塞交付的依赖。"
    case .interview:
      "这是访谈/调研场景：keyPoints 优先保留受访者的观点与原话（可轻度整理，但不改变意思，标注说话人）。decisions 记录已确认的事实与结论，不要把受访者的假设写成结论。openQuestions 记录还没问清、需要回访确认的点；actionItems 只收调研方明确承诺的跟进动作。"
    case .retro:
      "这是项目复盘：keyPoints 按「做得好」「待改进」「根因」三类归纳。risks 写清可能复发的隐患与触发条件；nextSteps 写成可执行的改进项并尽量指明负责人。decisions 记录复盘达成的共识，actionItems 只保留会上确认要做的改进动作。"
    }
  }

  /// 未知 id 回落通用会议。
  static func byID(_ id: String?) -> SummaryTemplate {
    SummaryTemplate(rawValue: id ?? "") ?? .general
  }
}

/// 纪要与纠错质量档位。
enum ProcessingQuality: String, CaseIterable, Identifiable {
  case fast, standard, high

  var id: String { rawValue }

  var label: String {
    switch self {
    case .fast: "快速"
    case .standard: "标准"
    case .high: "高精度"
    }
  }

  var detail: String {
    switch self {
    case .fast: "单次归纳，最快出结果"
    case .standard: "先校对转写，长会议分章提取再综合"
    case .high: "在标准基础上增加事实核验与定点修订"
    }
  }
}

/// 外观模式。
enum AppearanceMode: String, CaseIterable, Identifiable {
  case system, light, dark

  var id: String { rawValue }

  var label: String {
    switch self {
    case .system: "跟随系统"
    case .light: "浅色"
    case .dark: "深色"
    }
  }

  var colorScheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }
}

/// 原始录音保留期限（天）；与桌面端 retentionDays 语义一致：nil 永久、0 转录完成后删除。
enum RecordingRetention: Int, CaseIterable, Identifiable {
  case forever = -1
  case days30 = 30
  case days7 = 7
  case afterTranscription = 0

  var id: Int { rawValue }

  var label: String {
    switch self {
    case .forever: "永久保留"
    case .days30: "30 天"
    case .days7: "7 天"
    case .afterTranscription: "转录完成后删除"
    }
  }
}
