//
//  RecordingStage.swift
//  MeetingAssistant
//
//  录音舞台：全应用唯一的录音界面。它是一个会形变的对象——
//  · 从录音球的位置长成全屏暗场（球的珊瑚色溶进舞台的光里）；
//  · 手指下拉，舞台跟着手缩小，松手按位置与速度决定收进顶部胶囊还是弹回；
//  · 胶囊就是缩小后的舞台，点按或下拉又从原处展开；
//  · 启动失败时缩回发起它的录音球；结束录音时收进会议空间的正文区，
//    纪要在那里接力整理——录音「变成」纪要，而不是凭空切走。
//  所属层：视图层（挂在根视图之上，跨越导航层级）。
//

import SwiftData
import SwiftUI

struct RecordingStageHost: View {
  @Environment(\.modelContext) private var modelContext
  @Environment(AppState.self) private var appState
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(AppPreferences.self) private var preferences
  @Environment(MeetingPlayer.self) private var player
  @Environment(\.horizontalSizeClass) private var sizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Query private var meetings: [MeetingRecord]

  /// 舞台展开程度：1 全屏，0 收成锚点（录音球 / 胶囊）。
  @State private var expansion: CGFloat = 0
  /// 拖动中的增量（-1...1），叠加在 expansion 上，手指放开前不做动画。
  @State private var dragDelta: CGFloat = 0
  @State private var anchor: StageAnchor = .pill
  @State private var isPreparing = false
  @State private var isFinishing = false
  @State private var errorMessage: String?
  @State private var trace = LevelTrace()
  /// 标记点（以音量轨迹的累计采样数记录位置，随轨迹一起滚动）。
  @State private var markers: [Int] = []
  @State private var markerPulse = 0

  var body: some View {
    GeometryReader { outer in
      let insets = outer.safeAreaInsets
      GeometryReader { inner in
        let windowOrigin = inner.frame(in: .global).origin
        let full = CGRect(origin: .zero, size: inner.size)
        if isVisible {
          surface(full: full, insets: insets, windowOrigin: windowOrigin)
        }
      }
      .ignoresSafeArea()
    }
    .onChange(of: appState.recordingRequest?.id) { _, _ in
      if let request = appState.recordingRequest { handle(request) }
    }
    .onChange(of: appState.stageExpanded) { _, expanded in
      let target: CGFloat = expanded ? 1 : 0
      guard expansion != target else { return }
      withAnimation(morph) { expansion = target }
    }
    // 录音被系统打断而结束（不是用户点「完成」）：舞台溶解，不留一个空壳。
    .onChange(of: recorder.isRecording) { _, recording in
      guard !recording, !isPreparing, !isFinishing, expansion > 0 else { return }
      anchor = .dissolve
      collapse()
    }
    .alert(
      "无法开始录音",
      isPresented: Binding(
        get: { errorMessage != nil },
        set: { if !$0 { errorMessage = nil } }
      )
    ) {
      if let errorMessage, errorMessage.contains("未获得"), errorMessage.contains("权限") {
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

  // MARK: - 形变表面

  private func surface(full: CGRect, insets: EdgeInsets, windowOrigin: CGPoint) -> some View {
    let pill = pillRect(full: full, insets: insets)
    let anchorRect: CGRect
    let anchorRadius: CGFloat
    switch anchor {
    case .origin(let rect):
      anchorRect = rect.offsetBy(dx: -windowOrigin.x, dy: -windowOrigin.y)
      anchorRadius = min(rect.width, rect.height) / 2
    case .pill:
      anchorRect = pill
      anchorRadius = pill.height / 2
    case .dissolve:
      anchorRect = full.insetBy(dx: full.width * 0.18, dy: full.height * 0.18)
      anchorRadius = 40
    case .handoff(let rect):
      anchorRect = rect.offsetBy(dx: -windowOrigin.x, dy: -windowOrigin.y)
      anchorRadius = 28
    }
    let value = min(1, max(0, expansion + dragDelta))

    return StageSurface(
      expansion: value,
      anchorRect: anchorRect,
      anchorRadius: anchorRadius,
      fullRect: full,
      fullRadius: sizeClass == .regular ? 0 : 48,
      showsOrbGlyph: anchor.isOrigin,
      fadesOut: anchor.fadesOut,
      reduceMotion: reduceMotion
    ) {
      LiveAuroraLayer(trace: trace, isLive: isLive, reduceMotion: reduceMotion)
    } stage: {
      StageContent(
        meeting: activeMeeting,
        trace: trace,
        markers: markers,
        insets: insets,
        isPreparing: isPreparing,
        isFinishing: isFinishing,
        onCollapse: { anchor = .pill; collapse() },
        onShowTranscript: {
          // 舞台只放得下最近几句；轻点转写收成胶囊，下面的会议空间正停在完整转写上。
          anchor = .pill
          collapse()
        },
        onMarker: addMarker,
        onTogglePause: togglePause,
        onFinish: { Task { await finish() } }
      )
    } pill: {
      LivePill(trace: trace)
    }
    .gesture(dragGesture(full: full), including: isPreparing || isFinishing ? .subviews : .all)
    .onTapGesture {
      guard expansion < 0.5, recorder.isRecording else { return }
      anchor = .pill
      expand()
    }
    .sensoryFeedback(.impact(weight: .light), trigger: appState.stageExpanded)
    .sensoryFeedback(.selection, trigger: markerPulse)
  }

  /// 胶囊位置：iPhone 落在导航栏中线（与灵动岛同一条竖轴）；
  /// iPad 的窗口中线正好压在分栏交界的工具栏按钮上，改放进状态栏中间的空白。
  private func pillRect(full: CGRect, insets: EdgeInsets) -> CGRect {
    let regular = sizeClass == .regular
    let size = regular ? CGSize(width: 136, height: 26) : CGSize(width: 156, height: 34)
    let centerY = regular ? max(14, insets.top / 2 + 1) : insets.top + 22
    return CGRect(x: full.midX - size.width / 2, y: centerY - size.height / 2, width: size.width, height: size.height)
  }

  private func dragGesture(full: CGRect) -> some Gesture {
    DragGesture(minimumDistance: 12)
      .onChanged { value in
        guard !isPreparing, !isFinishing, recorder.isRecording else { return }
        let travel = max(1, full.height * 0.62)
        if expansion > 0.5 {
          anchor = .pill
          dragDelta = -max(0, value.translation.height) / travel
        } else {
          dragDelta = max(0, value.translation.height) / (travel * 0.6)
        }
      }
      .onEnded { value in
        guard dragDelta != 0 else { return }
        let predicted = value.predictedEndTranslation.height
        if expansion > 0.5 {
          let shouldCollapse = value.translation.height > 110 || predicted > 320
          withAnimation(morph) {
            dragDelta = 0
            expansion = shouldCollapse ? 0 : 1
          }
          appState.stageExpanded = !shouldCollapse
        } else {
          let shouldExpand = value.translation.height > 60 || predicted > 220
          withAnimation(morph) {
            dragDelta = 0
            expansion = shouldExpand ? 1 : 0
          }
          appState.stageExpanded = shouldExpand
        }
      }
  }

  // MARK: - 动作

  private func handle(_ request: RecordingRequest) {
    anchor = .origin(request.origin)
    if recorder.isRecording {
      expand()
      return
    }
    trace = LevelTrace()
    markers = []
    isPreparing = true
    expand()
    Task {
      do {
        let meeting = try await begin(request)
        isPreparing = false
        appState.open(meetingID: meeting.id)
      } catch {
        isPreparing = false
        // 失败沿原路缩回录音球：用户看到的是「刚才那个按钮没能打开」，而不是凭空消失。
        anchor = .origin(request.origin)
        collapse()
        errorMessage = error.localizedDescription
      }
    }
  }

  /// 开始录音：继续已有会议，或新建一场零填写会议（失败时删掉这场空会议，不留幽灵草稿）。
  private func begin(_ request: RecordingRequest) async throws -> MeetingRecord {
    if let meeting = request.meeting {
      try await MeetingQuickStart.startRecording(
        meeting, in: modelContext, appState: appState, recorder: recorder, preferences: preferences
      )
      return meeting
    }
    let meeting = MeetingRecord(
      title: MeetingQuickStart.title(),
      startedAt: .now,
      meetingMode: "线下会议",
      participantsText: "我"
    )
    meeting.topicID = appState.selectedTopicID
    modelContext.insert(meeting)
    try? modelContext.save()
    do {
      try await MeetingQuickStart.startRecording(
        meeting, in: modelContext, appState: appState, recorder: recorder, preferences: preferences
      )
    } catch {
      modelContext.delete(meeting)
      try? modelContext.save()
      throw error
    }
    return meeting
  }

  private func finish() async {
    guard let meeting = activeMeeting else { return }
    withAnimation(ContentMotion.quick) { isFinishing = true }
    await MeetingRecordingSession.stop(
      meeting, in: modelContext, appState: appState, recorder: recorder,
      preferences: preferences, player: player
    )
    appState.open(meetingID: meeting.id)
    // 收进会议空间的正文区（纪要正在那里接力整理）；还没有落点时原地溶解。
    if let handoff = appState.stageHandoff, handoff.meetingID == meeting.id, !handoff.rect.isEmpty {
      anchor = .handoff(handoff.rect)
    } else {
      anchor = .dissolve
    }
    collapse()
    isFinishing = false
  }

  private func togglePause() {
    if recorder.isPaused {
      do { try recorder.resume() } catch { errorMessage = error.localizedDescription }
    } else {
      recorder.pause()
    }
  }

  /// 标记：写入「我的记录」（🔖 [mm:ss]），并在音量轨迹上插一面小旗。
  private func addMarker() {
    guard let meeting = activeMeeting else { return }
    let stamp = MeetingFormatters.timestamp(recorder.addMarker())
    let prefix = meeting.personalNotes.isEmpty ? "" : "\n"
    meeting.personalNotes += "\(prefix)🔖 [\(stamp)] "
    meeting.updatedAt = .now
    try? modelContext.save()
    markers.append(trace.total)
    markerPulse += 1
  }

  private func expand() {
    withAnimation(morph) { expansion = 1 }
    appState.stageExpanded = true
  }

  private func collapse() {
    withAnimation(morph) { expansion = 0 }
    appState.stageExpanded = false
  }

  // MARK: - 状态

  private var morph: Animation {
    reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.52, dampingFraction: 0.82)
  }

  private var isVisible: Bool {
    expansion > 0 || dragDelta != 0 || recorder.isRecording || isPreparing || isFinishing
  }

  private var isLive: Bool {
    recorder.isRecording && !recorder.isPaused
  }

  private var activeMeeting: MeetingRecord? {
    guard let id = recorder.activeMeetingID else { return nil }
    return meetings.first { $0.id == id }
  }
}

/// 舞台收拢的目标。
enum StageAnchor: Equatable {
  /// 发起它的录音球（窗口坐标）。
  case origin(CGRect)
  /// 顶部录音胶囊。
  case pill
  /// 原地溶解（录音被打断，或还不知道会议空间在哪里）。
  case dissolve
  /// 收进会议空间的正文区（窗口坐标）：正常结束录音，纪要在那里接力。
  case handoff(CGRect)

  var isOrigin: Bool {
    if case .origin = self { return true }
    return false
  }

  /// 收拢途中淡出：舞台不会变成那个位置上的控件，而是融进下面的页面。
  var fadesOut: Bool {
    switch self {
    case .dissolve, .handoff: true
    case .origin, .pill: false
    }
  }
}

// MARK: - 可动画的表面

/// 舞台几何：按 expansion 在锚点与全屏之间插值。作为 Animatable 视图，
/// 弹簧动画的每一帧都会以插值后的 expansion 重算——内容淡入、胶囊淡出等分段曲线才准确。
private struct StageSurface<Backdrop: View, StageBody: View, Pill: View>: View, Animatable {
  var expansion: CGFloat
  let anchorRect: CGRect
  let anchorRadius: CGFloat
  let fullRect: CGRect
  let fullRadius: CGFloat
  let showsOrbGlyph: Bool
  let fadesOut: Bool
  let reduceMotion: Bool
  @ViewBuilder let backdrop: Backdrop
  @ViewBuilder let stage: StageBody
  @ViewBuilder let pill: Pill

  var animatableData: CGFloat {
    get { expansion }
    set { expansion = newValue }
  }

  var body: some View {
    let e = expansion
    let rect = CGRect(
      x: lerp(anchorRect.minX, fullRect.minX, e),
      y: lerp(anchorRect.minY, fullRect.minY, e),
      width: lerp(anchorRect.width, fullRect.width, e),
      height: lerp(anchorRect.height, fullRect.height, e)
    )
    let radius = lerp(anchorRadius, fullRadius, e)
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    // 舞台内容在后半程出现，胶囊在前 30% 内消失：任一时刻只有一套控件可读。
    let stageOpacity = smoothstep(0.55, 1, e)
    let pillOpacity = showsOrbGlyph || fadesOut ? 0 : 1 - smoothstep(0, 0.3, e)
    let orbOpacity = showsOrbGlyph ? 1 - smoothstep(0, 0.35, e) : 0
    let surfaceOpacity = fadesOut ? smoothstep(0, 0.5, e) : 1
    let scale = reduceMotion ? 1 : lerp(0.9, 1, smoothstep(0.4, 1, e))

    ZStack(alignment: .topLeading) {
      // 下层内容随舞台展开逐渐压暗：舞台覆盖在当前页面之上，而不是替换它。
      Color.black
        .opacity(0.35 * e)
        .allowsHitTesting(false)

      shape
        .fill(Stage.ink)
        .frame(width: rect.width, height: rect.height)
        .shadow(color: .black.opacity(0.35 * (1 - e) + 0.1), radius: 18, y: 8)
        .offset(x: rect.minX, y: rect.minY)
        .opacity(surfaceOpacity)

      ZStack {
        backdrop
          .frame(width: fullRect.width, height: fullRect.height)
          .allowsHitTesting(false)
        // 录音球的珊瑚色在起步阶段溶进暗场：看得出舞台就是那颗球长大的。
        Circle()
          .fill(MeetingTheme.primaryStrong.gradient)
          .frame(width: rect.width * 1.6, height: rect.width * 1.6)
          .position(x: rect.midX, y: rect.midY)
          .opacity(orbOpacity)
          .allowsHitTesting(false)
        Image(systemName: "mic.fill")
          .font(.system(size: 26, weight: .semibold))
          .foregroundStyle(.white)
          .position(x: rect.midX, y: rect.midY)
          .opacity(orbOpacity)
          .allowsHitTesting(false)
        stage
          .frame(width: fullRect.width, height: fullRect.height)
          .scaleEffect(scale)
          .opacity(stageOpacity)
          .allowsHitTesting(e > 0.95)
        pill
          .frame(width: rect.width, height: rect.height)
          .position(x: rect.midX, y: rect.midY)
          .opacity(pillOpacity)
          .allowsHitTesting(false)
      }
      .frame(width: fullRect.width, height: fullRect.height)
      .mask {
        shape
          .frame(width: rect.width, height: rect.height)
          .position(x: rect.midX, y: rect.midY)
      }
      .opacity(surfaceOpacity)

      // 命中区域只覆盖当前舞台外形：收成胶囊时，胶囊之外的触摸穿透到下面的页面。
      shape
        .fill(Color.black.opacity(0.001))
        .frame(width: rect.width, height: rect.height)
        .offset(x: rect.minX, y: rect.minY)
        .accessibilityHidden(e > 0.5)
        .accessibilityElement()
        .accessibilityLabel("录音中，轻点展开")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("live-pill")
        .zIndex(-1)
    }
    .frame(width: fullRect.width, height: fullRect.height, alignment: .topLeading)
  }

  private func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }

  private func smoothstep(_ a: CGFloat, _ b: CGFloat, _ x: CGFloat) -> CGFloat {
    let t = min(1, max(0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
  }
}

// MARK: - 光与音量轨迹

/// 舞台背景：每帧推进音量轨迹并驱动光斑（轨迹采样只在这里发生一次）。
private struct LiveAuroraLayer: View {
  @Environment(RecordingCoordinator.self) private var recorder
  let trace: LevelTrace
  let isLive: Bool
  let reduceMotion: Bool

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 30)) { context in
      let _ = trace.advance(level: recorder.inputLevel, at: context.date, running: isLive)
      LiveAurora(
        level: trace.level,
        time: context.date.timeIntervalSinceReferenceDate,
        isLive: isLive,
        reduceMotion: reduceMotion
      )
    }
  }
}

/// 实时音量轨迹：最新的声音从右侧进入、向左流走；标记点是轨迹上的小旗。
private struct LiveTraceView: View {
  let trace: LevelTrace
  let markers: [Int]
  let isLive: Bool

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !isLive)) { timeline in
      // 渲染闭包必须依赖帧时间：否则 Canvas 认为输入没变，不会按帧重绘。
      let frame = timeline.date
      Canvas { context, size in
        _ = frame
        let samples = trace.samples
        let step = size.width / CGFloat(samples.count)
        let barWidth = max(2, step * 0.55)
        let midY = size.height / 2
        for (index, value) in samples.enumerated() {
          let height = max(barWidth, CGFloat(max(0.04, value)) * size.height)
          let x = CGFloat(index) * step + (step - barWidth) / 2
          // 越新越亮：时间感来自亮度梯度，而不是额外的刻度。
          let age = CGFloat(index) / CGFloat(max(1, samples.count - 1))
          let rect = CGRect(x: x, y: midY - height / 2, width: barWidth, height: height)
          context.fill(
            Path(roundedRect: rect, cornerRadius: barWidth / 2),
            with: .color(Stage.ember.opacity(0.18 + 0.82 * age))
          )
        }
        for marker in markers {
          let back = trace.total - marker
          guard back >= 0, back < samples.count else { continue }
          let x = CGFloat(samples.count - 1 - back) * step + step / 2
          var flag = Path()
          flag.move(to: CGPoint(x: x, y: 4))
          flag.addLine(to: CGPoint(x: x, y: size.height - 4))
          context.stroke(flag, with: .color(.white.opacity(0.75)), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
          context.fill(
            Path(ellipseIn: CGRect(x: x - 3.5, y: 0, width: 7, height: 7)),
            with: .color(.white)
          )
        }
      }
    }
    .accessibilityHidden(true)
  }
}

// MARK: - 舞台内容

private struct StageContent: View {
  @Environment(RecordingCoordinator.self) private var recorder
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let meeting: MeetingRecord?
  let trace: LevelTrace
  let markers: [Int]
  let insets: EdgeInsets
  let isPreparing: Bool
  let isFinishing: Bool
  let onCollapse: () -> Void
  let onShowTranscript: () -> Void
  let onMarker: () -> Void
  let onTogglePause: () -> Void
  let onFinish: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      topBar
      Spacer(minLength: 12)
      clock
      Spacer(minLength: 18)
      LiveTraceView(trace: trace, markers: markers, isLive: isLive)
        .frame(height: 96)
        .padding(.horizontal, 24)
      Spacer(minLength: 18)
      LiveLyrics(
        paragraphs: recorder.liveParagraphs,
        isPreparing: isPreparing,
        isLive: isLive,
        isFinishing: isFinishing,
        issue: isFinishing ? nil : recorder.transcriptionIssue,
        onShowTranscript: onShowTranscript
      )
        .frame(maxWidth: 640)
        .frame(height: 220)
        .padding(.horizontal, 28)
      Spacer(minLength: 12)
      controls
    }
    .padding(.top, insets.top + 6)
    .padding(.bottom, max(insets.bottom, 16) + 10)
    .foregroundStyle(.white)
    .environment(\.colorScheme, .dark)
  }

  private var topBar: some View {
    ZStack {
      // 抓手：告诉用户整张舞台可以往下拉。
      Capsule()
        .fill(.white.opacity(0.28))
        .frame(width: 38, height: 5)
        .frame(maxHeight: .infinity, alignment: .top)
      HStack {
        Button(action: onCollapse) {
          Image(systemName: "chevron.down")
            .font(.body.weight(.semibold))
            .frame(width: 44, height: 44)
            .background(.white.opacity(0.1), in: Circle())
        }
        .accessibilityLabel("收起录音界面")
        .accessibilityIdentifier("collapse-stage")
        .disabled(isPreparing)
        Spacer()
      }
    }
    .frame(height: 48)
    .padding(.horizontal, 20)
  }

  private var clock: some View {
    VStack(spacing: 10) {
      Text(meeting?.title ?? "快速会议")
        .font(.headline)
        .foregroundStyle(.white.opacity(0.66))
        .lineLimit(1)
        .padding(.horizontal, 32)
      Text(MeetingFormatters.timestamp(recorder.timelineSeconds))
        .font(.system(size: 68, weight: .thin, design: .rounded).monospacedDigit())
        .contentTransition(.numericText())
        .animation(reduceMotion ? nil : .snappy, value: recorder.timelineSeconds)
        .accessibilityLabel("已录制 \(MeetingFormatters.timestamp(recorder.timelineSeconds))")
      statusLine
    }
  }

  @ViewBuilder
  private var statusLine: some View {
    Group {
      if isPreparing {
        Label("正在准备麦克风", systemImage: "ellipsis")
          .symbolEffect(.variableColor.iterative, options: .repeating)
      } else if isFinishing {
        Label("正在收尾，最后几句马上整理好", systemImage: "ellipsis")
          .symbolEffect(.variableColor.iterative, options: .repeating)
          .foregroundStyle(.white.opacity(0.75))
      } else if recorder.isPaused {
        Label("已暂停", systemImage: "pause.fill")
          .foregroundStyle(.white.opacity(0.6))
      } else if recorder.isMicrophoneSilent {
        Label("未检测到麦克风声音", systemImage: "mic.slash.fill")
          .foregroundStyle(Stage.amber)
          .accessibilityIdentifier("silent-microphone-warning")
      } else if recorder.transcriptionIssue != nil {
        Label("正在录音，转写中断", systemImage: "exclamationmark.triangle.fill")
          .foregroundStyle(Stage.amber)
      } else {
        HStack(spacing: 7) {
          Circle()
            .fill(Stage.record)
            .frame(width: 8, height: 8)
            .shadow(color: Stage.record.opacity(0.8), radius: 6)
          Text("正在录音与转写")
        }
      }
    }
    .font(.subheadline.weight(.medium))
    .contentTransition(.opacity)
    .animation(.snappy, value: recorder.isPaused)
    .animation(.snappy, value: recorder.isMicrophoneSilent)
    .animation(.snappy, value: recorder.transcriptionIssue)
    .animation(.snappy, value: isFinishing)
  }

  private var controls: some View {
    HStack(spacing: 0) {
      StageButton(title: "标记", systemImage: "bookmark.fill", action: onMarker)
        .disabled(!isLive)
        .frame(maxWidth: .infinity)

      Button(action: onTogglePause) {
        Image(systemName: recorder.isPaused ? "play.fill" : "pause.fill")
          .font(.system(size: 30, weight: .semibold))
          .contentTransition(.symbolEffect(.replace))
          .frame(width: 84, height: 84)
          .background(.white.opacity(0.14), in: Circle())
          .overlay(Circle().strokeBorder(.white.opacity(0.22)))
      }
      .buttonStyle(PressScaleStyle())
      .accessibilityLabel(recorder.isPaused ? "继续录音" : "暂停录音")
      .accessibilityIdentifier("pause-recording-button")
      .disabled(isPreparing || isFinishing)

      Group {
        if isFinishing {
          ProgressView()
            .tint(.white)
            .frame(width: 64, height: 64)
        } else {
          StageButton(title: "完成", systemImage: "stop.fill", tint: Stage.record, action: onFinish)
            .accessibilityIdentifier("stop-recording-button")
        }
      }
      .disabled(isPreparing)
      .frame(maxWidth: .infinity)
    }
    .padding(.horizontal, 20)
  }

  private var isLive: Bool {
    recorder.isRecording && !recorder.isPaused && !isPreparing
  }
}

/// 舞台次要按钮：圆形图标 + 下方小字。
private struct StageButton: View {
  let title: String
  let systemImage: String
  var tint: Color = .white
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      VStack(spacing: 8) {
        Image(systemName: systemImage)
          .font(.system(size: 20, weight: .semibold))
          .foregroundStyle(tint)
          .frame(width: 60, height: 60)
          .background(.white.opacity(0.1), in: Circle())
        Text(title)
          .font(.caption.weight(.medium))
          .foregroundStyle(.white.opacity(0.75))
      }
    }
    .buttonStyle(PressScaleStyle())
    .accessibilityLabel(title)
  }
}

/// 实时转写像歌词一样上浮：最新一句最亮，往上逐渐淡出。
/// 内容贴底排布、整段不截断——长段落向上溢出到渐隐里，正在说的那几个字永远在视线里。
private struct LiveLyrics: View {
  let paragraphs: [NaturalTranscriptParagraph]
  let isPreparing: Bool
  let isLive: Bool
  let isFinishing: Bool
  /// 转写用不了的原因：排在最后一句之后，读得出「文字停在了这里」。
  let issue: SpeechIssue?
  let onShowTranscript: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let recent = Array(paragraphs.suffix(5))
    VStack(alignment: .leading, spacing: 16) {
      if recent.isEmpty, issue == nil {
        Text(isPreparing ? " " : "说话即可，文字会出现在这里")
          .font(.title3)
          .foregroundStyle(.white.opacity(0.35))
          .frame(maxWidth: .infinity, alignment: .leading)
          .transition(.opacity)
      }
      ForEach(Array(recent.enumerated()), id: \.element.id) { index, paragraph in
        let fromEnd = recent.count - 1 - index
        LyricLine(
          text: paragraph.text,
          isCurrent: fromEnd == 0,
          // 收尾时所有句子都已定稿：光标消失，读作「说完了」。
          showsCaret: fromEnd == 0 && isLive && !isFinishing && !paragraph.isFinal,
          opacity: fromEnd == 0 ? 1 : max(0.2, 0.6 - Double(fromEnd) * 0.14)
        )
        .transition(
          reduceMotion ? .opacity : .asymmetric(
            insertion: .move(edge: .bottom).combined(with: .opacity),
            removal: .opacity
          )
        )
      }
      if let issue {
        Text(issue.liveMessage)
          .font(.callout)
          .foregroundStyle(Stage.amber)
          .frame(maxWidth: .infinity, alignment: .leading)
          .transition(.opacity)
          .accessibilityIdentifier("transcription-issue")
      }
    }
    // 取理想高度、贴底对齐：超出的部分向上溢出，由顶部渐隐吃掉。
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
    .mask(
      LinearGradient(
        stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.42)],
        startPoint: .top, endPoint: .bottom
      )
    )
    .clipped()
    .contentShape(Rectangle())
    .onTapGesture(perform: onShowTranscript)
    .animation(reduceMotion ? nil : .spring(response: 0.5, dampingFraction: 0.88), value: recent.map(\.id))
    .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: recent.last?.text)
    .animation(.easeOut(duration: 0.22), value: issue)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(issue?.liveMessage ?? recent.last?.text ?? "实时转写")
    .accessibilityHint("轻点查看完整转写")
    .accessibilityAddTraits(.isButton)
  }
}

/// 一句歌词：当前句大而亮，旧句缩小变淡；当前句还在识别时末尾有一个呼吸的光标。
private struct LyricLine: View {
  let text: String
  let isCurrent: Bool
  let showsCaret: Bool
  let opacity: Double
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Group {
      if showsCaret {
        TimelineView(.periodic(from: .now, by: 0.55)) { timeline in
          let on = reduceMotion
            || Int(timeline.date.timeIntervalSinceReferenceDate / 0.55) % 2 == 0
          Text(text)
            + Text(" \u{258D}").foregroundColor(Stage.ember.opacity(on ? 0.95 : 0.2))
        }
      } else {
        Text(text)
      }
    }
    .font(isCurrent ? .title3.weight(.semibold) : .body)
    .foregroundStyle(.white.opacity(opacity))
    .lineSpacing(isCurrent ? 3 : 1)
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
  }
}

// MARK: - 胶囊

/// 收起后的舞台：红点随音量呼吸，计时继续走，四根音量条——缩小了，但还是同一个东西。
private struct LivePill: View {
  @Environment(RecordingCoordinator.self) private var recorder
  let trace: LevelTrace

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 15, paused: recorder.isPaused)) { timeline in
      let _ = timeline.date
      let level = recorder.isPaused ? 0 : trace.level
      HStack(spacing: 8) {
        Circle()
          .fill(recorder.isPaused ? Color.white.opacity(0.5) : Stage.record)
          .frame(width: 8, height: 8)
          .scaleEffect(1 + level * 0.6)
        Text(MeetingFormatters.timestamp(recorder.timelineSeconds))
          .font(.subheadline.weight(.semibold).monospacedDigit())
          .foregroundStyle(.white)
          .contentTransition(.numericText())
        HStack(spacing: 2) {
          ForEach(0..<4, id: \.self) { index in
            let sample = trace.samples[trace.samples.count - 1 - index * 2]
            Capsule()
              .fill(Stage.ember)
              .frame(width: 3, height: 5 + 12 * CGFloat(recorder.isPaused ? 0 : sample))
          }
        }
        .frame(height: 18)
      }
    }
  }
}

/// 按下即缩、松手弹回：触感上的直接反馈。
struct PressScaleStyle: ButtonStyle {
  var scale: CGFloat = 0.9

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed ? scale : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.6), value: configuration.isPressed)
  }
}
