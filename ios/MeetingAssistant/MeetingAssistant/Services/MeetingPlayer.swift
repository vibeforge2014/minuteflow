//
//  MeetingPlayer.swift
//  MeetingAssistant
//
//  会议回放播放器：基于 AVPlayer 回放已录音/已导入的本机音频，提供播放控制、
//  会话内倍速循环、进度跳转与“当前转录片段”定位，供文档页回放条与转录面板
//  的歌词式同步高亮共用。
//  所属层：服务层（@Observable 环境对象，全局单会话）。
//

import AVFoundation
import Foundation
import Observation

// MARK: - 回放错误

/// 回放启动失败的具体原因。
enum MeetingPlayerError: LocalizedError {
  case missingAudio
  case cannotStartPlayback(String)

  var errorDescription: String? {
    switch self {
    case .missingAudio:
      "找不到本机音频文件，无法回放。"
    case .cannotStartPlayback(let reason):
      "回放失败：\(reason)"
    }
  }
}

// MARK: - 回放播放器

/// 会议音频回放协调器：同一时刻只挂载一场会议的音频。
///
/// 设计约束（与桌面端回放决策对齐）：
/// - 只有存在已验证的本机音频资产才可用；文件缺失/不可读时不留空播放器。
/// - 倍速档位 0.75 / 1 / 1.25 / 1.5 / 2 / 3（与桌面端一致），本次启动会话内记忆。
/// - ±15 秒跳转；拖动进度时暂停时间回写，松手后精确定位。
/// - 转录时间戳可跳转播放器；当前播放时间对应的片段高亮如同步歌词。
@MainActor
@Observable
final class MeetingPlayer {
  // MARK: - 会话级倍速记忆

  /// 倍速档位（与桌面端一致，升序）。
  nonisolated static let rateLadder: [Float] = [0.75, 1.0, 1.25, 1.5, 2.0, 3.0]
  /// 跳转步长（秒）。
  nonisolated static let skipInterval: TimeInterval = 15
  /// 本次启动会话记住的倍速下标（跨会议共享，不持久化）；默认 1×。
  private static var sessionRateIndex = 1

  // MARK: - 私有属性

  /// 底层播放器。
  private let player = AVPlayer()
  /// 周期性时间观察者句柄（deinit/换曲时移除）。
  private var timeObserver: Any?
  /// 播放结束通知观察者。
  private var endObserver: NSObjectProtocol?

  // MARK: - 状态属性（供视图观察）

  /// 已挂载音频的会议 ID；nil 表示当前无音频可回放。
  private(set) var attachedMeetingID: UUID?
  /// 音频总时长（秒）；未知时为 0。
  private(set) var duration: TimeInterval = 0
  /// 当前播放位置（秒）。
  private(set) var currentTime: TimeInterval = 0
  /// 是否正在播放。
  private(set) var isPlaying = false
  /// 当前播放时间命中的转录片段 ID（同步高亮用）。
  private(set) var currentSegmentID: UUID?
  /// 面向用户的回放错误文案。
  var errorMessage: String?
  /// 是否正在拖动进度（期间周期回调不回写 currentTime，避免滑块抖回）。
  private(set) var isScrubbing = false
  /// 外部请求展示回放时间轴的计数（如点按 AI 回答里的时间戳）；回放条据此展开。
  private(set) var revealRequest = 0
  /// 当前倍速下标：会话级静态记忆的可观察镜像（静态属性不触发视图刷新）。
  private(set) var rateIndexSnapshot = 1

  /// 当前倍速（会话内记忆）。
  var rate: Float {
    Self.rateLadder[rateIndexSnapshot]
  }

  /// 倍速显示文案：0.75× / 1× / 1.25× / 1.5× / 2× / 3×。
  var rateLabel: String {
    Self.rateLabel(rate)
  }

  /// 倍速文案（纯函数）。
  nonisolated static func rateLabel(_ rate: Float) -> String {
    var text = String(format: "%.2f", rate)
    while text.hasSuffix("0") { text.removeLast() }
    if text.hasSuffix(".") { text.removeLast() }
    return "\(text)×"
  }

  // MARK: - 初始化

  /// 配置播放器并挂接时间/结束观察者。
  init() {
    rateIndexSnapshot = Self.sessionRateIndex
    timeObserver = player.addPeriodicTimeObserver(
      forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
      queue: .main
    ) { [weak self] time in
      Task { @MainActor in
        guard let self, !self.isScrubbing else { return }
        self.currentTime = max(0, time.seconds)
        // 播到末尾自动复位（AVPlayer 默认停在末帧，isPlaying 需手动收口）。
        if self.duration > 0, self.currentTime >= self.duration - 0.05 {
          self.pause()
          self.currentTime = self.duration
        }
      }
    }
    endObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.didPlayToEndTimeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        self?.pause()
      }
    }
  }

  // 不实现 deinit 清理：本对象随 App 生命周期常驻（@State 注入环境），
  // @MainActor 属性无法从非隔离 deinit 访问，且进程退出时无需摘除观察者。

  // MARK: - 挂载与卸载

  /// 为一场会议挂载音频：定位本机音频文件、替换播放条目并读取时长。
  ///
  /// - Parameter meeting: 目标会议。
  /// - 副作用：替换 AVPlayer 条目；无有效音频时清空挂载状态并停止播放。
  func attach(meeting: MeetingRecord) {
    guard attachedMeetingID != meeting.id else { return }
    pause()
    errorMessage = nil
    guard
      let filename = meeting.audioFilename,
      let url = Self.resolvableAudioURL(forFilename: filename)
    else {
      detach()
      return
    }
    let item = AVPlayerItem(url: url)
    player.replaceCurrentItem(with: item)
    attachedMeetingID = meeting.id
    currentTime = 0
    currentSegmentID = nil
    duration = 0
    Task { [weak self] in
      // 异步加载时长；失败时保持 0，滑杆退化为不可拖动。
      guard let seconds = try? await item.asset.load(.duration).seconds,
        !seconds.isNaN, seconds > 0
      else { return }
      self?.duration = seconds
    }
  }

  /// 会议音频文件变化（如继续录音后拼接）时强制重新挂载；保留大致进度。
  func reload(meeting: MeetingRecord) {
    let resumeAt = attachedMeetingID == meeting.id ? currentTime : 0
    attachedMeetingID = nil
    attach(meeting: meeting)
    if resumeAt > 0, attachedMeetingID == meeting.id {
      seek(to: resumeAt)
    }
  }

  /// 卸载当前音频（切换会议或音频缺失时）。
  func detach() {
    pause()
    player.replaceCurrentItem(with: nil)
    attachedMeetingID = nil
    duration = 0
    currentTime = 0
    currentSegmentID = nil
  }

  /// 当前挂载的会议是否有可回放音频。
  var hasAudio: Bool {
    attachedMeetingID != nil && player.currentItem != nil
  }

  // MARK: - 播放控制

  /// 播放/暂停切换；播放前激活回放音频会话。
  func togglePlayPause() {
    if isPlaying {
      pause()
    } else {
      play()
    }
  }

  /// 开始播放。
  /// - 副作用：配置并激活 AVAudioSession（.playback）。
  func play() {
    guard hasAudio else {
      errorMessage = MeetingPlayerError.missingAudio.localizedDescription
      return
    }
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default)
      try session.setActive(true, options: [.notifyOthersOnDeactivation])
    } catch {
      errorMessage = MeetingPlayerError.cannotStartPlayback(
        error.localizedDescription
      ).localizedDescription
      return
    }
    // 已播到末尾时从头再来。
    if duration > 0, currentTime >= duration - 0.05 {
      seek(to: 0)
    }
    player.rate = rate
    isPlaying = true
  }

  /// 暂停播放（保留进度；不强行停用会话，避免打断其他音频衔接）。
  func pause() {
    player.rate = 0
    player.pause()
    isPlaying = false
  }

  /// 跳转到指定时间（夹在 0…duration）。
  func seek(to time: TimeInterval) {
    let clamped = duration > 0 ? min(max(0, time), duration) : max(0, time)
    currentTime = clamped
    let target = CMTime(seconds: clamped, preferredTimescale: 600)
    player.seek(
      to: target,
      toleranceBefore: .zero,
      toleranceAfter: .zero
    ) { [weak self] _ in
      Task { @MainActor in
        // 跳转后若仍在播放，按当前倍速继续。
        if self?.isPlaying == true {
          self?.player.rate = self?.rate ?? 1
        }
      }
    }
  }

  /// 循环切换倍速（1 → 1.25 → 1.5 → 2 → 3 → 0.75 → 1），会话内记忆。
  func cycleRate() {
    setRateIndex((rateIndexSnapshot + 1) % Self.rateLadder.count)
  }

  /// 直接选择某一档倍速（不在档位内的值忽略）。
  func setRate(_ value: Float) {
    guard let index = Self.rateLadder.firstIndex(of: value) else { return }
    setRateIndex(index)
  }

  private func setRateIndex(_ index: Int) {
    Self.sessionRateIndex = index
    rateIndexSnapshot = index
    if isPlaying {
      player.rate = rate
    }
  }

  /// 前后跳转（负数后退），夹在 0…duration。
  func skip(by seconds: TimeInterval) {
    seek(to: currentTime + seconds)
  }

  // MARK: - 拖动进度

  /// 开始拖动：冻结周期回写，拖动中用宽容差快速定位（跟手）。
  func beginScrubbing() {
    isScrubbing = true
  }

  /// 拖动中：更新读数并快速定位到附近关键帧。
  func scrub(to time: TimeInterval) {
    let clamped = duration > 0 ? min(max(0, time), duration) : max(0, time)
    currentTime = clamped
    player.seek(
      to: CMTime(seconds: clamped, preferredTimescale: 600),
      toleranceBefore: CMTime(seconds: 0.5, preferredTimescale: 600),
      toleranceAfter: CMTime(seconds: 0.5, preferredTimescale: 600)
    )
  }

  /// 松手：精确定位到最终位置并恢复周期回写。
  func endScrubbing() {
    isScrubbing = false
    seek(to: currentTime)
  }

  // MARK: - 引用跳转

  /// 跳到会议时间轴的某一秒并播放（AI 回答里的时间戳回链）；必要时先挂载该会议音频。
  /// - Returns: 是否有可回放音频。
  @discardableResult
  func playCitation(meeting: MeetingRecord, at seconds: TimeInterval) -> Bool {
    if attachedMeetingID != meeting.id {
      attach(meeting: meeting)
    }
    guard attachedMeetingID == meeting.id, hasAudio else { return false }
    revealRequest += 1
    let meetingID = meeting.id
    Task { [weak self] in
      // 刚挂载的条目时长异步加载；等就绪再精确定位，避免跳转被夹到 0。
      for _ in 0..<30 {
        guard let self, self.duration <= 0 else { break }
        try? await Task.sleep(for: .milliseconds(100))
      }
      guard let self, self.attachedMeetingID == meetingID else { return }
      self.seek(to: seconds)
      if !self.isPlaying {
        self.play()
      }
    }
    return true
  }

  // MARK: - 转录同步

  /// 用当前播放时间更新同步高亮：命中片段优先取时间包含关系，回退为
  /// “最后一个起点不晚于当前时间的片段”（空隙/轻微越界仍能跟随）。
  ///
  /// - Parameter segments: 按起点升序的转录片段。
  /// - Returns: 命中的片段 ID。
  @discardableResult
  func updateSync(with segments: [TranscriptSegmentRecord]) -> UUID? {
    guard hasAudio, !segments.isEmpty else {
      currentSegmentID = nil
      return nil
    }
    let matched: TranscriptSegmentRecord?
    if let inside = segments.first(where: { segment in
      currentTime >= segment.startTime && currentTime < max(segment.endTime, segment.startTime + 0.001)
    }) {
      matched = inside
    } else {
      matched = segments.last { $0.startTime <= currentTime }
    }
    currentSegmentID = matched?.id
    return currentSegmentID
  }

  // MARK: - 音频定位

  /// 在 Recordings / Imports 两个沙盒目录中解析音频文件名。
  /// - Parameter filename: 会议记录保存的文件名。
  /// - Returns: 存在且可读的文件 URL。
  static func resolvableAudioURL(forFilename filename: String) -> URL? {
    let sanitized = filename.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !sanitized.isEmpty, !sanitized.contains("/") else { return nil }
    let root = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    )[0]
    for directory in ["Recordings", "Imports"] {
      let url = root
        .appendingPathComponent(directory, isDirectory: true)
        .appendingPathComponent(sanitized)
      if FileManager.default.isReadableFile(atPath: url.path) {
        return url
      }
    }
    return nil
  }
}
