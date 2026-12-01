//
//  TranscriptPanelView.swift
//  MeetingAssistant
//
//  转写面板：实时/会后逐字稿、发言人段落、播放跟随与时间戳跳转。
//

import SwiftData
import SwiftUI

/// 实时转录面板：定稿片段列表 + 录音中的临时转写行，自动滚动跟随最新内容。
/// 回放进行中时：时间戳可点按跳转播放器，当前播放片段歌词式高亮并自动跟随。
/// 导航位置：iPhone/iPad 会议详情的「转录」分段。
struct TranscriptPanelView: View {
  /// 录音协调器（临时转写与录音状态）。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 回放播放器（播放同步：时间戳跳转 + 当前行高亮）。
  @Environment(MeetingPlayer.self) private var player
  /// 导入协调器（执行重新转录并展示全局进度遮罩）。
  @Environment(AudioImportCoordinator.self) private var importCoordinator
  /// 用户偏好（重新转录按当前转写路径重跑）。
  @Environment(AppPreferences.self) private var preferences
  /// SwiftData 上下文（重新转录结果落库）。
  @Environment(\.modelContext) private var modelContext
  /// 目标会议。
  let meeting: MeetingRecord
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 重新转录的应用内确认（与桌面端 ConfirmDialog 同一文案契约）。
  @State private var showsRetranscribeConfirm = false
  /// 重新转录失败的错误文案（alert 展示）。
  @State private var retranscribeError: String?

  /// 本会议是否处于回放同步态。
  private var isPlaybackSynced: Bool {
    player.attachedMeetingID == meeting.id && player.hasAudio
  }

  private enum DisplayRow: Identifiable {
    case stored(TranscriptSegmentRecord)
    case live(NaturalTranscriptParagraph)

    var id: UUID {
      switch self {
      case .stored(let segment): segment.id
      case .live(let paragraph): paragraph.id
      }
    }
  }

  /// 临时段与定稿段共用稳定 UUID；停止录音时同一行只切换状态，不整组重建。
  private var displayRows: [DisplayRow] {
    let stored = meeting.orderedSegments.map(DisplayRow.stored)
    let storedIDs = Set(meeting.orderedSegments.map(\.id))
    let live = recorder.activeMeetingID == meeting.id
      ? recorder.liveParagraphs.filter { !storedIDs.contains($0.id) }.map(DisplayRow.live)
      : []
    return stored + live
  }

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          HStack {
            Label("实时转录", systemImage: "waveform")
              .font(.caption.weight(.semibold))
              .foregroundStyle(MeetingTheme.primary)
            Spacer()
            if isPlaybackSynced {
              Label(
                String(format: "%.2g×", player.rate),
                systemImage: player.isPlaying ? "speaker.wave.2.fill" : "speaker.wave.1"
              )
              .font(.caption)
              .foregroundStyle(.secondary)
              .contentTransition(.numericText())
            }
            Text("\(displayRows.count) 段")
              .font(.caption)
              .foregroundStyle(.secondary)
              .contentTransition(.numericText())
            // 低频维护动作收进 ⋯ 菜单，不与主操作抢注意力（对齐桌面端会后 hero）。
            if meeting.status != .recording {
              Menu {
                Button {
                  showsRetranscribeConfirm = true
                } label: {
                  Label("重新转录", systemImage: "arrow.clockwise")
                }
              } label: {
                Image(systemName: "ellipsis.circle")
                  .font(.subheadline)
                  .foregroundStyle(.secondary)
                  .frame(width: 26, height: 22)
              }
              .accessibilityLabel("更多转写操作")
            }
          }
          .padding(.horizontal, 16)
          .padding(.vertical, 12)

          ForEach(Array(displayRows.enumerated()), id: \.element.id) { index, row in
            Group {
              switch row {
              case .stored(let segment):
                TranscriptSegmentRow(
                  segment: segment,
                  playbackActive: isPlaybackSynced && player.isPlaying,
                  isCurrentSegment: isPlaybackSynced && player.currentSegmentID == segment.id
                ) {
                  player.seek(to: segment.startTime)
                }
              case .live(let paragraph):
                LiveTranscriptRow(paragraph: paragraph)
              }
            }
            .id(row.id)
            .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
            if index < displayRows.count - 1 {
              Divider().padding(.leading, 54)
            }
          }

          // 空状态：既无定稿片段也无实时文本；文案随会议状态变化。
          if displayRows.isEmpty {
            ContentUnavailableView {
              Label(
                meeting.status == .recording ? "等待转录" : "暂无转录文本",
                systemImage: "waveform"
              )
            } description: {
              Text(
                meeting.status == .recording
                  ? "开始录音后，临时文本会显示在这里"
                  : "录音或导入的音频完成转录后，逐字稿会显示在这里"
              )
            } actions: {
              // 已完成但零段落：与桌面端一致提供重新转录补救（无归档录音时给出可读错误）。
              if meeting.status != .recording {
                Button("重新转录") {
                  showsRetranscribeConfirm = true
                }
                .buttonStyle(.borderedProminent)
                .tint(MeetingTheme.primary)
              }
            }
            .frame(minHeight: 260)
          }
        }
      }
      .scrollDismissesKeyboard(.interactively)
      .animation(ContentMotion.content, value: displayRows.map(\.id))
      // 实时文本更新时平滑滚动到最新的临时转写行。
      .onChange(of: recorder.liveParagraphs) { _, _ in
        guard let lastID = recorder.liveParagraphs.last?.id else { return }
        if reduceMotion {
          proxy.scrollTo(lastID, anchor: .bottom)
        } else {
          withAnimation(ContentMotion.content) {
            proxy.scrollTo(lastID, anchor: .bottom)
          }
        }
      }
      // 回放同步：当前片段变化时滚动跟随（歌词式）。
      .onChange(of: player.currentSegmentID) { _, currentID in
        guard isPlaybackSynced, player.isPlaying, let currentID else { return }
        if reduceMotion {
          proxy.scrollTo(currentID, anchor: .center)
        } else {
          withAnimation(ContentMotion.content) {
            proxy.scrollTo(currentID, anchor: .center)
          }
        }
      }
      // 播放位置推进时更新“当前片段”定位（含暂停后跳转）。
      .onChange(of: player.currentTime) { _, _ in
        guard isPlaybackSynced else { return }
        player.updateSync(with: meeting.orderedSegments)
      }
      .onChange(of: isPlaybackSynced) { _, active in
        if active {
          player.updateSync(with: meeting.orderedSegments)
        }
      }
      // 重新转录确认（文案与桌面端 ConfirmDialog 一致）：笔记与纪要保留，只换逐字稿。
      .alert("重新转录这场会议？", isPresented: $showsRetranscribeConfirm) {
        Button("重新转录", role: .destructive) {
          Task { await retranscribe() }
        }
        Button("取消", role: .cancel) {}
      } message: {
        Text("会清空当前逐字稿，从已归档的录音重新识别；你的笔记和已生成的纪要会保留。")
      }
      // 重新转录失败：给出可读原因（无归档录音/正在录音/识别失败）。
      .alert(
        "无法重新转录",
        isPresented: Binding(
          get: { retranscribeError != nil },
          set: { if !$0 { retranscribeError = nil } }
        )
      ) {
        Button("好", role: .cancel) { retranscribeError = nil }
      } message: {
        Text(retranscribeError ?? "")
      }
    }
  }

  /// 用已归档录音重跑整场转录；失败以可读错误弹窗展示，成功后转写就地整体更新。
  private func retranscribe() async {
    do {
      try await importCoordinator.retranscribe(
        meeting: meeting,
        preferences: preferences,
        modelContext: modelContext
      )
    } catch {
      retranscribeError = error.localizedDescription
    }
  }
}

/// 单条转录行：时间戳（回放时可点按跳转）、可改名的说话人菜单、可编辑文本
/// 与定稿状态图标；回放同步时当前片段整行歌词式高亮。
private struct TranscriptSegmentRow: View {
  /// 双向绑定的转录片段（就地编辑文本与说话人）。
  @Bindable var segment: TranscriptSegmentRecord
  /// 回放是否进行中（决定时间戳是否呈现可点按的主色态）。
  var playbackActive = false
  /// 是否为当前播放时间命中的片段（歌词式高亮）。
  var isCurrentSegment = false
  /// 点按时间戳跳转播放器。
  var onSeekTimestamp: () -> Void = {}

  /// 自定义说话人名的输入弹窗。
  @State private var showsCustomName = false
  @State private var customNameDraft = ""

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      timestampView
        .font(.caption.monospacedDigit())
        .foregroundStyle(
          playbackActive ? AnyShapeStyle(MeetingTheme.primary) : AnyShapeStyle(HierarchicalShapeStyle.tertiary)
        )
        .frame(width: 40, alignment: .leading)

      VStack(alignment: .leading, spacing: 6) {
        // 说话人菜单：点按改名（预设名单 + 自定义输入，与桌面端自由改名一致）。
        Menu {
          ForEach(["我", "Speaker 1", "Speaker 2", "刘婷", "周哲"], id: \.self) { name in
            Button(name) { segment.speaker = name }
          }
          Divider()
          Button("自定义…") {
            customNameDraft = presetNames.contains(segment.speaker) ? "" : segment.speaker
            showsCustomName = true
          }
        } label: {
          HStack(spacing: 4) {
            Text(segment.speaker)
              .font(.caption.weight(.semibold))
              .foregroundStyle(speakerColor)
            Image(systemName: "chevron.down")
              .font(.caption2)
              .foregroundStyle(.tertiary)
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("说话人 \(segment.speaker)，点按修改")

        TextField("转录内容", text: $segment.text, axis: .vertical)
          .font(.subheadline)
          .foregroundStyle(isCurrentSegment ? .primary : .secondary)
          .textFieldStyle(.plain)
      }

      // 定稿状态图标：定稿为对勾，未定稿为主题色省略号。
      Image(systemName: segment.isFinal ? "checkmark.circle" : "ellipsis.circle")
        .font(.caption)
        .foregroundStyle(
          segment.isFinal
            ? Color.secondary.opacity(0.45)
            : MeetingTheme.primary
        )
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    // 歌词式同步高亮：当前片段整行软主色衬底（Reduced Motion 保留该语义色）。
    .background {
      if isCurrentSegment {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(MeetingTheme.primary.opacity(0.10))
          .padding(.horizontal, 6)
      }
    }
    .animation(ContentMotion.quick, value: isCurrentSegment)
    // 自定义说话人名：输入非空名称即整段改名，空白取消。
    .alert("自定义说话人", isPresented: $showsCustomName) {
      TextField("称呼", text: $customNameDraft)
      Button("确定") {
        let name = customNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { segment.speaker = name }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("这个名字会应用到本场会议的这一段转录。")
    }
  }

  /// 预设说话人名单（自定义输入时用于判断是否清空草稿）。
  private var presetNames: [String] { ["我", "Speaker 1", "Speaker 2", "刘婷", "周哲"] }

  /// 时间戳：回放同步时可点按跳转，否则纯展示。
  @ViewBuilder
  private var timestampView: some View {
    if playbackActive {
      Button(action: onSeekTimestamp) {
        Text(MeetingFormatters.timestamp(segment.startTime))
      }
      .buttonStyle(.plain)
      .accessibilityLabel("跳转到 \(MeetingFormatters.timestamp(segment.startTime))")
    } else {
      Text(MeetingFormatters.timestamp(segment.startTime))
    }
  }

  /// 按说话人分配固定颜色（“我”为主色，示例说话人有专属色）。
  private var speakerColor: Color {
    switch segment.speaker {
    case "我": MeetingTheme.primary
    case "刘婷": MeetingTheme.speakerViolet
    case "周哲": MeetingTheme.warning
    default: .secondary
    }
  }
}

/// 录音中的临时转写行（软底色 + 进度指示，区别于定稿片段）。
private struct LiveTranscriptRow: View {
  let paragraph: NaturalTranscriptParagraph
  @State private var highlighted = false
  @State private var pulseID = UUID()

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Text(MeetingFormatters.timestamp(paragraph.startTime))
        .font(.caption.monospacedDigit())
        .foregroundStyle(.tertiary)
        .frame(width: 40, alignment: .leading)
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(paragraph.speaker)
            .font(.caption.weight(.semibold))
            .foregroundStyle(MeetingTheme.primary)
          Text("临时转写中")
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        Text(paragraph.text)
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .contentTransition(.opacity)
          .animation(ContentMotion.quick, value: paragraph.text)
      }
      Spacer()
      ProgressView()
        .controlSize(.small)
    }
    .padding(14)
    .background(MeetingTheme.primarySoft)
    .overlay {
      Rectangle()
        .fill(MeetingTheme.primary.opacity(0.08))
        .opacity(highlighted ? 1 : 0)
        .allowsHitTesting(false)
    }
    .onChange(of: paragraph.text) { oldValue, newValue in
      guard NaturalContentChangeClassifier.text(previous: oldValue, next: newValue) != .unchanged else { return }
      let token = UUID()
      pulseID = token
      withAnimation(ContentMotion.quick) { highlighted = true }
      Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(260))
        guard pulseID == token else { return }
        withAnimation(ContentMotion.content) { highlighted = false }
      }
    }
  }
}
