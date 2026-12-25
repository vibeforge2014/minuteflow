//
//  UITestingSupport.swift
//  MeetingAssistant
//
//  DEBUG 专用的截图/端到端驱动支持：通过 `UI_TESTING_INITIAL=<route>` 启动参数
//  直接把应用落到指定导航状态（会议库/会议详情/转写段/AI 问答/设置子页），
//  供 simctl 截图与跨端 UI 对齐检查使用——本机宿主的 XCUITest 服务栈不可用时
//  仍能稳定逐屏出图。Release 构建 initialRoute 恒为 nil，全部路由代码为空操作。
//  所属层：App 装配层。
//

import Foundation
import SwiftData

/// 解析 UI 测试启动参数并给出初始导航状态。
/// 类型常驻（消费方无需条件编译）；仅 DEBUG 下真正读取启动参数。
@MainActor
enum UITestingLauncher {
  /// 支持的初始路由（与截图脚本一一对应）。
  enum Route: String {
    case minutes
    case transcript
    case chat
    case settings
    case settingsSummary = "settings-summary"
    case settingsTranscription = "settings-transcription"
  }

  /// 首个匹配的初始路由；未传、值不认识或 Release 构建时为 nil（走正常启动路径）。
  static var initialRoute: Route? {
    #if DEBUG
    guard ProcessInfo.processInfo.arguments.contains("UI_TESTING") else { return nil }
    return launchValue(forKey: "UI_TESTING_INITIAL").flatMap(Route.init(rawValue:))
    #else
    nil
    #endif
  }

  /// 从启动参数里取值，兼容 `KEY=VALUE` 与 `KEY VALUE` 两种传参形式。
  /// 模拟麦克风：无麦克风的模拟器 / CI 上也能驱动录音舞台（UI_TESTING_SIMULATED_MIC）。
  static var simulatesMicrophone: Bool {
    #if DEBUG
    let arguments = ProcessInfo.processInfo.arguments
    return arguments.contains("UI_TESTING") && arguments.contains("UI_TESTING_SIMULATED_MIC")
    #else
    false
    #endif
  }

  /// 模拟系统语音识别一直失败（配合 UI_TESTING_SIMULATED_MIC）：录音照常，但不出字。
  static var simulatesSpeechFailure: Bool {
    #if DEBUG
    return simulatesMicrophone
      && ProcessInfo.processInfo.arguments.contains("UI_TESTING_SPEECH_FAILURE")
    #else
    return false
    #endif
  }

  #if DEBUG
  /// 用音频文件代替麦克风跑真实的系统语音识别（UI_TESTING_SPEECH_FILE=<路径>）。
  static var speechFile: URL? {
    guard ProcessInfo.processInfo.arguments.contains("UI_TESTING") else { return nil }
    return launchValue(forKey: "UI_TESTING_SPEECH_FILE").map { URL(fileURLWithPath: $0) }
  }

  /// 配合上一项：前几次识别假装失败，用来验证恢复与补转（UI_TESTING_SPEECH_FAILURES=<次数>）。
  static var speechFailures: Int {
    launchValue(forKey: "UI_TESTING_SPEECH_FAILURES").flatMap(Int.init) ?? 0
  }
  #endif

  /// 截图用主题书架：UI_TESTING_TOPICS 时为演示会议预置几个主题（演示数据本身不含主题）。
  static var seedsTopics: Bool {
    #if DEBUG
    let arguments = ProcessInfo.processInfo.arguments
    return arguments.contains("UI_TESTING") && arguments.contains("UI_TESTING_TOPICS")
    #else
    false
    #endif
  }

  /// 按标题前缀把演示会议归入主题，供官网与跨端对齐截图展示主题书架。
  /// - 副作用：插入 MeetingTopic 并改写演示会议的 topicID（仅内存库，DEBUG 截图启动时）。
  static func seedScreenshotTopics(in context: ModelContext) {
    guard seedsTopics, let meetings = try? context.fetch(FetchDescriptor<MeetingRecord>()) else { return }
    let plan: [(String, TopicColor, [String])] = [
      ("产品迭代", .coral, ["产品团队周会", "设计评审", "需求澄清会"]),
      ("项目复盘", .violet, ["项目复盘"]),
      ("对外协作", .sky, ["与市场团队", "Q3 规划"])
    ]
    for (name, color, prefixes) in plan {
      let topic = MeetingTopic(name: name, color: color)
      context.insert(topic)
      for meeting in meetings where prefixes.contains(where: { meeting.title.hasPrefix($0) }) {
        meeting.topicID = topic.id
      }
    }
    try? context.save()
  }

  private static func launchValue(forKey key: String) -> String? {
    let arguments = ProcessInfo.processInfo.arguments
    if let index = arguments.firstIndex(where: { $0 == key }), index + 1 < arguments.count {
      return arguments[index + 1]
    }
    for argument in arguments where argument.hasPrefix("\(key)=") {
      return String(argument.dropFirst(key.count + 1))
    }
    return nil
  }
}
