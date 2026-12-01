//
//  SettingsView.swift
//  MeetingAssistant
//
//  设置首页：AI 总结 / 语音转录两个任务入口、外观与数据管理；含服务预设目录。
//

import SwiftData
import SwiftUI
import UIKit

/// 常用 OpenAI 兼容供应商预设：一键预填官方端点与推荐模型。
struct ModelServicePreset: Identifiable {
  /// 展示名。
  let name: String
  /// 官方 Base URL（New API 网关留空，由用户填自己的地址）。
  let baseURL: String
  /// 推荐模型名。
  let model: String

  var id: String { name }

  /// AI 总结常用预设（国内服务直连官方端点）。
  static let summaryPresets: [ModelServicePreset] = [
    .init(name: "DeepSeek", baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat"),
    .init(name: "Kimi（月之暗面）", baseURL: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k"),
    .init(name: "通义千问", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus"),
    .init(name: "智谱 GLM", baseURL: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash"),
    .init(name: "OpenAI", baseURL: "https://api.openai.com/v1", model: "gpt-4.1-mini"),
    .init(name: "New API 网关", baseURL: "", model: "gpt-4.1-mini"),
  ]

  /// 转写常用预设。
  static let transcriptionPresets: [ModelServicePreset] = [
    .init(name: "OpenAI Whisper", baseURL: "https://api.openai.com/v1", model: "whisper-1"),
    .init(name: "New API 网关", baseURL: "", model: "whisper-1"),
  ]
}

/// 厂商预设选择行：一键预填官方端点与推荐模型，设置子页与首次引导共用。
struct ModelPresetMenu: View {
  /// 该任务可选的预设列表。
  let presets: [ModelServicePreset]
  /// 预填目标：Base URL。
  @Binding var baseURL: String
  /// 预填目标：模型名。
  @Binding var model: String

  /// 与当前端点匹配的预设名（无匹配为空；New API 等空端点预设不参与匹配）。
  private var matchedName: String {
    presets.first {
      !$0.baseURL.isEmpty
        && $0.baseURL == baseURL.trimmingCharacters(in: .whitespaces)
    }?.name ?? ""
  }

  var body: some View {
    Menu {
      ForEach(presets) { preset in
        Button(preset.name) {
          if !preset.baseURL.isEmpty {
            baseURL = preset.baseURL
          }
          model = preset.model
        }
      }
    } label: {
      Label(
        matchedName.isEmpty ? "选择常用服务预设" : "预设：\(matchedName)",
        systemImage: "wand.and.stars"
      )
    }
    .accessibilityIdentifier("model-preset-menu")
  }
}

/// 设置页：模型服务工作台（AI 总结 / 转录设置两个任务子页）、纪要节奏、
/// 说话人说明与隐私存储分区。
/// 导航位置：iPhone 为 TabView“设置”标签（无完成按钮）；iPad 经全局 sheet
/// 弹出（带“完成”按钮）。
struct SettingsView: View {
  /// 关闭弹层（仅 iPad sheet 场景使用）。
  @Environment(\.dismiss) private var dismiss
  /// 用户偏好（读取当前任务选择用于主页副标题）。
  @Environment(AppPreferences.self) private var preferences

  /// 是否显示工具栏“完成”按钮（sheet 场景）。
  let showsDoneButton: Bool

  /// 截图驱动：UI_TESTING_INITIAL=settings-summary / settings-transcription
  /// 时把对应任务子页作为根视图直接呈现（宿主 XCUITest 不可用时的替代路径）；
  /// Release 下恒为 nil，走正常表单。
  var uitestingInitialTask: ModelServiceTask? = nil

  var body: some View {
    if let uitestingInitialTask {
      TaskModelSettingsView(task: uitestingInitialTask)
    } else {
      settingsForm
    }
  }

  private var settingsForm: some View {
    @Bindable var preferences = preferences

    return Form {
      // 模型服务：先说清楚任务结果，再进入 Provider/协议细节（子页）。
      Section {
        NavigationLink {
          TaskModelSettingsView(task: .summary)
        } label: {
          Label {
            VStack(alignment: .leading, spacing: 3) {
              Text("AI 总结")
              Text(taskSummary(.summary))
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          } icon: {
            Image(systemName: "sparkles")
              .foregroundStyle(MeetingTheme.primary)
          }
        }
        NavigationLink {
          TaskModelSettingsView(task: .transcription)
        } label: {
          Label {
            VStack(alignment: .leading, spacing: 3) {
              Text("转录设置")
              Text(taskSummary(.transcription))
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          } icon: {
            Image(systemName: "waveform")
              .foregroundStyle(MeetingTheme.primary)
          }
        }
      } header: {
        Text("模型服务")
      } footer: {
        Text("两个任务各自独立设置；都在“本机运行”与“在线服务”之间选择。AI 问答复用「AI 总结」的在线模型。")
      }

      Section {
        Picker("滚动纪要间隔", selection: $preferences.summaryIntervalSeconds) {
          Text("2 分钟").tag(120)
          Text("5 分钟").tag(300)
          Text("10 分钟").tag(600)
        }
        LabeledContent("最终 AI 纪要", value: "会后手动生成")
      } header: {
        Text("纪要更新")
      } footer: {
        Text("录音中按间隔更新滚动纪要；最终 AI 纪要需在会后由你主动生成。")
      }

      // 说话人策略说明：仅手动改名，不做声纹/身份识别。
      Section("说话人") {
        LabeledContent("实时录音", value: "标记为“我”")
        LabeledContent("导入录音", value: "临时 Speaker 1")
        Text("当前版本支持手动改名和重新分配片段，不创建跨会议声纹，也不会声称识别真实身份。")
          .font(.footnote)
          .foregroundStyle(.secondary)
      }

      Section("隐私与存储") {
        Label("会议、录音与索引默认保存在本机", systemImage: "internaldrive")
        Label("API Key 仅保存在系统钥匙串", systemImage: "key.fill")
        Label("iOS 仅录制麦克风，不捕获其他 App 的系统音频", systemImage: "iphone")
        NavigationLink {
          RecentlyDeletedView()
        } label: {
          Label("最近删除", systemImage: "trash")
        }
      }
    }
    .themedList()
    .contentMargins(.bottom, showsDoneButton ? 20 : 84, for: .scrollContent)
    .navigationTitle("设置")
    .toolbar {
      if showsDoneButton {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { dismiss() }
        }
      }
    }
  }

  /// 任务在主页副标题里的当前选择摘要。
  private func taskSummary(_ task: ModelServiceTask) -> String {
    switch task {
    case .summary:
      preferences.summaryProvider == .local ? "待配置" : "在线服务 · \(preferences.summaryModel)"
    case .transcription:
      preferences.transcriptionProvider == .appleSpeech ? "本机运行 · Apple Speech" : "在线服务 · \(preferences.transcriptionModel)"
    }
  }
}

// MARK: - 任务子页
