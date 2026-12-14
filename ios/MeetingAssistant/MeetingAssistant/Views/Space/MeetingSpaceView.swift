//
//  MeetingSpaceView.swift
//  MeetingAssistant
//
//  会议空间：一场会议的全部内容。顶部是标题与可拖动的「声纹时间轴」（拖到哪，回放到哪），
//  下面是纪要 / 转写 / 问答三个镜头——左右滑动切换，镜头指示器跟着手指走。
//  宽屏（iPad 横屏）上纪要与转写并排，问答在检查器里。
//

import SwiftUI

enum MeetingLens: String, CaseIterable, Identifiable {
  case summary = "纪要"
  case transcript = "转写"
  case chat = "问答"

  var id: String { rawValue }

  var identifier: String {
    switch self {
    case .summary: "lens-summary"
    case .transcript: "lens-transcript"
    case .chat: "lens-chat"
    }
  }

  /// 进入时的默认镜头：录音中先看转写，其余先看纪要；截图驱动可指定。
  @MainActor
  static func initial(for meeting: MeetingRecord) -> MeetingLens {
    switch UITestingLauncher.initialRoute {
    case .transcript: return .transcript
    case .chat: return .chat
    default: return meeting.status == .recording ? .transcript : .summary
    }
  }
}

struct MeetingSpaceView: View {
  @Bindable var meeting: MeetingRecord
  @Environment(MeetingPlayer.self) private var player
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(AppState.self) private var appState
  @Environment(\.horizontalSizeClass) private var sizeClass
  @State private var lens: MeetingLens?
  /// 连续的页位置（0...2）：指示器据此跟随手指，而不是等翻页结束才跳。
  @State private var lensPosition: CGFloat = 0
  /// 用户正在左右滑动翻页：此时指示器跟手（lensPosition），否则对齐当前镜头。
  @State private var isPaging = false
  @State private var showsChatInspector = false
  /// 正文区（不含检查器）的实际宽度：检查器打开后会变窄，并排放不下就退回翻页。
  @State private var contentWidth: CGFloat = 0

  init(meeting: MeetingRecord) {
    self.meeting = meeting
    let initial = MeetingLens.initial(for: meeting)
    _lens = State(initialValue: initial)
    _lensPosition = State(initialValue: CGFloat(MeetingLens.allCases.firstIndex(of: initial) ?? 0))
  }

  var body: some View {
    GeometryReader { proxy in
      let wide = sizeClass == .regular && proxy.size.width >= 820
      let sideBySide = wide && contentWidth >= 760
      ZStack {
      MeetingTheme.canvas.ignoresSafeArea()
      VStack(spacing: 0) {
        MeetingHero(meeting: meeting)
        VStack(spacing: 0) {
          if sideBySide {
            HStack(spacing: 0) {
              MeetingDocumentView(meeting: meeting)
              Divider()
              TranscriptPanelView(meeting: meeting)
            }
          } else {
            LensBar(selection: $lens, lenses: lenses(wide: wide), position: isPaging ? lensPosition : lensIndex)
              // 跟手时不加动画（拖多少走多少）；程序切换镜头时底板以弹簧滑过去。
              .animation(isPaging ? nil : ContentMotion.view, value: lensIndex)
              .padding(.horizontal, 20)
              .padding(.bottom, 8)
            pager(lenses: lenses(wide: wide))
          }
        }
        // 正文区（页眉以下）的位置交给录音舞台：结束录音时舞台收进这里。
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { rect in
          appState.stageHandoff = StageHandoff(meetingID: meeting.id, rect: rect)
        }
      }
      }
      .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { contentWidth = $0 }
      .animation(ContentMotion.view, value: sideBySide)
      .overlay(alignment: .bottomTrailing) {
        if showsOrb(wide: wide) {
          RecordOrb(meeting: meeting, diameter: 58)
            .padding(.trailing, 20)
            .padding(.bottom, 14)
            .transition(.scale(scale: 0.6).combined(with: .opacity))
        }
      }
      .animation(ContentMotion.view, value: showsOrb(wide: wide))
      .inspector(isPresented: wide ? $showsChatInspector : .constant(false)) {
        MeetingChatPanelView(meeting: meeting)
          .inspectorColumnWidth(min: 320, ideal: 380, max: 460)
      }
      .toolbar {
        ToolbarItemGroup(placement: .primaryAction) {
          Button {
            withAnimation(ContentMotion.quick) { meeting.isFavorite.toggle() }
          } label: {
            Label(meeting.isFavorite ? "取消收藏" : "收藏", systemImage: meeting.isFavorite ? "star.fill" : "star")
          }
          .tint(meeting.isFavorite ? .yellow : nil)
          .sensoryFeedback(.selection, trigger: meeting.isFavorite)
          MeetingExportButton(meeting: meeting)
          if wide {
            Button {
              showsChatInspector.toggle()
            } label: {
              Label("AI 问答", systemImage: "bubble.left.and.text.bubble.right")
            }
            .accessibilityIdentifier("chat-button")
          }
        }
      }
    }
    .background(MeetingTheme.canvas)
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    .toolbarRole(.editor)
    .onAppear { player.attach(meeting: meeting) }
    // 录音开始时切到转写，让刚说的话出现在眼前。
    .onChange(of: meeting.status) { old, status in
      if status == .recording {
        withAnimation(ContentMotion.view) { lens = .transcript }
      } else if old == .recording, status == .completed {
        // 录音结束，纪要接力整理：镜头回到纪要，看它在原处被改写成终稿。
        withAnimation(ContentMotion.view) { lens = .summary }
      }
    }
  }

  /// 问答已在检查器里时，翻页区只剩纪要与转写。
  private func lenses(wide: Bool) -> [MeetingLens] {
    wide && showsChatInspector ? [.summary, .transcript] : MeetingLens.allCases
  }

  private func pager(lenses: [MeetingLens]) -> some View {
    ScrollViewReader { reader in
    ScrollView(.horizontal) {
      HStack(spacing: 0) {
        ForEach(lenses) { item in
          page(item)
            .containerRelativeFrame(.horizontal)
            .id(item)
        }
      }
      .scrollTargetLayout()
    }
    .scrollTargetBehavior(.paging)
    // iPad 上详情栏会延伸到浮动侧栏下面：相邻页不能从侧栏底下透出来。
    .clipped()
    .scrollIndicators(.hidden)
    .scrollPosition(id: $lens)
    .scrollDismissesKeyboard(.interactively)
    .onScrollGeometryChange(for: CGFloat.self) { geometry in
      geometry.contentOffset.x / max(1, geometry.containerSize.width)
    } action: { _, value in
      lensPosition = value
    }
    .onScrollPhaseChange { _, phase in
      isPaging = phase != .idle
    }
    // scrollPosition 的初值不会触发首次滚动：出现时主动对齐到默认镜头。
    .onAppear {
      if lens == nil || !lenses.contains(lens!) { lens = .summary }
      if let lens { reader.scrollTo(lens, anchor: .leading) }
    }
    .onChange(of: lenses) { _, available in
      if let current = lens, !available.contains(current) { lens = .summary }
    }
    }
  }

  private var lensIndex: CGFloat {
    CGFloat(lens.flatMap { MeetingLens.allCases.firstIndex(of: $0) } ?? 0)
  }

  @ViewBuilder
  private func page(_ item: MeetingLens) -> some View {
    switch item {
    case .summary: MeetingDocumentView(meeting: meeting)
    case .transcript: TranscriptPanelView(meeting: meeting)
    case .chat: MeetingChatPanelView(meeting: meeting)
    }
  }

  /// 「开始 / 继续录音」小球：不在问答页（会挡住输入框），也不在录音进行时出现（顶部胶囊代表录音）。
  private func showsOrb(wide: Bool) -> Bool {
    !recorder.isRecording && (wide || lens != .chat)
  }
}

// MARK: - 页眉

private struct MeetingHero: View {
  @Bindable var meeting: MeetingRecord
  @Environment(RecordingCoordinator.self) private var recorder

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      TextField("会议标题", text: $meeting.title)
        .font(.title2.weight(.bold))
        .textFieldStyle(.plain)
        .submitLabel(.done)
        .accessibilityIdentifier("meeting-title-field")

      ViewThatFits(in: .horizontal) {
        HStack(spacing: 10) {
          facts
          participants
        }
        VStack(alignment: .leading, spacing: 6) {
          facts
          participants
        }
      }
      .font(.subheadline)
      .foregroundStyle(.secondary)

      if showsTimeline {
        TimelineScrubber(meeting: meeting)
          .padding(.top, 8)
          .transition(.opacity)
      }
    }
    .padding(.horizontal, 20)
    .padding(.top, 2)
    .padding(.bottom, 14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .animation(ContentMotion.content, value: showsTimeline)
  }

  private var facts: some View {
    HStack(spacing: 6) {
      if meeting.status != .completed {
        StatusPill(status: meeting.status)
      }
      Text(LibraryDate.relative(meeting.startedAt))
      if meeting.duration > 0 {
        Text("·")
        Text(MeetingFormatters.compactDuration(meeting.duration))
      }
    }
    .fixedSize()
  }

  private var participants: some View {
    HStack(spacing: 5) {
      Image(systemName: "person.2")
        .font(.caption)
        .accessibilityHidden(true)
      TextField("添加参与者", text: $meeting.participantsText)
        .textFieldStyle(.plain)
        .accessibilityLabel("参与者")
    }
  }

  /// 有内容可看时才出现时间轴；录音中由舞台承担实时波形。
  private var showsTimeline: Bool {
    let live = recorder.isRecording && recorder.activeMeetingID == meeting.id
    return !live && (meeting.duration > 0 || !meeting.transcriptSegments.isEmpty)
  }
}

// MARK: - 声纹时间轴

/// 说话密度波形兼回放进度条：按住即定位，拖动即擦洗（声音跟着手指走），松手精确落点。
struct TimelineScrubber: View {
  let meeting: MeetingRecord
  @Environment(MeetingPlayer.self) private var player
  @State private var width: CGFloat = 1
  @State private var isScrubbing = false

  var body: some View {
    let ready = player.attachedMeetingID == meeting.id && player.hasAudio
    let duration = ready ? max(player.duration, 0.001) : meeting.duration
    let progress = ready ? min(1, player.currentTime / duration) : nil

    HStack(spacing: 12) {
      if ready {
        Button {
          player.togglePlayPause()
        } label: {
          Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
            .font(.system(size: 17, weight: .bold))
            .foregroundStyle(.white)
            .contentTransition(.symbolEffect(.replace))
            .frame(width: 44, height: 44)
            .background(MeetingTheme.primaryStrong.gradient, in: Circle())
        }
        .buttonStyle(PressScaleStyle())
        .accessibilityLabel(player.isPlaying ? "暂停回放" : "播放录音")
        .accessibilityIdentifier("playback-toggle")
      }

      VStack(spacing: 4) {
        SignatureWaveform(
          values: SpeechSignature.densities(for: meeting, buckets: 120),
          progress: progress,
          barWidth: 3,
          spacing: 2
        )
        .frame(height: 40)
        .overlay(alignment: .leading) {
          if let progress {
            Capsule()
              .fill(MeetingTheme.primaryStrong)
              .frame(width: isScrubbing ? 4 : 2, height: isScrubbing ? 52 : 46)
              .offset(x: progress * width - (isScrubbing ? 2 : 1))
              .animation(.spring(response: 0.25, dampingFraction: 0.7), value: isScrubbing)
          }
        }
        .contentShape(Rectangle())
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = max(1, $0) }
        .gesture(scrubGesture(duration: duration), including: ready ? .all : .none)
        .sensoryFeedback(.selection, trigger: isScrubbing)
        .accessibilityRepresentation {
          if ready {
            Slider(
              value: Binding(get: { player.currentTime }, set: { player.seek(to: $0) }),
              in: 0...duration
            ) {
              Text("回放位置")
            }
          } else {
            Text("会议时长 \(MeetingFormatters.compactDuration(meeting.duration))")
          }
        }

        if ready {
          HStack {
            Text(MeetingFormatters.timestamp(player.currentTime))
            Spacer()
            Text(MeetingFormatters.timestamp(duration))
          }
          .font(.caption2.monospacedDigit())
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
        }
      }

      if ready {
        Button {
          player.cycleRate()
        } label: {
          Text(player.rateLabel)
            .font(.caption.weight(.semibold).monospacedDigit())
            .contentTransition(.numericText())
            .frame(minWidth: 40, minHeight: 30)
            .background(MeetingTheme.surface, in: Capsule())
        }
        .buttonStyle(PressScaleStyle())
        .accessibilityLabel("播放速度 \(player.rateLabel)")
      }
    }
  }

  private func scrubGesture(duration: TimeInterval) -> some Gesture {
    DragGesture(minimumDistance: 0)
      .onChanged { value in
        if !isScrubbing {
          isScrubbing = true
          player.beginScrubbing()
        }
        let fraction = min(1, max(0, value.location.x / width))
        player.scrub(to: fraction * duration)
      }
      .onEnded { _ in
        isScrubbing = false
        player.endScrubbing()
      }
  }
}

// MARK: - 镜头切换

/// 三个镜头的切换条：底板随翻页进度连续滑动（手指拖多少，底板走多少）。
struct LensBar: View {
  @Binding var selection: MeetingLens?
  let lenses: [MeetingLens]
  let position: CGFloat
  @State private var width: CGFloat = 0

  var body: some View {
    let cases = lenses
    let segment = width / CGFloat(cases.count)
    ZStack(alignment: .leading) {
      Capsule()
        .fill(MeetingTheme.surface)
        .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
        .frame(width: max(0, segment - 6), height: 32)
        .offset(x: min(max(0, position), CGFloat(cases.count - 1)) * segment + 3)
      HStack(spacing: 0) {
        ForEach(Array(cases.enumerated()), id: \.element) { index, item in
          let closeness = max(0, 1 - abs(position - CGFloat(index)))
          Button {
            withAnimation(ContentMotion.view) { selection = item }
          } label: {
            Text(item.rawValue)
              .font(.subheadline.weight(closeness > 0.5 ? .semibold : .medium))
              .foregroundStyle(closeness > 0.5 ? Color.primary : Color.secondary)
              .frame(maxWidth: .infinity, minHeight: 38)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selection == item ? .isSelected : [])
          .accessibilityIdentifier(item.identifier)
        }
      }
    }
    .padding(2)
    .background(MeetingTheme.surfaceRaised.opacity(0.6), in: Capsule())
    .background(Color.secondary.opacity(0.1), in: Capsule())
    .onGeometryChange(for: CGFloat.self) { $0.size.width - 4 } action: { width = $0 }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("meeting-lenses")
  }
}
