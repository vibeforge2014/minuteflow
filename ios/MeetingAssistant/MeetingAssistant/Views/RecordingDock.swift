//
//  RecordingDock.swift
//  MeetingAssistant
//
//  录音浮条：录音进行中而用户在看别的会议（或会议列表）时，录音条收成一枚紧凑胶囊
//  ——红点、标题、计时、暂停/继续、停止；点按回到正在录音的会议。
//  它与 RecorderBar 是同一个对象：在 RecorderBar 内部通过 matchedGeometryEffect
//  形变而来，回到录音会议时再展开成完整录音条，而不是另起一个弹窗。
//  所属层：视图层。
//

import SwiftData
import SwiftUI

// MARK: - 回到录音的导航请求

/// 「回到录音」导航请求（iPhone）：浮条可能挂在任意详情页里，真正能推入录音会议的是
/// 会议列表的 NavigationStack；浮条发请求，列表宿主（recordingDockHost）消费。
@MainActor
@Observable
final class RecordingDockRouter {
  static let shared = RecordingDockRouter()

  /// 待回到的录音会议 ID；宿主处理后清空。
  private(set) var pendingMeetingID: UUID?

  func requestReturn(to meetingID: UUID) {
    pendingMeetingID = meetingID
  }

  func consume() {
    pendingMeetingID = nil
  }
}

// MARK: - 浮条

/// 录音浮条。`namespace` 由 RecorderBar 传入时，红点/停止键/底板与录音条共享几何，
/// 两种形态之间是同一对象的弹簧形变。
struct RecordingDock: View {
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(AppState.self) private var appState
  @Environment(AppPreferences.self) private var preferences
  @Environment(MeetingPlayer.self) private var player
  @Environment(\.modelContext) private var modelContext
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  /// 与 RecorderBar 共享的形变命名空间（独立挂载时为 nil）。
  var namespace: Namespace.ID?

  /// 正在录音的会议（会议状态为「会议进行中」者，再按协调器的会议 ID 精确匹配）。
  @Query(filter: #Predicate<MeetingRecord> { $0.statusRaw == "recording" })
  private var recordingMeetings: [MeetingRecord]

  @State private var isStopping = false

  var body: some View {
    if recorder.isRecording, let meeting = activeMeeting {
      pill(for: meeting)
    }
  }

  private var activeMeeting: MeetingRecord? {
    guard let id = recorder.activeMeetingID else { return nil }
    return recordingMeetings.first { $0.id == id }
  }

  // MARK: - 胶囊

  private func pill(for meeting: MeetingRecord) -> some View {
    HStack(spacing: 4) {
      Button {
        returnToRecording(meeting)
      } label: {
        HStack(spacing: 9) {
          Circle()
            .fill(recorder.isPaused ? Color.secondary : Color.red)
            .frame(width: 9, height: 9)
            .shadow(color: .red.opacity(recorder.isPaused ? 0 : 0.4), radius: 4)
            .recordingMorph(id: "indicator", in: namespace)
          if recorder.isMicrophoneSilent {
            Image(systemName: "mic.slash.fill")
              .font(.caption)
              .foregroundStyle(MeetingTheme.warning)
              .transition(.opacity)
          }
          Text(meeting.title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .foregroundStyle(.primary)
          Text(MeetingFormatters.timestamp(recorder.timelineSeconds))
            .font(.subheadline.monospacedDigit())
            .foregroundStyle(recorder.isPaused ? .secondary : .primary)
            .contentTransition(.numericText())
            .recordingMorph(id: "timer", in: namespace)
        }
        .padding(.leading, 14)
        .padding(.vertical, 8)
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(
        "回到录音：\(meeting.title)，\(MeetingFormatters.timestamp(recorder.timelineSeconds))"
          + (recorder.isMicrophoneSilent ? "，未检测到麦克风声音" : "")
      )
      .accessibilityIdentifier("recording-dock-return")

      Spacer(minLength: 4)

      Button {
        togglePause()
      } label: {
        Image(systemName: recorder.isPaused ? "play.fill" : "pause.fill")
          .font(.subheadline)
          .frame(width: 34, height: 34)
          .contentShape(Circle())
          .contentTransition(.symbolEffect(.replace))
      }
      .buttonStyle(.borderless)
      .accessibilityLabel(recorder.isPaused ? "继续录音" : "暂停录音")

      Button(role: .destructive) {
        Task { await stop(meeting) }
      } label: {
        Group {
          if isStopping {
            ProgressView().controlSize(.small)
          } else {
            Image(systemName: "stop.fill")
              .font(.subheadline)
          }
        }
        .frame(width: 34, height: 34)
        .background(Color.red.opacity(0.14), in: Circle())
        .foregroundStyle(.red)
      }
      .buttonStyle(.plain)
      .disabled(isStopping)
      .recordingMorph(id: "primary-control", in: namespace)
      .accessibilityLabel("停止录音")
      .accessibilityIdentifier("recording-dock-stop")
      .padding(.trailing, 6)
    }
    .frame(height: 46)
    .frame(maxWidth: 420)
    .background {
      RoundedRectangle(cornerRadius: 23, style: .continuous)
        .fill(reduceTransparency ? AnyShapeStyle(MeetingTheme.surfaceRaised) : AnyShapeStyle(.regularMaterial))
        .recordingMorph(id: "surface", in: namespace)
    }
    .shadow(color: .black.opacity(0.12), radius: 14, y: 5)
    .animation(ContentMotion.quick, value: recorder.isPaused)
    .animation(ContentMotion.quick, value: recorder.isMicrophoneSilent)
    .frame(maxWidth: .infinity)
  }

  // MARK: - 动作

  /// 回到录音：iPad 直接选中录音会议（录音条原地展开）；iPhone 交给列表宿主推入详情。
  private func returnToRecording(_ meeting: MeetingRecord) {
    if horizontalSizeClass == .compact {
      RecordingDockRouter.shared.requestReturn(to: meeting.id)
    }
    withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.morph) {
      appState.selectedMeetingID = meeting.id
    }
  }

  private func togglePause() {
    if recorder.isPaused {
      do {
        try recorder.resume()
      } catch {
        appState.showToast(error.localizedDescription, tone: .warning)
      }
    } else {
      recorder.pause()
    }
  }

  private func stop(_ meeting: MeetingRecord) async {
    isStopping = true
    await MeetingRecordingSession.stop(
      meeting,
      in: modelContext,
      appState: appState,
      recorder: recorder,
      preferences: preferences,
      player: player
    )
    isStopping = false
  }
}

// MARK: - 列表宿主（iPhone）

extension View {
  /// 在会议列表底部挂载录音浮条，并处理「回到录音」：解析会议后交给 `present` 推入详情。
  func recordingDockHost(present: @escaping (MeetingRecord) -> Void) -> some View {
    modifier(RecordingDockHostModifier(present: present))
  }
}

private struct RecordingDockHostModifier: ViewModifier {
  let present: (MeetingRecord) -> Void
  @Environment(\.modelContext) private var modelContext
  private let router = RecordingDockRouter.shared

  func body(content: Content) -> some View {
    content
      .safeAreaInset(edge: .bottom, spacing: 0) {
        RecordingDock()
          .padding(.horizontal, 16)
          .padding(.bottom, 8)
      }
      .onChange(of: router.pendingMeetingID) { _, id in
        guard let id else { return }
        router.consume()
        var descriptor = FetchDescriptor<MeetingRecord>(
          predicate: #Predicate { $0.id == id }
        )
        descriptor.fetchLimit = 1
        if let meeting = try? modelContext.fetch(descriptor).first {
          present(meeting)
        }
      }
  }
}

// MARK: - 可选形变

extension View {
  /// 有命名空间时参与共享几何形变；独立挂载时不做任何事。
  @ViewBuilder
  func recordingMorph(id: String, in namespace: Namespace.ID?) -> some View {
    if let namespace {
      matchedGeometryEffect(id: id, in: namespace)
    } else {
      self
    }
  }
}
