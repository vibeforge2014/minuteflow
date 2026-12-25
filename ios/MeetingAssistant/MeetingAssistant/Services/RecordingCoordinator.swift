//
//  RecordingCoordinator.swift
//  MeetingAssistant
//
//  录音协调器：基于 AVAudioEngine 与 SFSpeechRecognizer 完成麦克风录音落盘、
//  实时转录、输入电平、暂停/恢复、每秒计时与自动纪要节拍（summaryTick）。
//  所属层：服务层（@Observable 环境对象，RecorderBar 与各面板共享）。
//

import AVFAudio
import AVFoundation
import Foundation
import Observation
import Speech

// MARK: - 错误定义

/// 录音启动/权限失败的具体原因。
enum RecordingError: LocalizedError {
  case microphoneDenied
  case speechRecognitionDenied
  case speechRecognizerUnavailable
  case failedToStart

  var errorDescription: String? {
    switch self {
    case .microphoneDenied:
      "未获得麦克风权限，请在系统设置中允许“MinuteFlow”访问麦克风。"
    case .speechRecognitionDenied:
      "未获得语音识别权限，录音仍可保存，但无法生成实时转录。"
    case .speechRecognizerUnavailable:
      "当前语言的系统语音识别暂不可用。"
    case .failedToStart:
      "无法启动录音，请检查音频设备后重试。"
    }
  }
}

// MARK: - 识别请求槽位

/// 音频线程与主线程共享的识别请求槽位：输入 tap 在音频线程 append，
/// 识别任务重建时主线程替换请求；请求对象本身线程安全，槽位只保护引用替换。
private final class RecognitionRequestSlot: @unchecked Sendable {
  private let lock = NSLock()
  private var underlying: SFSpeechAudioBufferRecognitionRequest?

  func store(_ request: SFSpeechAudioBufferRecognitionRequest?) {
    lock.lock()
    underlying = request
    lock.unlock()
  }

  func append(_ buffer: AVAudioPCMBuffer) {
    lock.lock()
    let request = underlying
    lock.unlock()
    request?.append(buffer)
  }

  func endAudio() {
    lock.lock()
    let request = underlying
    lock.unlock()
    request?.endAudio()
  }
}

// MARK: - 录音协调器

/// 录音会话协调器：单会话模型，同一时刻只维护一段录音。
@MainActor
@Observable
final class RecordingCoordinator {
  // MARK: - 私有属性

  /// 音频引擎：麦克风输入 tap + 写文件。
  private let audioEngine = AVAudioEngine()
  /// 流式语音识别请求；stop 时 endAudio() 收尾。
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  /// 音频线程喂缓冲的请求槽位；识别任务重建时主线程替换引用。
  private let recognitionRequestSlot = RecognitionRequestSlot()
  /// 当前语言的识别器；重建识别任务时复用，避免重新构造。
  private var activeRecognizer: SFSpeechRecognizer?
  /// 语音识别任务；持有以便结束时 finish()。
  private var recognitionTask: SFSpeechRecognitionTask?
  /// 已封存的段落：识别任务每次重建时封存上一任务的草稿，新任务从新流起点继续，
  /// 段落拼接不丢字（服务器识别任务有约 1 分钟音频上限，长会必须重建）。
  private var sealedParagraphs: [NaturalTranscriptParagraph] = []
  /// 当前识别任务的音频流起点（录音累计秒）；分段时间戳加上它才是录音时间轴。
  private var recognitionStreamStartSeconds = 0
  /// 当前识别流的开启时间，以及它有没有出过字：决定断掉后怎么重试、从哪里补转。
  private var recognitionStreamOpenedAt = Date.distantPast
  private var recognitionStreamProducedText = false
  /// 识别断掉后的重试节奏与应当提示的原因。
  private var speechRetry = SpeechRetryPolicy()
  /// stop 正在等最后一份定稿：此时识别结束不再重建。
  private var isStopping = false
  /// 录音使用的语言标识（BCP 47）；停止后的缺口回填用同一语言重建识别器。
  private var recordingLocaleIdentifier: String?
  /// 尚未补上实时转录的时间窗起点（录音累计秒）；识别任务重建成功时闭合。
  private var pendingGapStartSeconds: TimeInterval?
  /// 实时转录未能覆盖的区间（录音时间轴）；stop 后用归档音频做文件级回填。
  private var speechGapRanges: [ClosedRange<TimeInterval>] = []
  /// 停止后对缺口区间做文件级补转的任务；跨会话存活到下一次 start。
  private var gapBackfillTask: Task<Void, Never>?
  /// 缺口补转完成回调：把回填段落并入会议转录并落盘（由 RecorderBar 在 start 时注入）。
  var onGapBackfill: (([NaturalTranscriptParagraph]) -> Void)?
  /// 音频会话中断/路由观察者；协调器与应用同生命周期，无需注销。
  private var sessionObservers: [NSObjectProtocol] = []
  /// stop 后短暂等待 Speech 最后一份定稿；超时也必须恢复，不能卡住录音收尾。
  private var speechFinalizationContinuation: CheckedContinuation<Void, Never>?
  private var speechFinalized = false
  /// 录音输出文件句柄（.caf 格式）。
  private var audioFile: AVAudioFile?
  /// 每秒走动的计时 Task（累计时长并触发自动纪要节拍）。
  private var timerTask: Task<Void, Never>?
  #if DEBUG
  /// UI 测试的模拟麦克风会话（无麦克风的模拟器/CI 上驱动录音界面）。
  @ObservationIgnored private var simulationTask: Task<Void, Never>?
  /// 还要假装失败几次才放行真实识别（UI_TESTING_SPEECH_FAILURES=<次数>）。
  @ObservationIgnored private var simulatedStreamFailures = 0
  #endif
  /// 上次触发自动纪要所在的间隔序号。
  private var lastSummaryBoundary = 0
  /// 识别热词（contextualStrings）；识别任务重建时沿用。
  private var contextualStrings: [String] = []
  /// 上一次计时节拍以来的峰值电平（音频线程经主线程写入），供静音检测。
  private var peakLevelSinceTick: Float = 0
  /// 麦克风持续无声检测。
  private var silenceDetector = SilentMicrophoneDetector()

  // MARK: - 状态属性（供视图观察）

  /// 是否正在录音。
  private(set) var isRecording = false
  /// 是否处于暂停（引擎已 pause，可 resume）。
  private(set) var isPaused = false
  /// 累计录音秒数（暂停期间不累计）。
  private(set) var elapsedSeconds = 0
  /// 当前麦克风输入电平（0~1，RMS 放大后截断）。
  private(set) var inputLevel: Float = 0
  /// 实时转录的临时全文（由自然段落拼接，供纪要上下文使用）。
  private(set) var liveTranscript = ""
  /// 实时转录的自然段落草稿；Speech 部分结果更新时整体替换，不会重复追加。
  private(set) var liveParagraphs: [NaturalTranscriptParagraph] = []
  /// 自动纪要节拍计数；每到达 summaryInterval 递增一次。
  private(set) var summaryTick = 0
  /// 当前录音文件 URL；停止后保留供固化 audioFilename。
  private(set) var audioURL: URL?
  /// 正在录音的会议 ID。
  private(set) var activeMeetingID: UUID?
  /// 本段录音在会议时间轴上的起点（继续录音时等于已有录音时长；新会议为 0）。
  private(set) var timelineOffset: TimeInterval = 0
  /// 麦克风持续约 6 秒没有任何电平（录音中且未暂停）；有声音即恢复 false。
  private(set) var isMicrophoneSilent = false

  /// 录音还在继续但转写用不了的原因；恢复出字即为 nil。
  var transcriptionIssue: SpeechIssue? { isRecording ? speechRetry.visibleIssue : nil }

  /// 会议时间轴上的当前秒数（已有录音时长 + 本段累计）；界面计时与标记都用它。
  var timelineSeconds: TimeInterval {
    timelineOffset + TimeInterval(elapsedSeconds)
  }
  /// 面向用户的错误文案（权限、转录中断等）。
  var errorMessage: String?
  /// Apple Speech 部分结果会反复修订；按毫秒起点复用 UUID，保持段落滚动位置稳定。
  private var liveFragmentIDs: [Int: UUID] = [:]

  // MARK: - 权限

  /// 请求麦克风与语音识别权限（首次引导与开始录音前调用）。
  ///
  /// - Returns: 麦克风是否可用；语音识别被拒仍返回 true（可录音但无实时转录）。
  /// - 副作用：可能弹出系统麦克风/语音识别授权对话框；被拒时写 errorMessage。
  func requestPermissions() async -> Bool {
    let microphoneGranted = await withCheckedContinuation { continuation in
      AVAudioApplication.requestRecordPermission { granted in
        continuation.resume(returning: granted)
      }
    }
    guard microphoneGranted else {
      errorMessage = RecordingError.microphoneDenied.localizedDescription
      return false
    }

    let speechStatus = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { status in
        continuation.resume(returning: status)
      }
    }
    if speechStatus != .authorized {
      errorMessage = RecordingError.speechRecognitionDenied.localizedDescription
    }
    return true
  }

  // MARK: - 录音控制

  /// 开始一段新录音：配置 AVAudioSession、创建 .caf 文件、安装输入 tap、
  /// 启动流式识别与每秒计时。
  ///
  /// - Parameters:
  ///   - meetingID: 关联的会议 ID。
  ///   - language: 识别语言（BCP 47 标记）。
  ///   - summaryInterval: 自动纪要间隔秒数（内部下限 30 秒）。
  ///   - contextualStrings: 识别热词（会议领域词、参会人名等），重建识别任务时沿用。
  ///   - timelineOffset: 本段录音在会议时间轴上的起点；继续录音时为已有录音时长，
  ///     实时段落、标记与缺口补转都按它平移。
  ///   - onGapBackfill: 识别不可用窗口的补转回调；stop 后把回填段落并入会议转录。
  /// - 副作用：配置并激活 AVAudioSession（playAndRecord/measurement，支持扬声器和
  ///   蓝牙 HFP）；可能触发系统权限弹窗；在 Application Support/Recordings 创建
  ///   音频文件；启动 AVAudioEngine 输入 tap 与 SFSpeechRecognizer 识别任务。
  func start(
    meetingID: UUID,
    language: String,
    summaryInterval: Int,
    contextualStrings: [String] = [],
    timelineOffset: TimeInterval = 0,
    onGapBackfill: (([NaturalTranscriptParagraph]) -> Void)? = nil
  ) async throws {
    guard !isRecording else { return }
    #if DEBUG
    if let source = UITestingLauncher.speechFile {
      try await startSpeechFile(
        source, meetingID: meetingID, language: language,
        timelineOffset: timelineOffset, onGapBackfill: onGapBackfill
      )
      return
    }
    if UITestingLauncher.simulatesMicrophone {
      startSimulation(meetingID: meetingID, timelineOffset: timelineOffset)
      return
    }
    #endif
    guard await requestPermissions() else {
      throw RecordingError.microphoneDenied
    }

    // 录音会话：边录边播模式 + measurement 消回声，默认走扬声器、兼容蓝牙 HFP。
    let audioSession = AVAudioSession.sharedInstance()
    try audioSession.setCategory(
      .playAndRecord,
      mode: .measurement,
      options: [.defaultToSpeaker, .allowBluetoothHFP]
    )
    try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

    // 以 “会议ID-时间戳” 命名音频文件，避免多次录音互相覆盖。
    let directory = try recordingsDirectory()
    let url = directory.appendingPathComponent(
      "\(meetingID.uuidString)-\(Int(Date().timeIntervalSince1970)).caf"
    )
    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    // 没有可用的输入设备（模拟器无麦克风、外接设备刚拔出）时输入格式为 0 Hz：
    // 此时 installTap 会抛出 Objective-C 异常直接让 App 崩溃，必须先拦下。
    guard format.sampleRate > 0, format.channelCount > 0 else {
      try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
      throw RecordingError.failedToStart
    }
    let file = try AVAudioFile(forWriting: url, settings: format.settings)

    // 重置上一段会话的临时状态。
    liveTranscript = ""
    liveParagraphs = []
    liveFragmentIDs = [:]
    sealedParagraphs = []
    recognitionStreamStartSeconds = 0
    speechRetry = SpeechRetryPolicy()
    isStopping = false
    elapsedSeconds = 0
    summaryTick = 0
    lastSummaryBoundary = 0
    // 上一场的缺口补转若仍在跑，随新会话一并终止。
    gapBackfillTask?.cancel()
    gapBackfillTask = nil
    recordingLocaleIdentifier = language
    pendingGapStartSeconds = nil
    speechGapRanges = []
    activeMeetingID = meetingID
    self.timelineOffset = max(0, timelineOffset)
    self.contextualStrings = Array(contextualStrings.prefix(100))
    peakLevelSinceTick = 0
    silenceDetector = SilentMicrophoneDetector()
    isMicrophoneSilent = false
    audioURL = url
    audioFile = file
    errorMessage = nil
    self.onGapBackfill = onGapBackfill

    // 识别用不了（没有权限、资源未就绪、系统听写没开）时录音照常进行：缺口记下来，
    // 秒级守望持续重试，停止后用归档音频补转。
    activeRecognizer = SFSpeechRecognizer(locale: Locale(identifier: language))
    openRecognitionStream()

    // 中断/路由观察者：来电、拔耳机、前后台切换后自动恢复音频管线。
    installSessionObserversIfNeeded()

    // 输入 tap：每个缓冲区写文件、经槽位喂当前识别请求（任务重建后无缝切换）
    // 并计算电平。
    inputNode.installTap(
      onBus: 0,
      bufferSize: 1_024,
      format: format
    ) { [weak self, slot = recognitionRequestSlot] buffer, _ in
      do {
        try file.write(from: buffer)
      } catch {
        Task { @MainActor in
          self?.errorMessage = "录音写入失败：\(error.localizedDescription)"
        }
      }
      slot.append(buffer)
      let level = Self.level(for: buffer)
      Task { @MainActor in
        guard let self else { return }
        self.inputLevel = level
        self.peakLevelSinceTick = max(self.peakLevelSinceTick, level)
      }
    }

    audioEngine.prepare()
    do {
      try audioEngine.start()
    } catch {
      // 引擎启动失败时清理 tap 与识别任务，避免残留回调。
      inputNode.removeTap(onBus: 0)
      recognitionRequest?.endAudio()
      recognitionTask?.cancel()
      recognitionRequestSlot.store(nil)
      throw RecordingError.failedToStart
    }

    isRecording = true
    isPaused = false
    startTimer(summaryInterval: max(30, summaryInterval))
  }

  /// 暂停录音（引擎 pause，文件与会话保持，可恢复）。
  func pause() {
    guard isRecording, !isPaused else { return }
    audioEngine.pause()
    isPaused = true
    inputLevel = 0
    resetSilenceDetection()
  }

  /// 恢复已暂停的录音：重激活会话（中断恢复失败转入暂停后，会话可能已失效）
  /// 并按需重建识别任务。
  func resume() throws {
    guard isRecording, isPaused else { return }
    #if DEBUG
    if simulationTask != nil {
      isPaused = false
      return
    }
    #endif
    try AVAudioSession.sharedInstance().setActive(
      true,
      options: .notifyOthersOnDeactivation
    )
    try audioEngine.start()
    isPaused = false
    resetSilenceDetection()
    ensureRecognitionTranscription()
  }

  /// 停止录音：停引擎、移除 tap、结束识别请求与任务并停用音频会话。
  ///
  /// - 副作用：AVAudioSession setActive(false)（notifyOthersOnDeactivation 通知
  ///   其他音频恢复）；仅结束本地录音状态，不触发远程 AI 调用。
  func stop() async -> [NaturalTranscriptParagraph] {
    guard isRecording else { return liveParagraphs }
    #if DEBUG
    if let simulation = simulationTask {
      simulation.cancel()
      simulationTask = nil
      isRecording = false
      isPaused = false
      inputLevel = 0
      liveParagraphs = liveParagraphs.map { var p = $0; p.isFinal = true; return p }
      return liveParagraphs
    }
    #endif
    timerTask?.cancel()
    timerTask = nil
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.inputNode.removeTap(onBus: 0)
    isStopping = true
    recognitionRequestSlot.endAudio()
    recognitionTask?.finish()
    if recognitionTask != nil, !speechFinalized {
      await withCheckedContinuation { continuation in
        speechFinalizationContinuation = continuation
        Task { [weak self] in
          try? await Task.sleep(for: .milliseconds(800))
          await MainActor.run { self?.finishSpeechFinalizationWait() }
        }
      }
    }
    recognitionTask = nil
    recognitionRequest = nil
    recognitionRequestSlot.store(nil)
    audioFile = nil
    isRecording = false
    isStopping = false
    isPaused = false
    inputLevel = 0
    resetSilenceDetection()
    // 未闭合的缺口以停止时刻收口；随后用归档音频对全部缺口做文件级补转。
    closeSpeechGap(end: TimeInterval(elapsedSeconds))
    try? AVAudioSession.sharedInstance().setActive(
      false,
      options: .notifyOthersOnDeactivation
    )
    scheduleGapBackfill()
    return liveParagraphs
  }

  /// 返回当前秒数作为标记点；由 RecorderBar 转成文字写入笔记。
  func addMarker() -> TimeInterval {
    timelineSeconds
  }

  /// 继续录音合并完成后清理本段临时 CAF：等缺口补转（它读这份文件）结束再删，
  /// 避免补转半途丢源文件。
  func discardSegmentFileAfterBackfill(_ url: URL) {
    let pending = gapBackfillTask
    Task {
      await pending?.value
      try? FileManager.default.removeItem(at: url)
    }
  }

  /// 清理已完成会话的临时状态（转录文本、时长等），准备下一段录音。
  /// 进行中的缺口补转任务不受影响（持有自己的音频 URL 与回调）。
  func clearCompletedSession() {
    guard !isRecording else { return }
    liveTranscript = ""
    liveParagraphs = []
    liveFragmentIDs = [:]
    sealedParagraphs = []
    recognitionStreamStartSeconds = 0
    activeRecognizer = nil
    activeMeetingID = nil
    audioURL = nil
    timelineOffset = 0
    contextualStrings = []
    elapsedSeconds = 0
    summaryTick = 0
    recordingLocaleIdentifier = nil
    pendingGapStartSeconds = nil
    speechGapRanges = []
  }

  /// 回到前台的自愈入口（scenePhase → active）：后台期间引擎或识别若被系统中断，
  /// 自动恢复，不要求用户手动干预。
  func handleAppBecameActive() {
    guard isRecording, !isPaused else { return }
    if audioEngine.isRunning {
      ensureRecognitionTranscription()
    } else {
      recoverAudioSession()
    }
  }

  // MARK: - 会话中断与识别自愈

  /// 安装音频会话中断与路由变化观察者（整个应用生命周期一次）。
  private func installSessionObserversIfNeeded() {
    guard sessionObservers.isEmpty else { return }
    let center = NotificationCenter.default
    sessionObservers.append(
      center.addObserver(
        forName: AVAudioSession.interruptionNotification,
        object: nil,
        queue: .main
      ) { [weak self] notification in
        Task { @MainActor in self?.handleInterruption(notification) }
      }
    )
    sessionObservers.append(
      center.addObserver(
        forName: AVAudioSession.routeChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] notification in
        Task { @MainActor in self?.handleRouteChange(notification) }
      }
    )
  }

  /// 系统中断（来电、Siri、闹钟）：开始时引擎被系统暂停，保留录音状态；
  /// 结束时尝试自动续录。
  private func handleInterruption(_ notification: Notification) {
    guard
      let userInfo = notification.userInfo,
      let typeRaw = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: typeRaw)
    else { return }
    switch type {
    case .began:
      break
    case .ended:
      recoverAudioSession()
    @unknown default:
      break
    }
  }

  /// 路由变化（拔/插耳机、蓝牙连接断开）：引擎被停时按新路由续录。
  private func handleRouteChange(_ notification: Notification) {
    guard
      let userInfo = notification.userInfo,
      let reasonRaw = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
      let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw)
    else { return }
    switch reason {
    case .oldDeviceUnavailable, .newDeviceAvailable:
      recoverAudioSession()
    default:
      break
    }
  }

  /// 中断结束/路由变化/回前台后恢复音频管线；恢复失败转入手动暂停态，
  /// 由用户显式「继续」重试，界面不假装还在录。
  private func recoverAudioSession() {
    guard isRecording, !isPaused else { return }
    do {
      try AVAudioSession.sharedInstance().setActive(
        true,
        options: .notifyOthersOnDeactivation
      )
      if !audioEngine.isRunning {
        try audioEngine.start()
      }
      ensureRecognitionTranscription()
    } catch {
      errorMessage = "录音被系统中断，已暂停；点「继续」恢复录音。"
      isPaused = true
      inputLevel = 0
    }
  }

  /// 识别任务缺失但录音仍在进行时，到了重试时间就重建。
  private func ensureRecognitionTranscription() {
    guard isRecording, !isPaused, !isStopping else { return }
    guard recognitionTask == nil, speechRetry.isDue(at: Date()) else { return }
    openRecognitionStream()
  }

  /// 开一条新的识别流：当前草稿整体封存，新流从当前录音秒数起继续，段落拼接不丢字。
  /// 缺口不在这里闭合——新流出了字才算真的恢复（见 updateLiveTranscription）。
  private func openRecognitionStream() {
    sealedParagraphs = liveParagraphs
    recognitionStreamStartSeconds = elapsedSeconds
    recognitionStreamOpenedAt = Date()
    recognitionStreamProducedText = false
    speechFinalized = false

    #if DEBUG
    if simulatedStreamFailures > 0 {
      simulatedStreamFailures -= 1
      recognitionStreamEnded(issue: .unavailable(code: "模拟故障"))
      return
    }
    #endif
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
      recognitionStreamEnded(issue: .permissionDenied)
      return
    }
    guard let recognizer = activeRecognizer else {
      recognitionStreamEnded(issue: .languageUnsupported)
      return
    }
    guard recognizer.isAvailable else {
      recognitionStreamEnded(issue: .unavailable(code: nil))
      return
    }
    let request = makeRecognitionRequest()
    recognitionRequest = request
    recognitionRequestSlot.store(request)
    recognitionTask = recognizer.recognitionTask(
      with: request,
      resultHandler: makeRecognitionResultHandler(request: request)
    )
  }

  /// 当前识别流断掉：清空引用、记下缺口并安排重试。引用必须清空，
  /// 否则秒级守望会以为识别仍在进行，之后整场都不再有文字。
  private func recognitionStreamEnded(issue: SpeechIssue?) {
    recognitionTask = nil
    recognitionRequest = nil
    recognitionRequestSlot.store(nil)
    // 出过字的流从现在起算缺口；一个字没出的，从它开始的那一刻起都要补转。
    markSpeechGapStart(
      at: recognitionStreamProducedText ? elapsedSeconds : recognitionStreamStartSeconds
    )
    let now = Date()
    speechRetry.streamEnded(
      issue: issue,
      producedText: recognitionStreamProducedText,
      streamAge: now.timeIntervalSince(recognitionStreamOpenedAt),
      now: now
    )
    ensureRecognitionTranscription()
  }

  /// 生成识别结果回调：当前请求的结果刷新草稿；被替换的旧请求的迟到回调不覆盖草稿
  /// （封存已保住文本），只用于解除 stop 的收尾等待。
  private func makeRecognitionResultHandler(
    request: SFSpeechAudioBufferRecognitionRequest
  ) -> (SFSpeechRecognitionResult?, Error?) -> Void {
    { [weak self] result, error in
      Task { @MainActor in
        guard let self else { return }
        guard request === self.recognitionRequest else {
          if result?.isFinal == true {
            self.finishSpeechFinalizationWait()
          }
          return
        }
        if let result {
          self.updateLiveTranscription(result.bestTranscription, isFinal: result.isFinal)
        }
        guard error != nil || result?.isFinal == true else { return }
        // 报错或定稿都意味着这条流结束了（单次时长上限、来电、网络抖动）：
        // 录音还在进行就接着开下一条。
        self.speechFinalized = true
        self.finishSpeechFinalizationWait()
        self.recognitionStreamEnded(issue: error.flatMap(SpeechIssue.classify))
      }
    }
  }

  // MARK: - 私有方法

  /// 构造流式识别请求：中间结果 + 自动标点 + 会议热词（首次启动与重建共用）。
  private func makeRecognitionRequest() -> SFSpeechAudioBufferRecognitionRequest {
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    if !contextualStrings.isEmpty {
      request.contextualStrings = contextualStrings
    }
    return request
  }

  /// 清空静音检测状态（暂停/恢复/停止时调用，避免暂停期间的“无声”误报）。
  private func resetSilenceDetection() {
    silenceDetector = SilentMicrophoneDetector()
    peakLevelSinceTick = 0
    isMicrophoneSilent = false
  }

  /// 启动每秒计时 Task：累计时长并按间隔递增 summaryTick（自动纪要节拍）。
  private func startTimer(summaryInterval: Int) {
    timerTask?.cancel()
    timerTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled, let self else { break }
        if !self.isPaused {
          self.elapsedSeconds += 1
          // 每跨过一个 summaryInterval 边界递增一次节拍，驱动界面刷新纪要。
          let boundary = self.elapsedSeconds / summaryInterval
          if boundary > self.lastSummaryBoundary {
            self.lastSummaryBoundary = boundary
            self.summaryTick += 1
          }
          // 秒级守望：识别断掉后按重试节奏重建，恢复后立即回到实时转录，录音不中断。
          self.ensureRecognitionTranscription()
          // 静音检测：每秒取上一秒的峰值电平，连续约 6 秒无声即提示检查麦克风。
          let silent = self.silenceDetector.record(peakLevel: self.peakLevelSinceTick)
          self.peakLevelSinceTick = 0
          if silent != self.isMicrophoneSilent {
            self.isMicrophoneSilent = silent
          }
        }
      }
    }
  }

  /// 从 Speech 的带时间片结果重建当前任务的实时草稿；模型没有片段时退回全文
  /// 标点分段。重建过识别任务后，分段时间戳相对新任务流起点，需平移回录音
  /// 时间轴，再拼在已封存段落之后。
  private func updateLiveTranscription(_ transcription: SFTranscription, isFinal: Bool) {
    guard !transcription.formattedString.isEmpty else { return }
    // 当前请求开始产出文本：此前记录的不可用窗口就此闭合（若尚未闭合）。
    recognitionStreamProducedText = true
    speechRetry.recovered()
    closeSpeechGap()
    // 会议时间轴 = 本段起点（继续录音时的已有时长）+ 当前识别流起点 + 片段时间戳。
    let streamOffset = timelineOffset + Double(recognitionStreamStartSeconds)
    let fragments: [TranscriptFragment]
    if transcription.segments.isEmpty {
      fragments = NaturalTranscriptParagraphBuilder.timedFragments(
        text: transcription.formattedString,
        startTime: streamOffset,
        endTime: max(streamOffset + 0.001, timelineSeconds),
        speaker: "我",
        isFinal: isFinal
      )
    } else {
      fragments = transcription.segments.map { segment in
        let startTime = streamOffset + segment.timestamp
        let key = Int((startTime * 1_000).rounded())
        let id = liveFragmentIDs[key] ?? UUID()
        liveFragmentIDs[key] = id
        return TranscriptFragment(
          id: id,
          startTime: startTime,
          endTime: startTime + max(0.001, segment.duration),
          speaker: "我",
          text: segment.substring,
          isFinal: isFinal,
          confidence: Self.confidence(of: segment)
        )
      }
    }
    liveParagraphs =
      sealedParagraphs + NaturalTranscriptParagraphBuilder.paragraphs(from: fragments)
    liveTranscript = liveParagraphs.map(\.text).joined(separator: "\n")
  }

  private func finishSpeechFinalizationWait() {
    speechFinalizationContinuation?.resume()
    speechFinalizationContinuation = nil
  }

  // MARK: - 识别缺口记录与回填

  /// 记录实时转录断开的起点（幂等：保留最早值）。
  private func markSpeechGapStart(at seconds: Int) {
    if pendingGapStartSeconds == nil {
      pendingGapStartSeconds = TimeInterval(seconds)
    }
  }

  /// 实时转录恢复：以当前流起点（或指定时刻）闭合缺口区间，等 stop 后统一回填。
  private func closeSpeechGap(end: TimeInterval? = nil) {
    guard let start = pendingGapStartSeconds else { return }
    pendingGapStartSeconds = nil
    let upper = end ?? TimeInterval(recognitionStreamStartSeconds)
    // 亚秒级抖动不值得为它做文件回填。
    guard start < upper - 0.4 else { return }
    speechGapRanges.append(start...upper)
  }

  /// 停止后对未覆盖的缺口做文件级补转：把缺口区间从归档 CAF 裁出转成 M4A，
  /// 交给 SFSpeechURLRecognitionRequest；结果按录音时间轴平移后经回调并入会议。
  /// 补转在后台静默进行，失败只放弃该缺口（音频已完整归档），不打扰用户。
  private func scheduleGapBackfill() {
    guard
      onGapBackfill != nil,
      !speechGapRanges.isEmpty,
      let url = audioURL,
      let localeIdentifier = recordingLocaleIdentifier,
      SFSpeechRecognizer.authorizationStatus() == .authorized,
      gapBackfillTask == nil
    else {
      speechGapRanges = []
      return
    }
    let ranges = speechGapRanges
    let offset = timelineOffset
    speechGapRanges = []
    gapBackfillTask = Task { [weak self] in
      let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeIdentifier))
      guard let recognizer, recognizer.isAvailable else { return }
      for range in ranges {
        if Task.isCancelled { return }
        guard
          let paragraphs = await Self.backfillParagraphs(
            range: range,
            audioURL: url,
            recognizer: recognizer
          ),
          !Task.isCancelled
        else { continue }
        // 缺口区间是本段 CAF 的时间；并入会议前平移到会议时间轴。
        self?.onGapBackfill?(paragraphs.map { $0.shifted(by: offset) })
      }
    }
  }

  /// 裁出缺口区间音频并用文件级识别补转；时间戳平移回录音时间轴后整理成自然段落。
  nonisolated private static func backfillParagraphs(
    range: ClosedRange<TimeInterval>,
    audioURL: URL,
    recognizer: SFSpeechRecognizer
  ) async -> [NaturalTranscriptParagraph]? {
    guard
      let trimmedURL = await exportTrimmedAudio(
        source: audioURL,
        start: range.lowerBound,
        end: range.upperBound
      )
    else { return nil }
    defer { try? FileManager.default.removeItem(at: trimmedURL) }

    let request = SFSpeechURLRecognitionRequest(url: trimmedURL)
    request.shouldReportPartialResults = false
    request.addsPunctuation = true
    let gate = BackfillResultGate()
    let holder = BackfillTaskHolder()
    let transcription: SFTranscription? = await withCheckedContinuation { continuation in
      // 兜底超时：至少等 120 秒，长缺口按音频时长放宽；超时放弃该缺口，绝不悬挂等待。
      holder.timeoutTask = Task {
        try? await Task.sleep(for: .seconds(max(120, range.upperBound - range.lowerBound)))
        guard !Task.isCancelled else { return }
        gate.finish {
          holder.task?.finish()
          continuation.resume(returning: nil)
        }
      }
      holder.task = recognizer.recognitionTask(with: request) { result, error in
        if let result, result.isFinal {
          gate.finish { continuation.resume(returning: result.bestTranscription) }
        } else if error != nil {
          gate.finish { continuation.resume(returning: nil) }
        }
      }
    }
    holder.timeoutTask?.cancel()
    guard let transcription else { return nil }
    let fragments: [TranscriptFragment]
    if transcription.segments.isEmpty {
      fragments = NaturalTranscriptParagraphBuilder.timedFragments(
        text: transcription.formattedString,
        startTime: range.lowerBound,
        endTime: range.upperBound,
        speaker: "我"
      )
    } else {
      // 文件级识别的分段时间戳相对裁出音频的起点，平移回录音时间轴。
      fragments = transcription.segments.map { segment in
        let startTime = range.lowerBound + segment.timestamp
        return TranscriptFragment(
          startTime: startTime,
          endTime: startTime + max(0.001, segment.duration),
          speaker: "我",
          text: segment.substring,
          confidence: confidence(of: segment)
        )
      }
    }
    let paragraphs = NaturalTranscriptParagraphBuilder.paragraphs(from: fragments)
    return paragraphs.isEmpty ? nil : paragraphs
  }

  /// 用 AVAssetExportSession 把 [start, end) 区间转出为临时 M4A（AAC），供文件级识别。
  nonisolated private static func exportTrimmedAudio(
    source: URL,
    start: TimeInterval,
    end: TimeInterval
  ) async -> URL? {
    let outputURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("gap-backfill-\(UUID().uuidString).m4a")
    try? FileManager.default.removeItem(at: outputURL)
    let asset = AVURLAsset(url: source)
    guard let exportSession = AVAssetExportSession(
      asset: asset,
      presetName: AVAssetExportPresetAppleM4A
    ) else { return nil }
    exportSession.timeRange = CMTimeRange(
      start: CMTime(seconds: start, preferredTimescale: 600),
      duration: CMTime(seconds: max(0.5, end - start), preferredTimescale: 600)
    )
    do {
      try await exportSession.export(to: outputURL, as: .m4a)
    } catch {
      try? FileManager.default.removeItem(at: outputURL)
      return nil
    }
    return outputURL
  }

  /// 返回（并按需创建）Application Support/Recordings 目录。
  private func recordingsDirectory() throws -> URL {
    let root = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    )[0]
    let directory = root.appendingPathComponent("Recordings", isDirectory: true)
    try FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true
    )
    return directory
  }

  /// Speech 片段置信度：部分结果恒为 0（尚未评估），按“未知”处理而不是“极低”。
  nonisolated private static func confidence(of segment: SFTranscriptionSegment) -> Double? {
    segment.confidence > 0 ? Double(segment.confidence) : nil
  }

  /// 计算一个缓冲区的输入电平（RMS ×12 后夹在 0~1）；nonisolated 供音频回调线程调用。
  nonisolated private static func level(for buffer: AVAudioPCMBuffer) -> Float {
    guard
      let channel = buffer.floatChannelData?[0],
      buffer.frameLength > 0
    else {
      return 0
    }
    let count = Int(buffer.frameLength)
    var sum: Float = 0
    for index in 0..<count {
      let sample = channel[index]
      sum += sample * sample
    }
    let rootMeanSquare = sqrt(sum / Float(count))
    return min(1, max(0, rootMeanSquare * 12))
  }
}

// MARK: - 静音检测

/// 麦克风持续无声检测（纯值类型，便于单测）：每秒喂入上一秒的峰值电平，
/// 连续 `threshold` 秒低于 `floor` 判定为无声；任何一秒有声立即复位。
struct SilentMicrophoneDetector: Equatable {
  /// 判定“无声”的电平下限（RMS×12 后的刻度；真实环境底噪通常远高于此）。
  var floor: Float = 0.004
  /// 连续无声多少秒后提示。
  var threshold = 6
  private(set) var silentSeconds = 0

  /// 记录一秒的峰值电平，返回当前是否应提示“未检测到麦克风声音”。
  mutating func record(peakLevel: Float) -> Bool {
    if peakLevel < floor {
      silentSeconds += 1
    } else {
      silentSeconds = 0
    }
    return silentSeconds >= threshold
  }
}

// MARK: - 缺口回填辅助

/// 一次性结果闸门：文件识别回调与超时兜底竞争时，保证 continuation 只被 resume 一次。
final class BackfillResultGate: @unchecked Sendable {
  private let lock = NSLock()
  private var fired = false

  /// 首次调用执行 body；后续调用直接忽略。
  func finish(_ body: () -> Void) {
    lock.lock()
    let shouldFire = !fired
    fired = true
    lock.unlock()
    if shouldFire { body() }
  }
}

/// 持有文件级识别任务与超时任务的强引用，避免任务在等待期间被释放。
final class BackfillTaskHolder: @unchecked Sendable {
  var recognizer: SFSpeechRecognizer?
  var task: SFSpeechRecognitionTask?
  var timeoutTask: Task<Void, Never>?
}

#if DEBUG
// MARK: - UI 测试：模拟麦克风

extension RecordingCoordinator {
  /// 用音频文件代替麦克风，按真实速度喂给正式的识别、重试、收尾与补转代码。
  fileprivate func startSpeechFile(
    _ source: URL,
    meetingID: UUID,
    language: String,
    timelineOffset: TimeInterval,
    onGapBackfill: (([NaturalTranscriptParagraph]) -> Void)?
  ) async throws {
    _ = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    let url = try recordingsDirectory().appendingPathComponent("\(meetingID.uuidString)-test.wav")
    try? FileManager.default.removeItem(at: url)
    try FileManager.default.copyItem(at: source, to: url)
    liveTranscript = ""
    liveParagraphs = []
    elapsedSeconds = 0
    speechRetry = SpeechRetryPolicy()
    pendingGapStartSeconds = nil
    speechGapRanges = []
    gapBackfillTask = nil
    activeMeetingID = meetingID
    self.timelineOffset = max(0, timelineOffset)
    self.onGapBackfill = onGapBackfill
    recordingLocaleIdentifier = language
    audioURL = url
    isPaused = false
    simulatedStreamFailures = UITestingLauncher.speechFailures
    activeRecognizer = SFSpeechRecognizer(locale: Locale(identifier: language))
    openRecognitionStream()
    isRecording = true
    startTimer(summaryInterval: 3_600)
    let slot = recognitionRequestSlot
    Task.detached {
      guard let file = try? AVAudioFile(forReading: url) else { return }
      let frames = AVAudioFrameCount(file.processingFormat.sampleRate / 10)
      while file.framePosition < file.length,
        let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames),
        (try? file.read(into: buffer, frameCount: frames)) != nil
      {
        slot.append(buffer)
        try? await Task.sleep(for: .milliseconds(100))
      }
    }
  }

  /// 模拟一段会议：音量按说话节奏起伏，每隔几秒逐字吐出一句转写。不写音频文件。
  fileprivate func startSimulation(meetingID: UUID, timelineOffset: TimeInterval) {
    liveTranscript = ""
    liveParagraphs = []
    elapsedSeconds = 0
    summaryTick = 0
    activeMeetingID = meetingID
    self.timelineOffset = max(0, timelineOffset)
    audioURL = nil
    isMicrophoneSilent = false
    isPaused = false
    isRecording = true
    speechRetry = SpeechRetryPolicy()
    if UITestingLauncher.simulatesSpeechFailure {
      // 走真实的归类与重试节奏，只是不出字。
      let error = NSError(domain: "kLSRErrorDomain", code: 300)
      for _ in 0..<2 {
        speechRetry.streamEnded(issue: .classify(error), producedText: false, streamAge: 0, now: .now)
      }
    }
    let script = UITestingLauncher.simulatesSpeechFailure ? [] : [
      "好，我们开始今天的同步，先看一下上周的上线情况。",
      "登录改版已经全量，转化率比改版前提升了大概百分之八。",
      "接下来要解决安卓低端机上的首屏卡顿，目标是两周内降到一秒以内。",
      "这件事由周哲负责，周五前给出排查结论。",
    ]
    simulationTask = Task { [weak self] in
      var tick = 0
      var line = 0
      var shown = 0
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(100))
        guard let self, !Task.isCancelled else { return }
        guard !self.isPaused else { continue }
        tick += 1
        let speaking = line < script.count
        let wave = (sin(Double(tick) * 0.9) + sin(Double(tick) * 0.37)) * 0.25 + 0.5
        self.inputLevel = Float(speaking ? 0.15 + wave * 0.6 : 0.03)
        if tick % 10 == 0 { self.elapsedSeconds += 1 }
        guard speaking, tick % 2 == 0 else { continue }
        let sentence = Array(script[line])
        shown = min(sentence.count, shown + 2)
        let start = self.timelineOffset + TimeInterval(line * 6)
        let paragraph = NaturalTranscriptParagraph(
          id: self.liveParagraphs.indices.contains(line) ? self.liveParagraphs[line].id : UUID(),
          startTime: start,
          endTime: start + 5,
          speaker: "我",
          text: String(sentence.prefix(shown)),
          isFinal: shown == sentence.count
        )
        if self.liveParagraphs.indices.contains(line) {
          self.liveParagraphs[line] = paragraph
        } else {
          self.liveParagraphs.append(paragraph)
        }
        self.liveTranscript = self.liveParagraphs.map(\.text).joined(separator: "\n")
        if shown == sentence.count {
          line += 1
          shown = 0
        }
      }
    }
  }
}
#endif
