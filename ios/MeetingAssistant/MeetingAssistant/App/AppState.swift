//
//  AppState.swift
//  MeetingAssistant
//
//  应用全局 UI 状态容器：集中管理当前选中会议、iPhone 底部标签、
//  全局弹层（sheet）、搜索关键字与 Toast 提示等跨视图共享的导航/交互状态。
//  所属层：App 装配层（@Observable 对象，经 environment 注入整个视图树）。
//

import CoreGraphics
import Foundation
import Observation

/// 全局应用状态：以 @MainActor + @Observable 驱动，供 iPhone TabView/NavigationStack
/// 与 iPad 三栏工作区共享同一份选中与导航状态。
@MainActor
@Observable
final class AppState {
  // MARK: - 全局弹层

  /// 全局 sheet 种类；实现 Identifiable 以配合 SwiftUI 的 sheet(item:)。
  enum AppSheet: Identifiable {
    case newMeeting
    case settings
    case importAudio
    case releaseNotes

    var id: String {
      switch self {
      case .newMeeting: "newMeeting"
      case .settings: "settings"
      case .importAudio: "importAudio"
      case .releaseNotes: "releaseNotes"
      }
    }
  }

  // MARK: - 状态属性

  /// 当前选中的会议 ID；iPad 三栏据此决定中栏/右栏内容。
  var selectedMeetingID: UUID?
  /// iPhone 底部 TabView 当前选中的标签。
  /// iPhone 导航栈（会议 id）：快速开会、点按录音胶囊等都通过它推入会议空间。
  var phonePath: [UUID] = []
  /// 录音舞台是否全屏展开；收起时录音以顶部胶囊继续。
  var stageExpanded = false
  /// 录音请求：录音球把自己的位置交给舞台，舞台从这里展开、失败时缩回这里。
  var recordingRequest: RecordingRequest?
  /// 会议空间正文区（页眉以下）在窗口中的位置：结束录音时舞台收进这里，
  /// 读作「刚才的录音变成了这份纪要」。
  var stageHandoff: StageHandoff?
  /// 当前展示的全局 sheet；为 nil 时无弹层。
  var presentedSheet: AppSheet?
  /// 会议库搜索关键字（iPad 侧栏使用）。
  var searchText = ""
  /// 当前 Toast；非 nil 时由根视图底部浮出。
  var toast: AppToast?
  /// 会议库当前筛选的主题；nil 表示「全部会议」。新建会议自动归入该主题。
  var selectedTopicID: UUID?

  /// 兼容旧调用：只带文案的提示。
  var toastMessage: String? {
    get { toast?.message }
    set { toast = newValue.map { AppToast(message: $0) } }
  }

  /// 弹出 Toast；可带一个操作按钮（如「继续录音」「撤销」「打开」）。
  func showToast(
    _ message: String,
    tone: AppToast.Tone = .info,
    actionTitle: String? = nil,
    action: (() -> Void)? = nil
  ) {
    toast = AppToast(message: message, tone: tone, actionTitle: actionTitle, action: action)
  }
}

/// 一条 Toast：信息 5 秒、警告 8 秒、带操作 15 秒后自动收起（与桌面端一致）。
struct AppToast: Identifiable, Equatable {
  enum Tone { case info, warning }

  let id = UUID()
  let message: String
  var tone: Tone = .info
  var actionTitle: String?
  var action: (() -> Void)?

  var lifetime: Duration {
    if actionTitle != nil { return .seconds(15) }
    return tone == .warning ? .seconds(8) : .seconds(5)
  }

  static func == (lhs: AppToast, rhs: AppToast) -> Bool { lhs.id == rhs.id }
}

extension AppState {
  /// 打开某场会议：iPhone 推入会议空间（已在栈顶时不重复推入），iPad 切换选中。
  func open(meetingID: UUID) {
    selectedMeetingID = meetingID
    if phonePath.last != meetingID {
      phonePath = [meetingID]
    }
  }
}

/// 舞台结束录音时的落点：哪场会议的正文区，在窗口中的哪里。
struct StageHandoff: Equatable {
  let meetingID: UUID
  let rect: CGRect
}

/// 一次「开始 / 回到录音」请求。meeting 为 nil 表示快速开会（新建一场零填写会议）。
struct RecordingRequest: Identifiable {
  let id = UUID()
  let meeting: MeetingRecord?
  /// 发起者（录音球）在窗口坐标中的位置。
  let origin: CGRect
}
