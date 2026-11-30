//
//  RecorderBar.swift
//  MeetingAssistant
//
//  底部悬浮录音工具条：展示录音状态红点与计时、麦克风音量条、
//  标记/暂停/停止（或开始录音）按钮；停止时只固化音频与转录，最终纪要由用户主动生成。
//  所属层：视图层。
//

import SwiftData
import SwiftUI

/// 录音工具条。
/// 导航位置：iPad 与 iPhone 均通过 safeAreaInset 固定在工作区底部。
struct RecorderBar: View {
  // MARK: - 环境与状态

  /// SwiftData 上下文（开始/停止时保存会议）。
  @Environment(\.modelContext) private var modelContext
  /// 录音协调器。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 读取语言与自动纪要间隔。
  @Environment(AppPreferences.self) private var preferences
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
  /// 待机 ⇄ 录音的形变命名空间：麦克风图标变成红点、「开始录音」胶囊变成停止控件，
  /// 让用户看到的是同一个控件换了状态，而不是两套界面切换。
  @Namespace private var morph

  // MARK: - 视图内容

  var body: some View {
    HStack(spacing: compact ? 10 : 14) {
      // 当前会话：红点 + 计时；否则显示“准备录音”待机态。
      if isCurrentSession {
        Circle()
          .fill(.red)
          .frame(width: 9, height: 9)
          .shadow(color: .red.opacity(0.4), radius: 4)
          .matchedGeometryEffect(id: "indicator", in: morph)
        Text(MeetingFormatters.timestamp(TimeInterval(recorder.elapsedSeconds)))
          .font(.headline.monospacedDigit())
          .contentTransition(.numericText())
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

      // 录音中：标记/暂停/停止；待机：开始录音。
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
        Button {
          Task { await startRecording() }
        } label: {
          Label("开始录音", systemImage: "record.circle")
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
      if reduceTransparency {
        RoundedRectangle(cornerRadius: compact ? 16 : 18, style: .continuous)
          .fill(MeetingTheme.surfaceRaised)
      } else {
        RoundedRectangle(cornerRadius: compact ? 16 : 18, style: .continuous)
          .fill(.regularMaterial)
      }
    }
    .shadow(color: .black.opacity(0.1), radius: 14, y: 5)
    // 开始/停止录音：同一控件以弹簧形变（减弱动态效果时退化为淡入淡出），并给一次轻触觉反馈。
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : ContentMotion.morph, value: isCurrentSession)
    .animation(ContentMotion.quick, value: recorder.isPaused)
    .sensoryFeedback(.impact(weight: .light), trigger: isCurrentSession)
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

  // MARK: - 私有属性

  /// 本工具条对应的会议是否正处于当前录音会话。
  private var isCurrentSession: Bool {
    recorder.isRecording && recorder.activeMeetingID == meeting.id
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

  /// 开始录音并更新会议状态为进行中。
  /// - 副作用：启动 AVAudioEngine/Speech 会话；修改 meeting 字段并保存 SwiftData。
  private func startRecording() async {
    do {
      try await recorder.start(
        meetingID: meeting.id,
        language: preferences.language,
        summaryInterval: preferences.summaryIntervalSeconds,
        onGapBackfill: { paragraphs in
          self.appendGapBackfill(paragraphs)
        }
      )
      meeting.startedAt = .now
      meeting.status = .recording
      meeting.updatedAt = .now
      try modelContext.save()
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

  /// 停止录音：固化音频文件名与自然转录段落并保存会议，不访问远程模型。
  ///
  /// - 副作用：结束音频/识别会话；追加 TranscriptSegmentRecord；调用纪要服务
  ///   多次保存 SwiftData。最终纪要由 AI 纪要页的用户操作显式触发。
  private func stopAndFinalize() async {
    withAnimation(ContentMotion.quick) { isFinishing = true }
    // 先快照时长/音频名；协调器会短暂等待 Speech 最后一份定稿再返回自然段落。
    let elapsed = recorder.elapsedSeconds
    let audioName = recorder.audioURL?.lastPathComponent
    let paragraphs = await recorder.stop()

    // 每个自然段分别固化；UUID、说话人和 Speech 时间片均沿用实时草稿。
    withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.content) {
      for paragraph in paragraphs where !paragraph.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        meeting.transcriptSegments.append(
          TranscriptSegmentRecord(
            id: paragraph.id,
            startTime: paragraph.startTime,
            endTime: paragraph.endTime,
            speaker: paragraph.speaker,
            text: paragraph.text,
            isFinal: true,
            meeting: meeting
          )
        )
      }
    }
    // 先本地落盘（时长/音频名/状态），再做最终纪要。
    meeting.duration = TimeInterval(elapsed)
    meeting.audioFilename = audioName
    meeting.status = .completed
    meeting.updatedAt = .now
    try? modelContext.save()
    recorder.clearCompletedSession()
    withAnimation(ContentMotion.quick) { isFinishing = false }
  }

  /// 识别缺口补转完成：把回填段落按时间序并入会议转录并落盘（静默，无弹窗）。
  /// 落盘逻辑与快速开会入口共用（TranscriptGapBackfill）。
  /// - 副作用：追加 TranscriptSegmentRecord 并保存 SwiftData。
  private func appendGapBackfill(_ paragraphs: [NaturalTranscriptParagraph]) {
    guard recorder.activeMeetingID == meeting.id || meeting.status == .completed else { return }
    TranscriptGapBackfill.append(paragraphs, to: meeting, in: modelContext)
  }
}
