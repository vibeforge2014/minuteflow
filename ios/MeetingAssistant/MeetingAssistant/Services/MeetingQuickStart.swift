//
//  MeetingQuickStart.swift
//  MeetingAssistant
//
//  零填写快速开会与录音会话收放：所有「新建会议」「开始/继续录音」「停止」入口共用。
//  - 快速开会固定「线下会议」麦克风模式，创建后立即录音转录；
//  - 已有内容的会议（会后整理/录音已中断）再次录音即「继续录音」：新段落接在已有
//    录音之后（时间轴平移），时长累加，停止后把新录音拼接到原音频后面；
//  - 停止只固化音频与转录并给出「继续录音」一键撤销，最终纪要由用户主动生成。
//  所属层：服务层（SwiftData 落盘 + 录音协调，无 UI）。
//

import AVFoundation
import SwiftData
import SwiftUI

// MARK: - 缺口补转落盘

/// 识别缺口补转的落盘出口：录音启动方（RecorderBar 与快速开会入口）共用。
/// 段落按时间序并入会议转录并保存 SwiftData；静默进行，失败不拖累录音。
@MainActor
enum TranscriptGapBackfill {
  static func append(
    _ paragraphs: [NaturalTranscriptParagraph],
    to meeting: MeetingRecord,
    in context: ModelContext
  ) {
    let fresh = paragraphs.filter {
      !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    guard !fresh.isEmpty else { return }
    withAnimation(ContentMotion.quick) {
      for paragraph in fresh {
        meeting.transcriptSegments.append(
          TranscriptSegmentRecord(
            id: paragraph.id,
            startTime: paragraph.startTime,
            endTime: paragraph.endTime,
            speaker: paragraph.speaker,
            text: paragraph.text,
            isFinal: true,
            confidence: paragraph.confidence,
            meeting: meeting
          )
        )
      }
      // 补转段落的时间可能早于已有段（缺口在录音中段），按时间轴重排保持阅读顺序。
      meeting.transcriptSegments.sort { $0.startTime < $1.startTime }
    }
    meeting.updatedAt = .now
    try? context.save()
  }
}

// MARK: - 快速开会

enum MeetingQuickStart {
  /// 快速会议默认标题：快速会议 M月d日 HH:mm（月日不补零，时分补零，与桌面端一致）。
  static func title(at date: Date = .now) -> String {
    let parts = Calendar.current.dateComponents([.month, .day, .hour, .minute], from: date)
    func two(_ value: Int?) -> String {
      let text = String(value ?? 0)
      return text.count < 2 ? "0\(text)" : text
    }
    return "快速会议 \(parts.month ?? 1)月\(parts.day ?? 1)日 \(two(parts.hour)):\(two(parts.minute))"
  }

  /// 创建零填写会议并立即启动录音转录；返回会议供调用方导航。
  /// 模式固定「线下会议」、参与者「我」；启动失败时会议保留为草稿，错误交给调用方展示。
  /// - 副作用：插入 SwiftData 并多次保存；更新 appState.selectedMeetingID；
  ///   启动 AVAudioEngine/Speech 会话（可能触发权限弹窗）。
  @MainActor
  static func createAndStartRecording(
    in context: ModelContext,
    appState: AppState,
    recorder: RecordingCoordinator,
    preferences: AppPreferences
  ) async throws -> MeetingRecord {
    let meeting = MeetingRecord(
      title: title(),
      startedAt: .now,
      meetingMode: "线下会议",
      participantsText: "我"
    )
    context.insert(meeting)
    try? context.save()
    try await startRecording(
      meeting,
      in: context,
      appState: appState,
      recorder: recorder,
      preferences: preferences
    )
    return meeting
  }

  /// 在一场已存在的会议上开始录音：选中该会议、带上会议热词启动识别并标记「会议进行中」。
  /// 会议已有录音/转录（会后整理、录音已中断）时自动按「继续录音」追加：新段落从已有
  /// 录音末尾起算，停止后新录音拼接到原音频之后。
  /// - 副作用：更新 appState.selectedMeetingID；启动 AVAudioEngine/Speech 会话
  ///   （可能触发权限弹窗）；修改会议状态并保存 SwiftData。
  @MainActor
  static func startRecording(
    _ meeting: MeetingRecord,
    in context: ModelContext,
    appState: AppState,
    recorder: RecordingCoordinator,
    preferences: AppPreferences
  ) async throws {
    try await MeetingRecordingSession.start(
      meeting,
      in: context,
      appState: appState,
      recorder: recorder,
      preferences: preferences
    )
  }
}

// MARK: - 继续录音的时间轴

/// 继续录音的纯逻辑（便于单测）：新一段录音在会议时间轴上的起点。
enum RecordingContinuation {
  /// 起点取「已有音频时长（缺失时退回会议时长）」与「已有转录末尾」中的较大者：
  /// 新段落绝不会插到旧段落中间，拼接音频时不足的部分以静音补齐，回放与转录对齐。
  static func timelineOffset(
    audioDuration: TimeInterval?,
    meetingDuration: TimeInterval,
    lastSegmentEnd: TimeInterval?
  ) -> TimeInterval {
    let base = audioDuration.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? max(0, meetingDuration)
    return max(base, lastSegmentEnd ?? 0)
  }

  /// 停止时是否需要把本段录音拼到已有音频之后（而不是直接作为会议音频）。
  static func needsMerge(timelineOffset: TimeInterval, hasExistingAudio: Bool) -> Bool {
    hasExistingAudio || timelineOffset > 0.05
  }
}

// MARK: - 录音会话收放

/// 录音会话的开始/停止/继续：RecorderBar、录音浮条（RecordingDock）、快速开会与
/// 停止后的「继续录音」Toast 共用，保证无论从哪里停，落盘与合并逻辑都相同。
@MainActor
enum MeetingRecordingSession {
  /// 停止后仍在进行的音频拼接（按会议）；继续录音前要等它完成，时间轴才以合并后音频为准。
  private static var pendingMerges: [UUID: Task<Void, Never>] = [:]

  /// 开始（或继续）录音。详见 `MeetingQuickStart.startRecording`。
  static func start(
    _ meeting: MeetingRecord,
    in context: ModelContext,
    appState: AppState,
    recorder: RecordingCoordinator,
    preferences: AppPreferences
  ) async throws {
    guard !recorder.isRecording else { return }
    await pendingMerges[meeting.id]?.value
    let offset = await continuationOffset(for: meeting)
    let hotwords = HotwordLibrary.hotwords(for: meeting, preferences: preferences).terms
    appState.selectedMeetingID = meeting.id
    try await recorder.start(
      meetingID: meeting.id,
      language: preferences.language,
      summaryInterval: preferences.summaryIntervalSeconds,
      contextualStrings: Array(hotwords.prefix(100)),
      timelineOffset: offset,
      onGapBackfill: { paragraphs in
        guard !meeting.isDeleted else { return }
        TranscriptGapBackfill.append(paragraphs, to: meeting, in: context)
      }
    )
    // 新会议从此刻开始计时；继续录音保留原开始时间。
    if offset == 0, meeting.transcriptSegments.isEmpty {
      meeting.startedAt = .now
    }
    meeting.status = .recording
    meeting.updatedAt = .now
    try? context.save()
  }

  /// 停止录音：固化自然段落（含置信度）、累加时长、保存会议，并给出「继续录音」。
  /// 继续录音的会议在后台把新录音拼到原音频之后；拼接失败保留原音频并提示。
  /// - 副作用：结束音频/识别会话；追加 TranscriptSegmentRecord 并保存 SwiftData；
  ///   可能在 Recordings 目录写出合并后的 M4A、删除被合并的旧录音；弹出 Toast。
  static func stop(
    _ meeting: MeetingRecord,
    in context: ModelContext,
    appState: AppState,
    recorder: RecordingCoordinator,
    preferences: AppPreferences,
    player: MeetingPlayer?
  ) async {
    guard recorder.isRecording, recorder.activeMeetingID == meeting.id else { return }
    // 先快照时长/音频；协调器会短暂等待 Speech 最后一份定稿再返回自然段落。
    let elapsed = TimeInterval(recorder.elapsedSeconds)
    let offset = recorder.timelineOffset
    let segmentURL = recorder.audioURL
    let previousFilename = meeting.audioFilename
    let paragraphs = await recorder.stop()

    withAnimation(ContentMotion.content) {
      for paragraph in paragraphs
      where !paragraph.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        meeting.transcriptSegments.append(
          TranscriptSegmentRecord(
            id: paragraph.id,
            startTime: paragraph.startTime,
            endTime: paragraph.endTime,
            speaker: paragraph.speaker,
            text: paragraph.text,
            isFinal: true,
            confidence: paragraph.confidence,
            meeting: meeting
          )
        )
      }
    }
    meeting.duration = offset + elapsed
    let existingAudio = previousFilename.flatMap(MeetingPlayer.resolvableAudioURL(forFilename:))
    if let segmentURL,
      RecordingContinuation.needsMerge(timelineOffset: offset, hasExistingAudio: existingAudio != nil)
    {
      scheduleMerge(
        meeting: meeting,
        base: existingAudio,
        baseTimeline: offset,
        segment: segmentURL,
        context: context,
        appState: appState,
        recorder: recorder,
        player: player
      )
    } else if let segmentURL {
      meeting.audioFilename = segmentURL.lastPathComponent
    }
    meeting.status = .completed
    meeting.updatedAt = .now
    try? context.save()
    recorder.clearCompletedSession()
    refreshPlayer(player, for: meeting, appState: appState)
    // 转写一停，纪要接力：配置了 AI 总结时自动整理最终纪要（与桌面端、导入流程一致）。
    if FinalSummaryCenter.shouldStart(for: meeting, preferences: preferences) {
      FinalSummaryCenter.shared.start(
        meeting: meeting, context: context, preferences: preferences, appState: appState
      )
    }

    // 停止是单步操作：给出一键「继续录音」，内容已保存，继续录音无缝追加（与桌面端一致）。
    appState.showToast("录音已结束，内容已保存。", actionTitle: "继续录音") {
      Task { @MainActor in
        do {
          try await start(
            meeting,
            in: context,
            appState: appState,
            recorder: recorder,
            preferences: preferences
          )
        } catch {
          appState.showToast(error.localizedDescription, tone: .warning)
        }
      }
    }
  }

  // MARK: - 私有

  /// 继续录音的时间轴起点：以已有音频实际时长为准（回放对齐），缺失时退回会议时长。
  private static func continuationOffset(for meeting: MeetingRecord) async -> TimeInterval {
    let lastEnd = meeting.transcriptSegments.map(\.endTime).max()
    var audioDuration: TimeInterval?
    if let filename = meeting.audioFilename,
      let url = MeetingPlayer.resolvableAudioURL(forFilename: filename)
    {
      audioDuration = await RecordingAudioMerger.duration(of: url)
    }
    return RecordingContinuation.timelineOffset(
      audioDuration: audioDuration,
      meetingDuration: meeting.duration,
      lastSegmentEnd: lastEnd
    )
  }

  /// 后台把本段录音拼到原音频之后（原音频缺失时用静音补齐到时间轴起点）。
  private static func scheduleMerge(
    meeting: MeetingRecord,
    base: URL?,
    baseTimeline: TimeInterval,
    segment: URL,
    context: ModelContext,
    appState: AppState,
    recorder: RecordingCoordinator,
    player: MeetingPlayer?
  ) {
    let meetingID = meeting.id
    let previous = pendingMerges[meetingID]
    let task = Task { @MainActor in
      await previous?.value
      defer { pendingMerges[meetingID] = nil }
      guard let output = RecordingAudioMerger.mergedOutputURL(meetingID: meetingID) else {
        handleMergeFailure(meeting: meeting, base: base, segment: segment, context: context, appState: appState)
        return
      }
      do {
        try await RecordingAudioMerger.merge(
          base: base,
          baseTimeline: baseTimeline,
          appending: segment,
          to: output
        )
        meeting.audioFilename = output.lastPathComponent
        meeting.updatedAt = .now
        try? context.save()
        // 合并成品已校验可读：清理被合并的旧录音（只动 Recordings，导入的原件不碰）
        // 与本段 CAF（等缺口补转用完再删）。
        if let base, RecordingAudioMerger.isInRecordingsDirectory(base), base != output {
          try? FileManager.default.removeItem(at: base)
        }
        recorder.discardSegmentFileAfterBackfill(segment)
        refreshPlayer(player, for: meeting, appState: appState)
      } catch {
        // 原音频本身不可读（如被系统终止时未写完的 CAF）：按“没有原音频”处理，
        // 至少把本段录音挂上，不让新录音成为孤儿文件。
        var readableBase = base
        if let base, await RecordingAudioMerger.duration(of: base) == nil {
          readableBase = nil
        }
        handleMergeFailure(
          meeting: meeting,
          base: readableBase,
          segment: segment,
          context: context,
          appState: appState
        )
      }
    }
    pendingMerges[meetingID] = task
  }

  /// 拼接失败：有原音频就保留原音频并提示；原音频本就缺失时退回只挂本段录音。
  private static func handleMergeFailure(
    meeting: MeetingRecord,
    base: URL?,
    segment: URL,
    context: ModelContext,
    appState: AppState
  ) {
    if base == nil {
      meeting.audioFilename = segment.lastPathComponent
      meeting.updatedAt = .now
      try? context.save()
    } else {
      appState.showToast(
        "转录已保存，但新录音未能接到原音频之后，回放仍为原录音。",
        tone: .warning
      )
    }
  }

  /// 音频文件变化后刷新回放：只在播放器正挂着本会议、或用户正看着本会议时重新挂载。
  private static func refreshPlayer(
    _ player: MeetingPlayer?,
    for meeting: MeetingRecord,
    appState: AppState
  ) {
    guard let player else { return }
    let attached = player.attachedMeetingID
    guard attached == meeting.id || (attached == nil && appState.selectedMeetingID == meeting.id)
    else { return }
    player.reload(meeting: meeting)
  }
}

// MARK: - 音频拼接

/// 继续录音的音频拼接：AVMutableComposition 顺序拼接后导出 M4A（AAC）。
enum RecordingAudioMerger {
  enum MergeError: Error {
    case missingAudioTrack
    case exportUnavailable
    case invalidOutput
  }

  /// 读取音频时长（秒）；不可读时返回 nil。
  nonisolated static func duration(of url: URL) async -> TimeInterval? {
    guard let time = try? await AVURLAsset(url: url).load(.duration) else { return nil }
    let seconds = time.seconds
    return seconds.isFinite && seconds > 0 ? seconds : nil
  }

  /// 拼接：原音频（可无）→ 不足 baseTimeline 的部分补静音 → 本段录音，导出到 output。
  nonisolated static func merge(
    base: URL?,
    baseTimeline: TimeInterval,
    appending segment: URL,
    to output: URL
  ) async throws {
    let composition = AVMutableComposition()
    guard
      let track = composition.addMutableTrack(
        withMediaType: .audio,
        preferredTrackID: kCMPersistentTrackID_Invalid
      )
    else { throw MergeError.missingAudioTrack }

    var cursor = CMTime.zero
    if let base {
      let asset = AVURLAsset(url: base)
      guard let source = try await asset.loadTracks(withMediaType: .audio).first else {
        throw MergeError.missingAudioTrack
      }
      let range = try await source.load(.timeRange)
      try track.insertTimeRange(range, of: source, at: .zero)
      cursor = range.duration
    }
    let target = CMTime(seconds: baseTimeline, preferredTimescale: 600)
    if (target - cursor).seconds > 0.05 {
      track.insertEmptyTimeRange(CMTimeRange(start: cursor, end: target))
      cursor = target
    }
    let segmentAsset = AVURLAsset(url: segment)
    guard let segmentTrack = try await segmentAsset.loadTracks(withMediaType: .audio).first else {
      throw MergeError.missingAudioTrack
    }
    let segmentRange = try await segmentTrack.load(.timeRange)
    try track.insertTimeRange(segmentRange, of: segmentTrack, at: cursor)
    let expected = (cursor + segmentRange.duration).seconds

    try? FileManager.default.removeItem(at: output)
    guard
      let export = AVAssetExportSession(
        asset: composition,
        presetName: AVAssetExportPresetAppleM4A
      )
    else { throw MergeError.exportUnavailable }
    do {
      try await export.export(to: output, as: .m4a)
    } catch {
      try? FileManager.default.removeItem(at: output)
      throw error
    }
    // 成品必须可读且时长与预期相符，才允许替换会议音频、删除旧文件。
    guard let actual = await duration(of: output), actual >= expected - 1.5 else {
      try? FileManager.default.removeItem(at: output)
      throw MergeError.invalidOutput
    }
  }

  /// 合并成品路径：Recordings/<会议ID>-<时间戳>.m4a。
  nonisolated static func mergedOutputURL(meetingID: UUID) -> URL? {
    guard let directory = recordingsDirectory() else { return nil }
    return directory.appendingPathComponent(
      "\(meetingID.uuidString)-\(Int(Date().timeIntervalSince1970))-merged.m4a"
    )
  }

  /// 文件是否位于 Recordings 目录（只清理自己录制的文件）。
  nonisolated static func isInRecordingsDirectory(_ url: URL) -> Bool {
    guard let directory = recordingsDirectory() else { return false }
    return url.deletingLastPathComponent().standardizedFileURL.path
      == directory.standardizedFileURL.path
  }

  nonisolated private static func recordingsDirectory() -> URL? {
    let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let directory = root.appendingPathComponent("Recordings", isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }
}
