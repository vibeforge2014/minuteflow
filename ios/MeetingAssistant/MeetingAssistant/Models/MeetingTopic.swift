//
//  MeetingTopic.swift
//  MeetingAssistant
//
//  会议主题 SwiftData 模型（与桌面端 MeetingTopic 对齐）：扁平一层，用于按专项、
//  客户或系列组织会议。会议经 MeetingRecord.topicID 弱关联主题——删除主题只解除归属，
//  绝不删除会议。
//  所属层：模型层（SwiftData @Model）。
//

import Foundation
import SwiftData
import SwiftUI

/// 主题色标：与桌面端 TopicColor 六色一一对应。
enum TopicColor: String, CaseIterable, Identifiable, Codable {
  case coral, amber, sage, sky, violet, slate

  var id: String { rawValue }

  /// 色标中文名（读屏与选择器使用）。
  var title: String {
    switch self {
    case .coral: "珊瑚橙"
    case .amber: "琥珀黄"
    case .sage: "青苔绿"
    case .sky: "晴空蓝"
    case .violet: "丁香紫"
    case .slate: "岩灰"
    }
  }

  /// 色标颜色（与桌面端 library-topic-shelf.css 同色相）。
  var color: Color {
    switch self {
    case .coral: Color(red: 0.89, green: 0.42, blue: 0.32)
    case .amber: Color(red: 0.86, green: 0.62, blue: 0.20)
    case .sage: Color(red: 0.42, green: 0.60, blue: 0.45)
    case .sky: Color(red: 0.30, green: 0.55, blue: 0.82)
    case .violet: Color(red: 0.56, green: 0.44, blue: 0.80)
    case .slate: Color(red: 0.45, green: 0.49, blue: 0.55)
    }
  }

  /// 新建主题时按已有数量轮换默认色，与桌面端一致。
  static func rotating(after count: Int) -> TopicColor {
    allCases[count % allCases.count]
  }
}

/// 会议主题。
@Model
final class MeetingTopic {
  @Attribute(.unique) var id: UUID
  /// 主题名称（≤32 字，大小写不敏感去重由界面层校验）。
  var name: String
  /// TopicColor.rawValue。
  var colorRaw: String
  var createdAt: Date
  var updatedAt: Date

  init(id: UUID = UUID(), name: String, color: TopicColor, createdAt: Date = .now) {
    self.id = id
    self.name = name
    colorRaw = color.rawValue
    self.createdAt = createdAt
    updatedAt = createdAt
  }

  var color: TopicColor {
    get { TopicColor(rawValue: colorRaw) ?? .coral }
    set { colorRaw = newValue.rawValue }
  }

  /// 主题名最大长度（与桌面端一致）。
  static let maxNameLength = 32
}
