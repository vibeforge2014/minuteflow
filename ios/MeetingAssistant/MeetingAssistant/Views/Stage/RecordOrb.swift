//
//  RecordOrb.swift
//  MeetingAssistant
//
//  录音球：应用里唯一的「开始录音」。它把自己在窗口里的位置交给录音舞台，
//  舞台就从这颗球长出来；录音进行时它变成实时声波，轻点回到舞台。
//

import SwiftUI

struct RecordOrb: View {
  @Environment(AppState.self) private var appState
  @Environment(RecordingCoordinator.self) private var recorder
  /// 继续录音的会议；nil 表示快速开会。
  var meeting: MeetingRecord?
  var diameter: CGFloat = 72
  @State private var frame: CGRect = .zero
  @State private var taps = 0

  var body: some View {
    Button {
      taps += 1
      appState.recordingRequest = RecordingRequest(meeting: meeting, origin: frame)
    } label: {
      ZStack {
        Circle()
          .fill(MeetingTheme.primaryStrong.gradient)
        // 顶部高光让球有体积感：它是一个可以按下去的实体。
        Circle()
          .fill(
            RadialGradient(
              colors: [.white.opacity(0.35), .clear],
              center: UnitPoint(x: 0.35, y: 0.25),
              startRadius: 0,
              endRadius: diameter * 0.6
            )
          )
        Image(systemName: isLive ? "waveform" : "mic.fill")
          .font(.system(size: diameter * 0.36, weight: .semibold))
          .foregroundStyle(.white)
          .symbolEffect(.variableColor.iterative, options: .repeating, isActive: isLive && !recorder.isPaused)
          .contentTransition(.symbolEffect(.replace))
      }
      .frame(width: diameter, height: diameter)
      .shadow(color: MeetingTheme.primary.opacity(0.45), radius: diameter * 0.22, y: diameter * 0.08)
    }
    .buttonStyle(PressScaleStyle(scale: 0.88))
    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame = $0 }
    .sensoryFeedback(.impact(weight: .medium), trigger: taps)
    .disabled(isOtherMeetingLive)
    .opacity(isOtherMeetingLive ? 0.4 : 1)
    .accessibilityLabel(label)
    .accessibilityIdentifier("record-orb")
  }

  private var isLive: Bool {
    recorder.isRecording && (meeting == nil || recorder.activeMeetingID == meeting?.id)
  }

  /// 另一场会议正在录音：这场会议不能同时开录（顶部胶囊会带你回到那场）。
  private var isOtherMeetingLive: Bool {
    guard let meeting else { return false }
    return recorder.isRecording && recorder.activeMeetingID != meeting.id
  }

  private var label: String {
    if isLive { return "回到录音" }
    guard let meeting else { return "开始录音" }
    let recorded = meeting.duration > 0 || meeting.audioFilename != nil || !meeting.transcriptSegments.isEmpty
    return recorded ? "继续录音" : "开始录音"
  }
}

/// 首页底部的操作簇：中间是录音球，两侧是导入与从模板新建。
struct CaptureCluster: View {
  @Environment(AppState.self) private var appState
  let onImport: () -> Void

  var body: some View {
    HStack(spacing: 22) {
      ClusterButton(title: "导入音频", systemImage: "square.and.arrow.down", action: onImport)
        .accessibilityIdentifier("import-button")
      RecordOrb()
      ClusterButton(title: "从模板新建", systemImage: "square.and.pencil") {
        appState.presentedSheet = .newMeeting
      }
      .accessibilityIdentifier("new-meeting-button")
    }
    .padding(.top, 6)
    .padding(.bottom, 2)
    .frame(maxWidth: .infinity)
  }
}

private struct ClusterButton: View {
  let title: String
  let systemImage: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: systemImage)
        .font(.system(size: 19, weight: .semibold))
        .foregroundStyle(MeetingTheme.primary)
        .frame(width: 50, height: 50)
        .glassCircle()
    }
    .buttonStyle(PressScaleStyle())
    .accessibilityLabel(title)
    .help(title)
  }
}

extension View {
  /// 浮在内容之上的圆形控件底：iOS 26 用液态玻璃，更早的系统用材质。
  @ViewBuilder
  func glassCircle() -> some View {
    if #available(iOS 26.0, *) {
      self.glassEffect(.regular.interactive(), in: Circle())
    } else {
      self
        .background(.regularMaterial, in: Circle())
        .overlay(Circle().strokeBorder(MeetingTheme.divider))
        .shadow(color: .black.opacity(0.08), radius: 10, y: 4)
    }
  }
}
