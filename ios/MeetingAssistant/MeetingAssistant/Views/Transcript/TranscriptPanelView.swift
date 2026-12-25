//
//  TranscriptPanelView.swift
//  MeetingAssistant
//
//  转写面板：实时/会后逐字稿、发言人段落、播放跟随与时间戳跳转；
//  会后整理：AI 校对（保留原稿可恢复）、查找替换（可撤销一次）、发言人管理、存疑片段筛选。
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
  /// 用户偏好（重新转录按当前转写路径重跑；AI 校对读取在线模型配置）。
  @Environment(AppPreferences.self) private var preferences
  /// 全局状态（结果 Toast 与「撤销」）。
  @Environment(AppState.self) private var appState
  /// SwiftData 上下文（重新转录结果落库）。
  @Environment(\.modelContext) private var modelContext
  /// 目标会议。
  let meeting: MeetingRecord
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 重新转录的应用内确认（与桌面端 ConfirmDialog 同一文案契约）。
  @State private var showsRetranscribeConfirm = false
  /// 重新转录失败的错误文案（alert 展示）。
  @State private var retranscribeError: String?

  // 查找替换
  @Namespace private var findNamespace
  @State private var isFinding = false
  @State private var findQuery = ""
  @State private var replaceText = ""
  @State private var showsReplace = false
  @State private var speakerFilter: String?
  @State private var currentMatch = 0
  @State private var showsReplaceAllConfirm = false

  // 筛选与发言人
  @State private var lowConfidenceOnly = false
  @State private var showsSpeakerManager = false
  @State private var renameAllSource: String?
  @State private var renameAllDraft = ""

  /// 预设说话人名单（行内菜单的快捷选项）。
  private static let presetSpeakers = ["我", "Speaker 1", "Speaker 2", "刘婷", "周哲"]

  /// 本会议是否处于回放同步态。
  private var isPlaybackSynced: Bool {
    player.attachedMeetingID == meeting.id && player.hasAudio
  }

  private var correctionProgress: TranscriptCorrectionCenter.Progress? {
    TranscriptCorrectionCenter.shared.progress(for: meeting.id)
  }

  private var motion: Animation { reduceMotion ? ContentMotion.quick : ContentMotion.morph }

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

  /// 查找命中：哪一段的第几处。
  private struct FindMatch: Equatable {
    let segmentID: UUID
    let occurrence: Int
  }

  /// 筛选后的定稿片段（存疑筛选 + 查找时的发言人筛选）；替换范围与之一致。
  private func filteredSegments(_ ordered: [TranscriptSegmentRecord]) -> [TranscriptSegmentRecord] {
    let speaker = isFinding ? speakerFilter : nil
    guard lowConfidenceOnly || speaker != nil else { return ordered }
    return ordered.filter { segment in
      (!lowConfidenceOnly || segment.isLowConfidence) && (speaker == nil || segment.speaker == speaker)
    }
  }

  private var filtersActive: Bool { lowConfidenceOnly || (isFinding && speakerFilter != nil) }

  /// 临时段与定稿段共用稳定 UUID；停止录音时同一行只切换状态，不整组重建。
  private func displayRows(ordered: [TranscriptSegmentRecord], visible: [TranscriptSegmentRecord]) -> [DisplayRow] {
    let stored = visible.map(DisplayRow.stored)
    guard !filtersActive, recorder.activeMeetingID == meeting.id else { return stored }
    let storedIDs = Set(ordered.map(\.id))
    return stored + recorder.liveParagraphs.filter { !storedIDs.contains($0.id) }.map(DisplayRow.live)
  }

  private func findMatches(in segments: [TranscriptSegmentRecord]) -> [FindMatch] {
    guard isFinding, !findQuery.isEmpty else { return [] }
    return segments.flatMap { segment in
      TranscriptFind.ranges(of: findQuery, in: segment.text).indices.map {
        FindMatch(segmentID: segment.id, occurrence: $0)
      }
    }
  }

  private var currentMatches: [FindMatch] {
    findMatches(in: filteredSegments(meeting.orderedSegments))
  }

  var body: some View {
    let ordered = meeting.orderedSegments
    let visible = filteredSegments(ordered)
    let rows = displayRows(ordered: ordered, visible: visible)
    let matches = findMatches(in: visible)
    let activeMatch = matches.isEmpty ? nil : matches[min(currentMatch, matches.count - 1)]
    let tallies = TranscriptEditing.speakerTallies(ordered)
    let liveSpeakers = recorder.activeMeetingID == meeting.id ? recorder.liveParagraphs.map(\.speaker) : []
    let speakerCount = Set(tallies.map(\.name) + liveSpeakers).count
    let segmentCount = displayRows(ordered: ordered, visible: ordered).count
    let lowCount = ordered.reduce(0) { $0 + ($1.isLowConfidence ? 1 : 0) }

    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
          Section {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
              Group {
                switch row {
                case .stored(let segment):
                  TranscriptSegmentRow(
                    segment: segment,
                    playbackActive: isPlaybackSynced && player.isPlaying,
                    isCurrentSegment: isPlaybackSynced && player.currentSegmentID == segment.id,
                    speakerChoices: speakerChoices(tallies),
                    highlightQuery: isFinding && !findQuery.isEmpty ? findQuery : nil,
                    currentOccurrence: activeMatch?.segmentID == segment.id ? activeMatch?.occurrence : nil,
                    onSeekTimestamp: { player.seek(to: segment.startTime) },
                    onEdited: { TranscriptEditing.markTranscriptEdited(meeting) },
                    onRenameAll: { beginRenameAll($0) },
                    onRestoreOriginal: { restoreOriginal(segment) }
                  )
                case .live(let paragraph):
                  LiveTranscriptRow(paragraph: paragraph)
                }
              }
              .id(row.id)
              .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
              if index < rows.count - 1 {
                Divider().padding(.leading, 54)
              }
            }

            if rows.isEmpty {
              if ordered.isEmpty {
                emptyState
              } else {
                ContentUnavailableView("没有符合条件的片段", systemImage: "line.3.horizontal.decrease.circle")
                  .frame(minHeight: 220)
              }
            }
          } header: {
            header(
              segmentCount: segmentCount,
              speakerCount: speakerCount,
              lowCount: lowCount,
              speakers: tallies.map(\.name),
              matches: matches,
              proxy: proxy
            )
          }
        }
      }
      .scrollDismissesKeyboard(.interactively)
      .animation(ContentMotion.content, value: rows.map(\.id))
      // 实时文本更新时平滑滚动到最新的临时转写行。
      .onChange(of: recorder.liveParagraphs) { _, _ in
        guard !filtersActive, let lastID = recorder.liveParagraphs.last?.id else { return }
        scroll(proxy, to: lastID, anchor: .bottom)
      }
      // 回放同步：当前片段变化时滚动跟随（歌词式）；查找中不抢用户的定位。
      .onChange(of: player.currentSegmentID) { _, currentID in
        guard isPlaybackSynced, player.isPlaying, !isFinding, let currentID else { return }
        scroll(proxy, to: currentID, anchor: .center)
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
      // 查找词或发言人筛选变化：回到第一处并滚动过去。
      .onChange(of: findQuery) { _, _ in
        currentMatch = 0
        if let first = currentMatches.first { scroll(proxy, to: first.segmentID, anchor: .center) }
      }
      .onChange(of: speakerFilter) { _, _ in
        currentMatch = 0
        if let first = currentMatches.first { scroll(proxy, to: first.segmentID, anchor: .center) }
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
      // 全部替换：先给出命中段数与处数，替换后可撤销一次。
      .alert("全部替换「\(findQuery)」？", isPresented: $showsReplaceAllConfirm) {
        Button("全部替换") { replaceAll() }
        Button("取消", role: .cancel) {}
      } message: {
        let preview = TranscriptEditing.replacePreview(needle: findQuery, in: visible)
        Text(
          "将在 \(preview.segments) 段中替换 \(preview.occurrences) 处为「\(replaceText.isEmpty ? "（空）" : replaceText)」，替换后可撤销一次。"
        )
      }
      // 改名全部：作用于该发言人的所有片段，可撤销。
      .alert(
        renameAllSource.map { "改名全部「\($0)」的片段" } ?? "",
        isPresented: Binding(
          get: { renameAllSource != nil },
          set: { if !$0 { renameAllSource = nil } }
        )
      ) {
        TextField("称呼", text: $renameAllDraft)
        Button("确定") { commitRenameAll() }
        Button("取消", role: .cancel) { renameAllSource = nil }
      } message: {
        if let source = renameAllSource {
          let count = tallies.first { $0.name == source }?.count ?? 0
          Text("\(count) 段会改用新名字。")
        }
      }
      .sheet(isPresented: $showsSpeakerManager) {
        SpeakerManagerView(meeting: meeting)
          .presentationDetents([.medium, .large])
      }
    }
  }

  // MARK: - 顶栏

  private func header(
    segmentCount: Int,
    speakerCount: Int,
    lowCount: Int,
    speakers: [String],
    matches: [FindMatch],
    proxy: ScrollViewProxy
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Label("实时转录", systemImage: "waveform")
            .font(.caption.weight(.semibold))
            .foregroundStyle(MeetingTheme.primary)
          Text("\(segmentCount) 段 · \(speakerCount) 位发言人")
            .font(.caption2.monospacedDigit())
            .foregroundStyle(.secondary)
            .contentTransition(.numericText())
        }
        Spacer(minLength: 8)
        if isPlaybackSynced {
          Label(
            player.rateLabel,
            systemImage: player.isPlaying ? "speaker.wave.2.fill" : "speaker.wave.1"
          )
          .font(.caption)
          .foregroundStyle(.secondary)
          .contentTransition(.numericText())
        }
        if lowCount > 0 || lowConfidenceOnly {
          lowConfidenceChip(count: lowCount)
        }
        if !isFinding && segmentCount > 0 {
          findButton
        }
        // 低频维护动作收进 ⋯ 菜单，不与主操作抢注意力（对齐桌面端会后 hero）。
        if meeting.status != .recording {
          moreMenu(hasSegments: !meeting.transcriptSegments.isEmpty)
        }
      }

      if let progress = correctionProgress {
        correctionStrip(progress)
          .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
      }

      if isFinding {
        TranscriptFindBar(
          query: $findQuery,
          replacement: $replaceText,
          showsReplace: $showsReplace,
          speakerFilter: $speakerFilter,
          speakers: speakers,
          matchCount: matches.count,
          currentIndex: matches.isEmpty ? 0 : min(currentMatch, matches.count - 1),
          morphNamespace: reduceMotion ? nil : findNamespace,
          onPrevious: { step(-1, proxy: proxy) },
          onNext: { step(1, proxy: proxy) },
          onReplace: { replaceCurrent(proxy: proxy) },
          onReplaceAll: { showsReplaceAllConfirm = true },
          onDone: closeFind
        )
        .transition(.opacity)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .background(.bar)
    .animation(motion, value: correctionProgress == nil)
  }

  private func lowConfidenceChip(count: Int) -> some View {
    Button {
      withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.content) {
        lowConfidenceOnly.toggle()
      }
    } label: {
      Label("存疑 \(count)", systemImage: "exclamationmark.triangle")
        .font(.caption.weight(.medium).monospacedDigit())
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .foregroundStyle(lowConfidenceOnly ? Color.white : MeetingTheme.warning)
        .background(
          Capsule().fill(lowConfidenceOnly ? MeetingTheme.warning : MeetingTheme.warning.opacity(0.12))
        )
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("只看存疑片段，共 \(count) 段")
    .accessibilityAddTraits(lowConfidenceOnly ? .isSelected : [])
  }

  /// 放大镜按钮：点按后形变展开为查找框。
  private var findButton: some View {
    Button(action: openFind) {
      Image(systemName: "magnifyingglass")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .frame(width: 32, height: 28)
        .background {
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(Color(.tertiarySystemFill))
            .findMorph(namespace: reduceMotion ? nil : findNamespace)
        }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("查找与替换")
  }

  private func moreMenu(hasSegments: Bool) -> some View {
    let correcting = correctionProgress != nil
    return Menu {
      if TranscriptCorrectionService.isConfigured(preferences) {
        Button(action: startCorrection) {
          Label("AI 校对", systemImage: "wand.and.sparkles")
        }
        .disabled(correcting || !hasSegments)
      }
      Button {
        showsSpeakerManager = true
      } label: {
        Label("发言人管理", systemImage: "person.2")
      }
      .disabled(!hasSegments)
      Divider()
      Button {
        showsRetranscribeConfirm = true
      } label: {
        Label("重新转录", systemImage: "arrow.clockwise")
      }
      .disabled(correcting)
    } label: {
      Image(systemName: "ellipsis.circle")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .frame(width: 26, height: 22)
    }
    .accessibilityLabel("更多转写操作")
  }

  private func correctionStrip(_ progress: TranscriptCorrectionCenter.Progress) -> some View {
    HStack(spacing: 10) {
      Image(systemName: "wand.and.sparkles")
        .font(.caption)
        .foregroundStyle(MeetingTheme.primary)
        .symbolEffect(.pulse, isActive: !reduceMotion)
        .accessibilityHidden(true)
      if progress.total > 0 {
        ProgressView(value: Double(progress.current), total: Double(progress.total))
          .tint(MeetingTheme.primary)
          .animation(ContentMotion.content, value: progress.current)
        Text("第 \(progress.current)/\(progress.total) 批")
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
          .contentTransition(.numericText())
          .fixedSize()
      } else {
        ProgressView()
          .controlSize(.small)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      Button {
        TranscriptCorrectionCenter.shared.cancel(meeting.id)
      } label: {
        Image(systemName: "xmark.circle.fill")
          .font(.subheadline)
          .foregroundStyle(.secondary)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("停止 AI 校对")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(Capsule().fill(MeetingTheme.primarySoft))
    .accessibilityElement(children: .contain)
    .accessibilityLabel("AI 校对进行中")
  }

  /// 这场会议正在录音、但转写用不了的原因。
  private var liveIssue: SpeechIssue? {
    recorder.activeMeetingID == meeting.id ? recorder.transcriptionIssue : nil
  }

  @ViewBuilder
  private var emptyState: some View {
    // 空状态：既无定稿片段也无实时文本；文案随会议状态变化。
    ContentUnavailableView {
      Label(
        meeting.status == .recording ? (liveIssue == nil ? "等待转录" : "转写中断") : "暂无转录文本",
        systemImage: "waveform"
      )
    } description: {
      Text(
        meeting.status == .recording
          ? liveIssue?.liveMessage ?? "开始录音后，临时文本会显示在这里"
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

  // MARK: - 查找替换

  private func openFind() {
    withAnimation(motion) { isFinding = true }
  }

  private func closeFind() {
    withAnimation(motion) {
      isFinding = false
      showsReplace = false
      speakerFilter = nil
      findQuery = ""
      currentMatch = 0
    }
  }

  private func scroll(_ proxy: ScrollViewProxy, to id: UUID, anchor: UnitPoint) {
    if reduceMotion {
      proxy.scrollTo(id, anchor: anchor)
    } else {
      withAnimation(ContentMotion.content) { proxy.scrollTo(id, anchor: anchor) }
    }
  }

  private func step(_ delta: Int, proxy: ScrollViewProxy) {
    let matches = currentMatches
    guard !matches.isEmpty else { return }
    let base = min(currentMatch, matches.count - 1)
    currentMatch = (base + delta + matches.count) % matches.count
    scroll(proxy, to: matches[currentMatch].segmentID, anchor: .center)
  }

  /// 替换当前命中，然后停在下一处。
  private func replaceCurrent(proxy: ScrollViewProxy) {
    let matches = currentMatches
    guard !matches.isEmpty else { return }
    let index = min(currentMatch, matches.count - 1)
    let match = matches[index]
    guard let segment = meeting.transcriptSegments.first(where: { $0.id == match.segmentID }) else { return }
    let snapshot = TranscriptEditing.replace(
      needle: findQuery, with: replaceText, occurrence: match.occurrence, in: segment)
    guard !snapshot.isEmpty else { return }
    TranscriptEditing.markTranscriptEdited(meeting)
    let remaining = currentMatches
    guard !remaining.isEmpty else {
      currentMatch = 0
      return
    }
    // 替换内容本身含查找词时跳过它，避免原地打转。
    let skip = TranscriptFind.count(of: findQuery, in: replaceText)
    currentMatch = (index + skip) % remaining.count
    scroll(proxy, to: remaining[currentMatch].segmentID, anchor: .center)
  }

  private func replaceAll() {
    let snapshot = TranscriptEditing.replaceAll(
      needle: findQuery,
      with: replaceText,
      in: filteredSegments(meeting.orderedSegments)
    )
    guard !snapshot.isEmpty else { return }
    TranscriptEditing.markTranscriptEdited(meeting)
    try? modelContext.save()
    currentMatch = 0
    let meeting = meeting
    let appState = appState
    appState.showToast("已替换 \(snapshot.occurrences) 处", actionTitle: "撤销") {
      Self.undo(snapshot, meeting: meeting, appState: appState)
    }
  }

  /// 撤销一次批量改动并给出结果提示（之后又被改过的段落不回滚）。
  private static func undo(_ snapshot: TextUndoSnapshot, meeting: MeetingRecord, appState: AppState) {
    let outcome = TranscriptEditing.undo(snapshot, in: meeting.orderedSegments)
    if outcome.restored > 0 {
      TranscriptEditing.markTranscriptEdited(meeting)
      try? meeting.modelContext?.save()
    }
    if outcome.skipped > 0 {
      appState.showToast("已撤销 \(outcome.restored) 段；\(outcome.skipped) 段之后又改过，未回滚", tone: .warning)
    } else {
      appState.showToast("已撤销")
    }
  }

  // MARK: - 发言人

  /// 行内菜单的发言人选项：本场已有发言人在前，预设名单补在后。
  private func speakerChoices(_ tallies: [SpeakerTally]) -> [String] {
    var seen = Set<String>()
    return (tallies.map(\.name) + Self.presetSpeakers).filter { seen.insert($0).inserted }
  }

  private func beginRenameAll(_ source: String) {
    renameAllDraft = source
    renameAllSource = source
  }

  private func commitRenameAll() {
    guard let source = renameAllSource else { return }
    renameAllSource = nil
    let target = renameAllDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    let changed = TranscriptEditing.reassignSpeaker(from: source, to: target, in: meeting.orderedSegments)
    guard !changed.isEmpty else { return }
    TranscriptEditing.markTranscriptEdited(meeting)
    try? modelContext.save()
    let meeting = meeting
    let appState = appState
    appState.showToast("已把 \(changed.count) 段改为「\(target)」", actionTitle: "撤销") {
      TranscriptEditing.undoReassign(ids: changed, from: source, to: target, in: meeting.orderedSegments)
      TranscriptEditing.markTranscriptEdited(meeting)
      try? meeting.modelContext?.save()
    }
  }

  // MARK: - AI 校对

  private func startCorrection() {
    let meeting = meeting
    let appState = appState
    TranscriptCorrectionCenter.shared.start(meeting: meeting, preferences: preferences) { result in
      switch result {
      case .success(let value):
        let outcome = value.outcome
        if value.undo.isEmpty {
          appState.showToast(
            outcome.message,
            tone: outcome.rejected > 0 || outcome.failedBatches > 0 ? .warning : .info
          )
        } else {
          appState.showToast(outcome.message, actionTitle: "撤销") {
            Self.undo(value.undo, meeting: meeting, appState: appState)
          }
        }
      case .failure(let error):
        if TranscriptCorrectionCenter.isCancellation(error) {
          appState.showToast("已停止 AI 校对，未作修改")
        } else {
          appState.showToast(error.localizedDescription, tone: .warning)
        }
      }
    }
  }

  private func restoreOriginal(_ segment: TranscriptSegmentRecord) {
    guard let snapshot = TranscriptEditing.restoreOriginal(segment) else { return }
    TranscriptEditing.markTranscriptEdited(meeting)
    try? modelContext.save()
    let meeting = meeting
    let appState = appState
    appState.showToast("已恢复原稿", actionTitle: "撤销") {
      Self.undo(snapshot, meeting: meeting, appState: appState)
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
/// 会后标记：「已校对」胶囊可就地展开为原稿对照，「可能不准」点按直接进入编辑。
private struct TranscriptSegmentRow: View {
  /// 双向绑定的转录片段（就地编辑文本与说话人）。
  @Bindable var segment: TranscriptSegmentRecord
  /// 回放是否进行中（决定时间戳是否呈现可点按的主色态）。
  var playbackActive = false
  /// 是否为当前播放时间命中的片段（歌词式高亮）。
  var isCurrentSegment = false
  /// 行内菜单的发言人选项。
  var speakerChoices: [String] = []
  /// 查找词（查找中且非空时用于高亮）。
  var highlightQuery: String?
  /// 当前命中落在本段的第几处。
  var currentOccurrence: Int?
  /// 点按时间戳跳转播放器。
  var onSeekTimestamp: () -> Void = {}
  /// 文本或发言人被改动。
  var onEdited: () -> Void = {}
  /// 改名该发言人的全部片段。
  var onRenameAll: (String) -> Void = { _ in }
  /// 恢复原稿。
  var onRestoreOriginal: () -> Void = {}

  /// 自定义说话人名的输入弹窗。
  @State private var showsCustomName = false
  @State private var customNameDraft = ""
  /// 「已校对」胶囊是否展开为原稿对照。
  @State private var showsOriginal = false
  /// 查找高亮态下点按正文切回可编辑输入框。
  @State private var editingOverride = false
  @FocusState private var textFocused: Bool
  @Namespace private var originNamespace
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var morph: Animation { reduceMotion ? ContentMotion.quick : ContentMotion.morph }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      timestampView
        .font(.caption.monospacedDigit())
        .foregroundStyle(
          playbackActive ? AnyShapeStyle(MeetingTheme.primary) : AnyShapeStyle(HierarchicalShapeStyle.tertiary)
        )
        .frame(width: 40, alignment: .leading)

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          speakerMenu
          Spacer(minLength: 6)
          if segment.isLowConfidence {
            lowConfidenceChip
          }
          if segment.isCorrected, segment.rawText != nil, !showsOriginal {
            correctedPill
          }
        }

        textContent

        if showsOriginal, let raw = segment.rawText {
          originalPanel(raw)
        }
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
    .onChange(of: editingOverride) { _, editing in
      if editing { textFocused = true }
    }
    .onChange(of: textFocused) { _, focused in
      if !focused { editingOverride = false }
    }
    .onChange(of: segment.isCorrected) { _, corrected in
      if !corrected { showsOriginal = false }
    }
    // 自定义说话人名：输入非空名称即整段改名，空白取消。
    .alert("自定义说话人", isPresented: $showsCustomName) {
      TextField("称呼", text: $customNameDraft)
      Button("确定") {
        let name = customNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { setSpeaker(name) }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("这个名字会应用到本场会议的这一段转录。")
    }
  }

  // MARK: 说话人

  /// 说话人菜单：点按改名（已有发言人 + 预设名单 + 自定义输入），或改名该发言人的全部片段。
  private var speakerMenu: some View {
    Menu {
      ForEach(speakerChoices, id: \.self) { name in
        Button {
          setSpeaker(name)
        } label: {
          if name == segment.speaker {
            Label(name, systemImage: "checkmark")
          } else {
            Text(name)
          }
        }
      }
      Divider()
      Button("自定义…") {
        customNameDraft = speakerChoices.contains(segment.speaker) ? "" : segment.speaker
        showsCustomName = true
      }
      Button {
        onRenameAll(segment.speaker)
      } label: {
        Label("改名全部「\(segment.speaker)」的片段…", systemImage: "person.2")
      }
    } label: {
      HStack(spacing: 4) {
        Text(segment.speaker)
          .font(.caption.weight(.semibold))
          .foregroundStyle(SpeakerPalette.color(for: segment.speaker))
        Image(systemName: "chevron.down")
          .font(.caption2)
          .foregroundStyle(.tertiary)
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel("说话人 \(segment.speaker)，点按修改")
  }

  private func setSpeaker(_ name: String) {
    guard name != segment.speaker else { return }
    segment.speaker = name
    onEdited()
  }

  // MARK: 正文

  private var textBinding: Binding<String> {
    Binding(
      get: { segment.text },
      set: { newValue in
        guard newValue != segment.text else { return }
        segment.text = newValue
        onEdited()
      }
    )
  }

  @ViewBuilder
  private var textContent: some View {
    if let query = highlightQuery, !editingOverride, !TranscriptFind.ranges(of: query, in: segment.text).isEmpty {
      // 查找高亮态：只读富文本，点按回到编辑。
      Text(highlighted(query))
        .font(.subheadline)
        .foregroundStyle(isCurrentSegment || currentOccurrence != nil ? .primary : .secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { editingOverride = true }
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: "编辑") { editingOverride = true }
    } else {
      TextField("转录内容", text: textBinding, axis: .vertical)
        .font(.subheadline)
        .foregroundStyle(isCurrentSegment ? .primary : .secondary)
        .textFieldStyle(.plain)
        .focused($textFocused)
    }
  }

  /// 命中处底色标记；当前命中用主色加深。
  private func highlighted(_ query: String) -> AttributedString {
    var attributed = AttributedString(segment.text)
    let ranges = TranscriptFind.ranges(of: query, in: segment.text)
    for (index, range) in ranges.enumerated() {
      guard
        let lower = AttributedString.Index(range.lowerBound, within: attributed),
        let upper = AttributedString.Index(range.upperBound, within: attributed)
      else { continue }
      let isCurrent = index == currentOccurrence
      let mark: Color = isCurrent ? MeetingTheme.primary.opacity(0.32) : MeetingTheme.warning.opacity(0.22)
      attributed[lower..<upper].backgroundColor = mark
      if isCurrent {
        let ink: Color = .primary
        attributed[lower..<upper].foregroundColor = ink
      }
    }
    return attributed
  }

  // MARK: 标记

  private var lowConfidenceChip: some View {
    Button {
      editingOverride = true
      textFocused = true
    } label: {
      Label("可能不准", systemImage: "exclamationmark.triangle")
        .font(.caption2.weight(.medium))
        .foregroundStyle(MeetingTheme.warning)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Capsule().fill(MeetingTheme.warning.opacity(0.12)))
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("可能不准，点按编辑")
  }

  /// 「已校对」胶囊：与原稿面板共享同一块底板，点按后就地形变展开。
  private var correctedPill: some View {
    Button {
      withAnimation(morph) { showsOriginal = true }
    } label: {
      Label("已校对", systemImage: "checkmark.seal.fill")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(MeetingTheme.success)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background {
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(MeetingTheme.success.opacity(0.10))
            .originMorph(namespace: reduceMotion ? nil : originNamespace)
        }
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("已校对，查看原稿")
    .transition(.opacity)
  }

  private func originalPanel(_ raw: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Button {
          withAnimation(morph) { showsOriginal = false }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "checkmark.seal.fill")
            Text("原稿")
            Image(systemName: "chevron.up")
              .font(.system(size: 9, weight: .bold))
          }
          .font(.caption2.weight(.semibold))
          .foregroundStyle(MeetingTheme.success)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("收起原稿")
        Spacer(minLength: 8)
        Button {
          withAnimation(morph) {
            showsOriginal = false
            onRestoreOriginal()
          }
        } label: {
          Label("恢复原稿", systemImage: "arrow.uturn.backward")
            .font(.caption.weight(.semibold))
        }
        .buttonStyle(.borderless)
        .tint(MeetingTheme.primary)
      }
      Text(raw)
        .font(.footnote)
        .foregroundStyle(.secondary)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .fill(MeetingTheme.success.opacity(0.10))
        .originMorph(namespace: reduceMotion ? nil : originNamespace)
    }
    .transition(.opacity)
  }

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
}

private extension View {
  /// 「已校对」胶囊 ↔ 原稿面板共享底板；减弱动态效果时只淡入淡出。
  @ViewBuilder
  func originMorph(namespace: Namespace.ID?) -> some View {
    if let namespace {
      matchedGeometryEffect(id: "segment-origin", in: namespace)
    } else {
      self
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
