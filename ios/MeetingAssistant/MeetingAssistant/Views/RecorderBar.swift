//
//  RecorderBar.swift
//  MeetingAssistant
//
//  底部悬浮录音工具条：展示录音状态红点与计时、麦克风音量条、
//  标记/暂停/停止（或开始/继续录音）按钮与麦克风无声提示；别的会议录音时收成录音浮条。
//  停止时只固化音频与转录，最终纪要由用户主动生成。
//  所属层：视图层。
//

import SwiftData
import SwiftUI

/// 录音工具条：待机 / 本会议录音中 / 别的会议录音中（收成录音浮条）三种形态，
/// 都是同一个对象的形变。
/// 导航位置：iPad 与 iPhone 均通过 safeAreaInset 固定在工作区底部。
struct RecorderBar: View {
  // MARK: - 环境与状态

  /// SwiftData 上下文（开始/停止时保存会议）。
  @Environment(\.modelContext) private var modelContext
  /// 录音协调器。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 读取语言、自动纪要间隔与热词。
  @Environment(AppPreferences.self) private var preferences
  /// 选中会议与 Toast（停止后的「继续录音」）。
  @Environment(AppState.self) private var appState
  /// 继续录音拼接音频后刷新回放。
  @Environment(MeetingPlayer.self) private var player
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// 绑定的会议。
  let meeting: MeetingRecord
  /// iPhone 待机态隐藏次要音量信息，给底部标签栏留出稳定空间。
  var compact = false

  /// 录音错误文案（alert 展示）。
  @State private var errorMessage: String?
  /// 是否正在停止并固化本地录音（防重复点击）。
  @State private var isFinishing = false
  /// 形变命名空间：麦克风图标变成红点、「开始录音」胶囊变成停止控件、录音条收成
  /// 录音浮条——用户看到的始终是同一个控件换了状态，而不是几套界面切换。
  @Namespace private var morph

  // MARK: - 视图内容

  var body: some View {
    Group {
      if isDocked {
        // 别的会议正在录音：收成浮条，点按回到那场会议（录音条原地展开）。
        RecordingDock(namespace: morph)
      } else {
        VStack(spacing: 8) {
          if showsSilentWarning {
            silentWarning
          }
          bar
            .zIndex(1)
        }
      }
    }
    // 开始/停止/收放：同一控件以弹簧形变（减弱动态效果时退化为淡入淡出），并给一次轻触觉反馈。
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : ContentMotion.morph, value: phase)
    .animation(ContentMotion.quick, value: recorder.isPaused)
    .animation(reduceMotion ? ContentMotion.quick : ContentMotion.content, value: showsSilentWarning)
    .sensoryFeedback(.impact(weight: .light), trigger: isCurrentSession)
    .onChange(of: showsSilentWarning) { _, silent in
      if silent {
        AccessibilityNotification.Announcement("未检测到麦克风声音").post()
      }
    }
    // 录音错误提示；权限被拒时提供「打开系统设置」直达，而不是只留文字死胡同。
    .alert(
      "录音错误",
      isPresented: Binding(
        get: { errorMessage != nil },
        set: { if !$0 { errorMessage = nil } }
      )
    ) {
      if isPermissionDeniedError {
        Button("打开系统设置") {
          if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
          }
        }
      }
      Button("好", role: .cancel) { errorMessage = nil }
    } message: {
      Text(errorMessage ?? "")
    }
  }

  /// 待机 / 本会议录音中的工具条本体。
  private var bar: some View {
    HStack(spacing: compact ? 10 : 14) {
      // 当前会话：红点 + 会议时间轴计时（继续录音时接着已有时长走）；否则待机态。
      if isCurrentSession {
        Circle()
          .fill(recorder.isPaused ? Color.secondary : Color.red)
          .frame(width: 9, height: 9)
          .shadow(color: .red.opacity(recorder.isPaused ? 0 : 0.4), radius: 4)
          .matchedGeometryEffect(id: "indicator", in: morph)
        Text(MeetingFormatters.timestamp(recorder.timelineSeconds))
          .font(.headline.monospacedDigit())
          .contentTransition(.numericText())
          .matchedGeometryEffect(id: "timer", in: morph)
      } else {
        Image(systemName: "mic.circle.fill")
          .font(.title2)
          .foregroundStyle(MeetingTheme.primary)
          .matchedGeometryEffect(id: "indicator", in: morph)
        Text("准备录音")
          .font(.subheadline.weight(.semibold))
      }

      if !compact {
        Divider()
          .frame(height: 30)

        inputMeter
      }

      Spacer(minLength: 0)

      // 录音中：标记/暂停/停止；待机：开始（或继续）录音。
      if isCurrentSession {
        Button {
          addMarker()
        } label: {
          Label("标记", systemImage: "bookmark")
        }
        .buttonStyle(.borderless)

        Button {
          togglePause()
        } label: {
          Label(
            recorder.isPaused ? "继续" : "暂停",
            systemImage: recorder.isPaused ? "play.fill" : "pause.fill"
          )
          .contentTransition(.symbolEffect(.replace))
        }
        .buttonStyle(.borderless)

        Button(role: .destructive) {
          Task { await stopAndFinalize() }
        } label: {
          if isFinishing {
            ProgressView()
          } else {
            Label("停止", systemImage: "stop.fill")
          }
        }
        .buttonStyle(.bordered)
        .tint(.red)
        .disabled(isFinishing)
        .matchedGeometryEffect(id: "primary-control", in: morph)
        .accessibilityIdentifier("stop-recording-button")
      } else {
        // 开始录音是核心动作：深珊瑚大胶囊 + 加粗字重，在工具条里一眼可辨。
        // 已有录音/转录的会议显示「继续录音」：新内容接在原录音之后。
        Button {
          Task { await startRecording() }
        } label: {
          Label(hasRecordedContent ? "继续录音" : "开始录音", systemImage: "record.circle")
            .font(.subheadline.weight(.bold))
            .padding(.horizontal, 4)
            .frame(minWidth: 116)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.capsule)
        .controlSize(.large)
        .tint(MeetingTheme.primaryStrong)
        .disabled(recorder.isRecording)
        .matchedGeometryEffect(id: "primary-control", in: morph)
        .accessibilityIdentifier("start-recording-button")
      }
    }
    .font(.subheadline)
    .padding(.horizontal, compact ? 12 : 16)
    .frame(minHeight: compact ? 50 : 58)
    .background {
      Group {
        if reduceTransparency {
          RoundedRectangle(cornerRadius: compact ? 16 : 18, style: .continuous)
            .fill(MeetingTheme.surfaceRaised)
        } else {
          RoundedRectangle(cornerRadius: compact ? 16 : 18, style: .continuous)
            .fill(.regularMaterial)
        }
      }
      .matchedGeometryEffect(id: "surface", in: morph)
    }
    .shadow(color: .black.opacity(0.1), radius: 14, y: 5)
  }

  /// 麦克风持续无声的就地提示：从录音条上方浮出，有声音即收回。
  private var silentWarning: some View {
    Label("未检测到麦克风声音", systemImage: "mic.slash.fill")
      .font(.caption.weight(.semibold))
      .foregroundStyle(MeetingTheme.warning)
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .background(MeetingTheme.warning.opacity(0.14), in: Capsule())
      .transition(
        reduceMotion
          ? .opacity
          : .move(edge: .bottom).combined(with: .opacity)
      )
      .accessibilityIdentifier("silent-microphone-warning")
  }

  // MARK: - 私有属性

  /// 本工具条对应的会议是否正处于当前录音会话。
  private var isCurrentSession: Bool {
    recorder.isRecording && recorder.activeMeetingID == meeting.id
  }

  /// 别的会议正在录音：本工具条收成录音浮条。
  private var isDocked: Bool {
    recorder.isRecording && recorder.activeMeetingID != meeting.id
  }

  /// 形态（驱动形变动画）：0 待机、1 本会议录音中、2 浮条。
  private var phase: Int {
    isDocked ? 2 : (isCurrentSession ? 1 : 0)
  }

  /// 录音中、未暂停且麦克风持续无声。
  private var showsSilentWarning: Bool {
    isCurrentSession && !recorder.isPaused && recorder.isMicrophoneSilent
  }

  /// 会议已有录音或转录（会后整理、录音已中断）：再次录音即继续录音。
  private var hasRecordedContent: Bool {
    meeting.duration > 0 || meeting.audioFilename != nil || !meeting.transcriptSegments.isEmpty
  }

  /// 权限被拒类错误（麦克风/语音识别）：alert 额外提供「打开系统设置」直达。
  private var isPermissionDeniedError: Bool {
    guard let errorMessage else { return false }
    return errorMessage.contains("未获得") && errorMessage.contains("权限")
  }

  /// 四格麦克风音量条（按 inputLevel 逐格点亮）。
  private var inputMeter: some View {
    HStack(spacing: 7) {
      Image(systemName: "mic")
        .foregroundStyle(.secondary)
      Text("麦克风")
        .foregroundStyle(.secondary)
      HStack(spacing: 2) {
        ForEach(0..<4, id: \.self) { index in
          Capsule()
            .fill(
              recorder.inputLevel > Float(index) * 0.22
                ? MeetingTheme.success
                : Color.secondary.opacity(0.2)
            )
            .frame(width: 3, height: CGFloat(7 + index * 3))
        }
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("麦克风音量 \(Int(recorder.inputLevel * 100))%")
  }

  // MARK: - 私有方法

  /// 开始（或继续）录音；会议已有内容时新段落接在原录音之后。
  /// - 副作用：启动 AVAudioEngine/Speech 会话；修改 meeting 字段并保存 SwiftData。
  private func startRecording() async {
    do {
      try await MeetingQuickStart.startRecording(
        meeting,
        in: modelContext,
        appState: appState,
        recorder: recorder,
        preferences: preferences
      )
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  /// 在暂停/恢复之间切换。
  private func togglePause() {
    if recorder.isPaused {
      do {
        try recorder.resume()
      } catch {
        errorMessage = error.localizedDescription
      }
    } else {
      recorder.pause()
    }
  }

  /// 在“我的记录”末尾追加带时间戳的书签标记（🔖 [mm:ss] ）。
  /// - 副作用：修改 personalNotes/updatedAt 并保存 SwiftData。
  private func addMarker() {
    let timestamp = MeetingFormatters.timestamp(recorder.addMarker())
    let prefix = meeting.personalNotes.isEmpty ? "" : "\n"
    meeting.personalNotes += "\(prefix)🔖 [\(timestamp)] "
    meeting.updatedAt = .now
    try? modelContext.save()
  }

  /// 停止录音：固化音频与自然转录段落并保存会议，不访问远程模型；
  /// 落盘、继续录音的音频拼接与「继续录音」Toast 由 MeetingRecordingSession 统一处理。
  private func stopAndFinalize() async {
    withAnimation(ContentMotion.quick) { isFinishing = true }
    await MeetingRecordingSession.stop(
      meeting,
      in: modelContext,
      appState: appState,
      recorder: recorder,
      preferences: preferences,
      player: player
    )
    withAnimation(ContentMotion.quick) { isFinishing = false }
  }
}
