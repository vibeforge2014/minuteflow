//
//  PlaybackBar.swift
//  MeetingAssistant
//
//  回放条视图：置于会议文档上方——收起时是一枚紧凑「回放」操作，点按展开
//  完整时间轴（进度滑杆、±15 秒、播放/暂停、倍速与收起）。只有存在已验证的
//  本机音频资产才渲染；文件缺失不留空播放器，播放失败给出明确错误。
//  所属层：视图层（MeetingDocumentView 头部下方挂载）。
//

import SwiftUI

/// 回放条：紧凑态 + 展开时间轴两段式。
struct PlaybackBar: View {
  /// 回放播放器（进度/时长/倍速/错误）。
  @Environment(MeetingPlayer.self) private var player
  /// 录音协调器（录音中的会议禁用回放，避免会话冲突）。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 所属会议。
  let meeting: MeetingRecord
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 是否展开完整时间轴。
  @State private var isExpanded = false

  var body: some View {
    // 前置条件：挂载了本会议音频，且当前没有任何录音（回放会切走录音的音频会话）。
    VStack(spacing: 0) {
      if player.attachedMeetingID == meeting.id, player.hasAudio, !recorder.isRecording {
        VStack(spacing: 0) {
          if isExpanded {
            expandedTimeline
              .transition(
                reduceMotion ? .opacity : .modifier(
                  active: PlaybackExpandModifier(progress: 0),
                  identity: PlaybackExpandModifier(progress: 1)
                )
              )
          } else {
            compactAction
          }
        }
        .frame(maxWidth: .infinity)
        .alert(
          "无法回放",
          isPresented: Binding(
            get: { player.errorMessage != nil },
            set: { if !$0 { player.errorMessage = nil } }
          )
        ) {
          Button("好") { player.errorMessage = nil }
        } message: {
          Text(player.errorMessage ?? "")
        }
      }
    }
    .animation(
      reduceMotion ? ContentMotion.quick : ContentMotion.view,
      value: isExpanded
    )
    // 外部回链（AI 回答里的时间戳）跳转时展开时间轴，让用户看到“跳到了哪里”。
    .onChange(of: player.revealRequest) { _, _ in
      guard player.attachedMeetingID == meeting.id, !isExpanded else { return }
      withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.view) {
        isExpanded = true
      }
    }
  }

  // MARK: - 紧凑态

  /// 紧凑「回放」操作行：一枚按钮 + 音频时长，点按展开时间轴。
  private var compactAction: some View {
    Button {
      withAnimation(
        reduceMotion ? ContentMotion.quick : ContentMotion.view
      ) {
        isExpanded = true
      }
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "play.circle.fill")
          .font(.title3)
          .foregroundStyle(MeetingTheme.primary)
        Text("回放")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(.primary)
        if player.duration > 0 {
          Text(MeetingFormatters.timestamp(player.duration))
            .font(.caption.monospacedDigit())
            .foregroundStyle(.tertiary)
        }
        Spacer()
        Image(systemName: "chevron.down")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.tertiary)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .background(MeetingTheme.surface)
      .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
      .shadow(color: .black.opacity(0.04), radius: 10, x: 0, y: 2)
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 20)
    .padding(.top, 10)
    .accessibilityLabel("展开回放时间轴")
  }

  // MARK: - 展开态

  /// 完整时间轴：进度滑杆（可拖动）在上，倍速 / ±15 秒 / 播放暂停 / 收起在下。
  private var expandedTimeline: some View {
    VStack(spacing: 6) {
      VStack(spacing: 2) {
        Slider(
          value: Binding(
            get: { player.duration > 0 ? min(player.currentTime, player.duration) : 0 },
            set: { player.scrub(to: $0) }
          ),
          in: 0...max(player.duration, 0.1)
        ) { editing in
          if editing {
            player.beginScrubbing()
          } else {
            player.endScrubbing()
          }
        }
        .disabled(player.duration <= 0)
        .accessibilityLabel("播放进度")
        .accessibilityValue(MeetingFormatters.timestamp(player.currentTime))
        HStack {
          Text(MeetingFormatters.timestamp(player.currentTime))
          Spacer()
          Text(MeetingFormatters.timestamp(max(player.duration, 0)))
        }
        .font(.caption2.monospacedDigit())
        .foregroundStyle(.tertiary)
      }

      HStack(spacing: 0) {
        rateControl
          .frame(maxWidth: .infinity, alignment: .leading)

        HStack(spacing: 22) {
          skipButton(
            systemImage: "gobackward.15",
            label: "后退 15 秒",
            seconds: -MeetingPlayer.skipInterval
          )
          Button {
            player.togglePlayPause()
          } label: {
            Image(
              systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill"
            )
            .font(.system(size: 36))
            .foregroundStyle(MeetingTheme.primary)
            .contentTransition(.symbolEffect(.replace))
          }
          .buttonStyle(.plain)
          .accessibilityLabel(player.isPlaying ? "暂停" : "播放")
          skipButton(
            systemImage: "goforward.15",
            label: "前进 15 秒",
            seconds: MeetingPlayer.skipInterval
          )
        }

        Button {
          player.pause()
          withAnimation(
            reduceMotion ? ContentMotion.quick : ContentMotion.view
          ) {
            isExpanded = false
          }
        } label: {
          Image(systemName: "chevron.up")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.tertiary)
            .frame(width: 32, height: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("收起回放")
        .frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(MeetingTheme.surface)
    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    .shadow(color: .black.opacity(0.04), radius: 10, x: 0, y: 2)
    .padding(.horizontal, 20)
    .padding(.top, 10)
  }

  /// 倍速：轻点按档位循环，长按列出全部档位（0.75× … 3×）。
  private var rateControl: some View {
    Menu {
      Picker(
        "播放倍速",
        selection: Binding(
          get: { player.rate },
          set: { player.setRate($0) }
        )
      ) {
        ForEach(MeetingPlayer.rateLadder, id: \.self) { value in
          Text(MeetingPlayer.rateLabel(value)).tag(value)
        }
      }
    } label: {
      Text(player.rateLabel)
        .font(.caption.weight(.semibold).monospacedDigit())
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(MeetingTheme.primarySoft, in: Capsule())
        .foregroundStyle(MeetingTheme.primary)
        .contentTransition(.numericText())
    } primaryAction: {
      withAnimation(ContentMotion.quick) { player.cycleRate() }
    }
    .accessibilityLabel("播放倍速，当前 \(player.rateLabel)")
  }

  /// ±15 秒跳转按钮。
  private func skipButton(systemImage: String, label: String, seconds: TimeInterval) -> some View {
    Button {
      player.skip(by: seconds)
    } label: {
      Image(systemName: systemImage)
        .font(.title3.weight(.medium))
        .foregroundStyle(.primary)
        .frame(width: 36, height: 36)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(player.duration <= 0)
    .accessibilityLabel(label)
  }
}

/// 展开动效：从轻微下压+透明渐进（同一对象的空间连续，而非弹现）。
private struct PlaybackExpandModifier: ViewModifier {
  let progress: Double

  func body(content: Content) -> some View {
    content.opacity(progress).offset(y: (1 - progress) * -4)
  }
}
