//
//  MeetingChatService.swift
//  MeetingAssistant
//
//  AI 问答复用已启用的在线纪要模型（OpenAI 兼容 chat/completions）回答关于
//  当前会议的问题：只发送纪要与转录文本（绝不发送音频），按会议在内存中
//  维护会话；回答以 SSE 流式接收，渲染层做打字机平滑（对标桌面端观感：
//  约 40 字/秒起步、随缓冲增大提速、160 字/秒封顶，标点处自然小停顿），
//  传输层剥离思维链，不提供思考过程展示。回答里的 [mm:ss] / [h:mm:ss] 时间戳
//  解析为可点按的回链（跳到原文播放位置）；支持停止生成（保留已生成内容）、
//  失败重试与把失败的问题放回输入框（与桌面端 ChatPanel 一致）。
//  所属层：服务层（@Observable 会话存储 + 流式网络调用）。
//

import Foundation
import Observation

// MARK: - 错误定义

/// AI 问答失败的具体原因。
enum MeetingChatError: LocalizedError {
  case notConfigured
  case missingAPIKey
  case invalidEndpoint
  case busyStreaming
  case invalidResponse
  case server(String)

  var errorDescription: String? {
    switch self {
    case .notConfigured:
      "AI 问答需要在线模型。请在「设置 → AI 总结」选择在线服务并完成配置。"
    case .missingAPIKey:
      "请先在「设置 → AI 总结」保存 API Key。"
    case .invalidEndpoint:
      "模型地址无效，请检查设置中的 Base URL。"
    case .busyStreaming:
      "正在回答上一个问题…"
    case .invalidResponse:
      "模型返回内容无法解析，请稍后重试。"
    case .server(let message):
      message
    }
  }
}

// MARK: - 会话模型

/// 一轮问答（用户提问或助手回答）。
struct ChatTurn: Identifiable, Equatable {
  /// 稳定标识（列表动画与定位）。
  let id: UUID
  /// 角色：user / assistant。
  let role: String
  /// 完整目标文本（流式写入完成后即最终内容）。
  private(set) var targetText: String
  /// 打字机已铺出的可见文本。
  private(set) var displayedText: String
  /// 是否仍在流式接收中。
  private(set) var isStreaming: Bool
  /// 用户主动停止：保留已生成内容，按正常结束呈现（不是错误）。
  private(set) var isStopped = false

  init(
    id: UUID = UUID(),
    role: String,
    text: String = "",
    isStreaming: Bool = false
  ) {
    self.id = id
    self.role = role
    self.targetText = text
    self.displayedText = text
    self.isStreaming = isStreaming
  }

  /// 流式追加目标文本（渲染层按打字机节奏消费）。
  mutating func appendTarget(_ delta: String) {
    targetText += delta
  }

  /// 直接写入目标与可见文本（用户提问等无需铺字场景）。
  mutating func complete(_ text: String) {
    targetText = text
    displayedText = text
    isStreaming = false
  }

  /// 打字机步进：从目标文本再铺出一个字符，返回该字符（供标点停顿判断）。
  mutating func revealOneCharacter() -> Character? {
    guard displayedText.count < targetText.count else { return nil }
    let next = targetText[targetText.index(targetText.startIndex, offsetBy: displayedText.count)]
    displayedText.append(next)
    return next
  }

  /// 剩余待铺字数（驱动提速曲线）。
  var remainingBuffer: Int {
    targetText.count - displayedText.count
  }

  /// 结束接收（打字机仍可继续消费剩余缓冲）。
  mutating func finishStreaming() {
    isStreaming = false
  }

  /// 用户停止：截掉仍在缓冲里的尾巴，只保留已经铺出的内容。
  mutating func stop() {
    targetText = displayedText
    isStreaming = false
    isStopped = true
  }

  static func == (lhs: ChatTurn, rhs: ChatTurn) -> Bool {
    lhs.id == rhs.id
      && lhs.role == rhs.role
      && lhs.targetText == rhs.targetText
      && lhs.displayedText == rhs.displayedText
      && lhs.isStreaming == rhs.isStreaming
      && lhs.isStopped == rhs.isStopped
  }
}

// MARK: - 打字机节奏

/// 打字机节奏计算（纯函数，便于单测）。
enum TypewriterPacing {
  /// 基础速度（字/秒）。
  static let baseCharactersPerSecond: Double = 40
  /// 封顶速度（字/秒）。
  static let maxCharactersPerSecond: Double = 160
  /// 句末标点停顿（毫秒）。
  static let sentencePauseMilliseconds: Double = 120
  /// 句中标点停顿（毫秒）。
  static let clausePauseMilliseconds: Double = 40
  /// 每档缓冲对应提速（字/秒/字缓冲）。
  private static let rampPerBufferedCharacter: Double = 1.2

  /// 按剩余缓冲量计算当前铺字速度：40 起步、随缓冲线性提速、160 封顶。
  static func charactersPerSecond(buffer: Int) -> Double {
    guard buffer > 0 else { return 0 }
    return min(
      maxCharactersPerSecond,
      baseCharactersPerSecond + Double(buffer) * rampPerBufferedCharacter
    )
  }

  /// 刚铺出的字符若为标点，返回应停顿的毫秒数。
  static func pauseMilliseconds(after character: Character) -> Double? {
    switch character {
    case "。", "！", "？", "…", "；", ".", "!", "?", ";":
      sentencePauseMilliseconds
    case "，", "、", "：", ",", ":":
      clausePauseMilliseconds
    default:
      nil
    }
  }
}

// MARK: - 会话存储

/// AI 问答会话存储：按会议 ID 在内存中维护多轮对话，并驱动打字机铺字。
@MainActor
@Observable
final class MeetingChatStore {
  /// 各会议的会话（内存态，退出即清）。
  private(set) var sessions: [UUID: [ChatTurn]] = [:]
  /// 正在流式接收的会议集合（每会议同时只允许一条在途回答）。
  private(set) var streamingMeetingIDs: Set<UUID> = []
  /// 各会议最近一次失败（问题原文 + 原因），供「重试」与把问题放回输入框。
  private(set) var failures: [UUID: ChatFailure] = [:]
  /// 在途回答的网络 Task（停止时取消）。
  @ObservationIgnored private var streamTasks: [UUID: Task<Void, Error>] = [:]
  /// 在途回答的轮次 ID（停止时截断打字机）。
  @ObservationIgnored private var activeAnswerIDs: [UUID: UUID] = [:]
  /// 用户点了「停止」的会议：区分主动停止与真实失败。
  @ObservationIgnored private var stopRequestedMeetingIDs: Set<UUID> = []

  /// 指定会议是否正在作答。
  func isStreaming(_ meetingID: UUID) -> Bool {
    streamingMeetingIDs.contains(meetingID)
  }

  /// 指定会议最近一次失败（无则 nil）。
  func failure(for meetingID: UUID) -> ChatFailure? {
    failures[meetingID]
  }

  /// 清除失败提示（重试或用户改问时）。
  func clearFailure(for meetingID: UUID) {
    failures[meetingID] = nil
  }

  /// 停止当前回答：取消网络请求并截断打字机，已生成内容保留并标「已停止」。
  func stop(meetingID: UUID) {
    guard streamingMeetingIDs.contains(meetingID) else { return }
    stopRequestedMeetingIDs.insert(meetingID)
    streamTasks[meetingID]?.cancel()
    if let answerID = activeAnswerIDs[meetingID],
      var turns = sessions[meetingID],
      let index = turns.firstIndex(where: { $0.id == answerID })
    {
      turns[index].stop()
      sessions[meetingID] = turns
    }
  }

  /// 「重新提问」：移除最后一轮被停止的问答，返回原问题供原样重发。
  func takeStoppedExchange(for meetingID: UUID) -> String? {
    guard
      !streamingMeetingIDs.contains(meetingID),
      var turns = sessions[meetingID],
      let last = turns.last, last.role == "assistant", last.isStopped
    else { return nil }
    turns.removeLast()
    guard let question = turns.last, question.role == "user" else {
      sessions[meetingID] = turns
      return nil
    }
    turns.removeLast()
    sessions[meetingID] = turns
    return question.targetText
  }

  /// 指定会议的会话（无则空数组，供视图读取）。
  func turns(for meetingID: UUID) -> [ChatTurn] {
    sessions[meetingID] ?? []
  }

  /// 清空指定会议的会话（作答中清空：在途请求照常收尾，停止仍可用）。
  func clearSession(for meetingID: UUID) {
    sessions[meetingID] = nil
    failures[meetingID] = nil
  }

  /// 提问并向在线模型流式获取回答；回答经打字机平滑逐步可见。
  ///
  /// - Parameters:
  ///   - question: 用户问题。
  ///   - meeting: 当前会议（提供标题、参与者、目标、笔记、纪要与转录上下文）。
  ///   - liveParagraphs: 录音中尚未落盘的实时段落（可为空）。
  ///   - preferences: 纪要 Provider 配置（问答与纪要共用同一在线模型）。
  /// - 失败时：移除这一问一答，记下失败（问题原文 + 原因）后抛出；用户停止不算失败。
  /// - 副作用：网络流式调用；写入会话存储；启动打字机 Task。
  func send(
    question: String,
    meeting: MeetingRecord,
    liveParagraphs: [NaturalTranscriptParagraph] = [],
    preferences: AppPreferences
  ) async throws {
    let meetingID = meeting.id
    guard !streamingMeetingIDs.contains(meetingID) else {
      throw MeetingChatError.busyStreaming
    }
    failures[meetingID] = nil
    do {
      try await performSend(
        question: question,
        meeting: meeting,
        liveParagraphs: liveParagraphs,
        preferences: preferences
      )
    } catch {
      failures[meetingID] = ChatFailure(question: question, message: error.localizedDescription)
      throw error
    }
  }

  private func performSend(
    question: String,
    meeting: MeetingRecord,
    liveParagraphs: [NaturalTranscriptParagraph],
    preferences: AppPreferences
  ) async throws {
    let meetingID = meeting.id

    // 配置门槛：问答复用纪要的在线模型；未配置时给出可行动的错误。
    guard preferences.summaryProvider == .openAICompatible else {
      throw MeetingChatError.notConfigured
    }
    guard
      let apiKey = try KeychainService().load(
        account: KeychainService.summaryAPIKeyAccount
      ),
      !apiKey.isEmpty
    else {
      throw MeetingChatError.missingAPIKey
    }
    guard
      let endpoint = Self.endpoint(
        baseURL: preferences.summaryBaseURL,
        path: "chat/completions"
      )
    else {
      throw MeetingChatError.invalidEndpoint
    }
    try await RemoteAIConsent.shared.require(.text, baseURL: preferences.summaryBaseURL)
    // 等待同意期间可能已有另一条提问开始作答。
    guard !streamingMeetingIDs.contains(meetingID) else {
      throw MeetingChatError.busyStreaming
    }

    // 记录用户提问（立即可见，不铺字）。
    var history = turns(for: meetingID)
    let questionTurn = ChatTurn(role: "user", text: question)
    history.append(questionTurn)
    let answerTurn = ChatTurn(role: "assistant", text: "", isStreaming: true)
    history.append(answerTurn)
    sessions[meetingID] = history
    streamingMeetingIDs.insert(meetingID)
    stopRequestedMeetingIDs.remove(meetingID)

    let answerID = answerTurn.id
    activeAnswerIDs[meetingID] = answerID
    defer {
      streamingMeetingIDs.remove(meetingID)
      streamTasks[meetingID] = nil
      activeAnswerIDs[meetingID] = nil
      stopRequestedMeetingIDs.remove(meetingID)
    }

    // 上下文：系统提示 + 会议元信息、纪要与带时间戳的转录（保留最近 400 段）。
    let context = Self.chatSystemPrompt(
      ChatMeetingContext(meeting: meeting, liveParagraphs: liveParagraphs)
    )
    // 对话历史：近 8 轮（更早的轮次省略，避免上下文膨胀）；不带空白/被停止的空回答。
    let historyMessages: [ChatCompletionMessage] = [
      ChatCompletionMessage(role: "system", content: context)
    ] + history.dropLast(2).filter { !$0.targetText.isEmpty }.suffix(8).map { turn in
      ChatCompletionMessage(role: turn.role, content: turn.targetText)
    } + [ChatCompletionMessage(role: "user", content: question)]
    let model = preferences.summaryModel

    // 网络流放进独立 Task：「停止」取消它即可中止请求。
    let streamTask = Task<Void, Error> { @MainActor [weak self] in
      guard let self else { return }
      let bytes = try await Self.openAnswerStream(
        endpoint: endpoint, apiKey: apiKey, model: model, messages: historyMessages)
      try await self.streamAnswer(bytes, meetingID: meetingID, answerID: answerID)
    }
    streamTasks[meetingID] = streamTask
    do {
      try await streamTask.value
      if stopRequestedMeetingIDs.contains(meetingID) {
        markStopped(meetingID: meetingID, turnID: answerID)
        return
      }
      finishTurn(meetingID: meetingID, turnID: answerID)
    } catch {
      // 主动停止是用户的决定，不是失败：保留已生成内容并标「已停止」。
      if stopRequestedMeetingIDs.contains(meetingID) || Self.isCancellation(error) {
        markStopped(meetingID: meetingID, turnID: answerID)
        return
      }
      finishTurn(meetingID: meetingID, turnID: answerID)
      // 已铺出内容的中断不报错（内容仍可读）；空白失败移除这一问一答并抛出，
      // 由界面把问题放回输入框、提供重试。
      let hasContent = (sessions[meetingID] ?? []).contains {
        $0.id == answerID && !$0.targetText.isEmpty
      }
      if !hasContent {
        sessions[meetingID]?.removeAll { $0.id == answerID || $0.id == questionTurn.id }
        throw error
      }
    }
  }

  /// 发起问答请求并返回成功响应的字节流；可选参数按模型能力发送，
  /// 被 400/422 拒绝时去掉报错点名的参数重试（每次至少少一个，必然结束）。
  static func openAnswerStream(
    endpoint: URL,
    apiKey: String,
    model: String,
    messages: [ChatCompletionMessage],
    session: URLSession = .shared
  ) async throws -> URLSession.AsyncBytes {
    var options = ChatRequestOptions.make(model: model, temperature: 0.4, stream: true)
    while true {
      var request = URLRequest(url: endpoint)
      request.httpMethod = "POST"
      request.timeoutInterval = 90
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
      request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
      request.httpBody = try JSONEncoder().encode(
        ChatCompletionRequestBody(model: model, messages: messages, options: options))

      let (bytes, response) = try await session.bytes(for: request)
      guard let http = response as? HTTPURLResponse else {
        throw MeetingChatError.invalidResponse
      }
      if (200..<300).contains(http.statusCode) { return bytes }

      var serverText = ""
      for try await line in bytes.lines {
        serverText += line
        if serverText.count > 4_000 { break }
      }
      if let next = options.fallback(status: http.statusCode, body: serverText) {
        options = next
        continue
      }
      let reason = ModelRetirement.requestFailure(
        status: http.statusCode, body: serverText, endpoint: endpoint, model: model)
        ?? (serverText.isEmpty ? "请稍后重试" : String(serverText.prefix(200)))
      throw MeetingChatError.server("问答请求失败（\(http.statusCode)）：\(reason)")
    }
  }

  /// 读取回答并把正文增量交给打字机；响应不是 SSE 时按整包 JSON 解析。
  private func streamAnswer(
    _ bytes: URLSession.AsyncBytes, meetingID: UUID, answerID: UUID
  ) async throws {
    var stripReasoning = ThinkingStreamStripper()
    var wholeBody = ""
    var sawSSE = false
    var sawAnyContent = false
    for try await rawLine in bytes.lines {
      try Task.checkCancellation()
      let line = rawLine.trimmingCharacters(in: .whitespaces)
      guard !line.isEmpty else { continue }
      guard line.hasPrefix("data:") else {
        if !sawSSE { wholeBody += line + "\n" }
        continue
      }
      sawSSE = true
      let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
      if payload == "[DONE]" { break }
      guard
        let data = payload.data(using: .utf8),
        let chunk = try? JSONDecoder().decode(
          Self.StreamChunk.self, from: data
        ),
        let delta = chunk.choices.first?.delta?.content,
        !delta.isEmpty
      else { continue }
      sawAnyContent = true
      // 传输层剥离思维链；正文增量追加到目标文本，由打字机消费。
      if let visible = stripReasoning.push(delta) {
        appendToTurn(meetingID: meetingID, turnID: answerID, delta: visible)
      }
    }
    try Task.checkCancellation()
    // 最小请求体不带 stream，部分网关也会忽略它：此时响应是整包 JSON。
    if !sawSSE, let answer = Self.wholeAnswer(from: wholeBody) {
      sawAnyContent = true
      if let visible = stripReasoning.push(answer) {
        appendToTurn(meetingID: meetingID, turnID: answerID, delta: visible)
      }
    }
    // 收尾：冲刷半截思维链标记。
    if let tail = stripReasoning.flush() {
      appendToTurn(meetingID: meetingID, turnID: answerID, delta: tail)
    }
    if !sawAnyContent, !sawSSE {
      throw MeetingChatError.invalidResponse
    }
    if !sawAnyContent, sawSSE {
      // SSE 通了但没有 delta：可能是网关把整包塞进一行 data。
      appendToTurn(
        meetingID: meetingID,
        turnID: answerID,
        delta: "（模型没有返回内容，请换个问法试试）"
      )
    }
  }

  /// 是否为取消类错误（Task 取消或 URLSession 取消）。
  private static func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    if let urlError = error as? URLError, urlError.code == .cancelled { return true }
    return false
  }

  /// 把回答标记为已停止（截断未铺出的缓冲）。
  private func markStopped(meetingID: UUID, turnID: UUID) {
    guard var turns = sessions[meetingID],
      let index = turns.firstIndex(where: { $0.id == turnID })
    else { return }
    turns[index].stop()
    sessions[meetingID] = turns
  }

  // MARK: - 打字机驱动

  /// 为目标回答追加流式增量（打字机目标文本）。
  private func appendToTurn(meetingID: UUID, turnID: UUID, delta: String) {
    guard var turns = sessions[meetingID] else { return }
    guard let index = turns.firstIndex(where: { $0.id == turnID }),
      !turns[index].isStopped
    else { return }
    turns[index].appendTarget(delta)
    sessions[meetingID] = turns
    // 首个增量到达时启动该轮的打字机 Task（每轮一个）。
    startTypewriterIfNeeded(meetingID: meetingID, turnID: turnID)
  }

  /// 结束流式接收（打字机继续消费缓冲直到铺完）。
  private func finishTurn(meetingID: UUID, turnID: UUID) {
    guard var turns = sessions[meetingID] else { return }
    guard let index = turns.firstIndex(where: { $0.id == turnID }) else { return }
    turns[index].finishStreaming()
    sessions[meetingID] = turns
  }

  /// 正在铺字的轮次（防重复启动）。
  @ObservationIgnored private var typewriterTurnIDs: Set<UUID> = []

  /// 打字机基础节拍（毫秒）：每拍按当前速度铺 1~N 个字符。
  private static let tickMilliseconds: Double = 24

  /// 启动一轮回答的打字机 Task；铺完（缓冲耗尽且已结束流式）自动退出。
  private func startTypewriterIfNeeded(meetingID: UUID, turnID: UUID) {
    guard !typewriterTurnIDs.contains(turnID) else { return }
    typewriterTurnIDs.insert(turnID)
    Task { @MainActor [weak self] in
      defer { self?.typewriterTurnIDs.remove(turnID) }
      while let self, !Task.isCancelled {
        guard var turns = self.sessions[meetingID],
          let index = turns.firstIndex(where: { $0.id == turnID })
        else { return }
        var turn = turns[index]
        guard turn.remainingBuffer > 0 else {
          // 缓冲暂时耗尽：流式仍在进行就等新增量，已收尾则结束。
          if turn.isStreaming {
            try? await Task.sleep(for: .milliseconds(60))
            continue
          }
          return
        }
        // 每拍铺出的字符数由当前速度决定：40 字/秒 ≈ 每拍 1 字，
        // 缓冲增大提速后每拍多字，从而真正达到 160 字/秒封顶。
        let speed = TypewriterPacing.charactersPerSecond(
          buffer: turn.remainingBuffer
        )
        let perTick = max(
          1,
          Int((speed * Self.tickMilliseconds / 1_000).rounded())
        )
        var pause: Double = 0
        for _ in 0..<perTick {
          if let character = turn.revealOneCharacter() {
            pause = TypewriterPacing.pauseMilliseconds(after: character) ?? 0
          } else { break }
        }
        turns[index] = turn
        self.sessions[meetingID] = turns
        try? await Task.sleep(
          for: .milliseconds(Self.tickMilliseconds + pause)
        )
      }
    }
  }

  // MARK: - 上下文构造

  /// 组装问答上下文：角色定位 + 会议元信息 + 纪要 + 转录（截尾）。
  nonisolated static func meetingContext(
    title: String,
    summary: String,
    decisions: String,
    transcript: String,
    summaryLimit: Int = 4_000,
    transcriptLimit: Int = 12_000
  ) -> String {
    func clamp(_ text: String, _ limit: Int) -> String {
      text.count <= limit ? text : "…\(text.suffix(limit))"
    }
    var parts: [String] = [
      "你是 MinuteFlow 的会议问答助手。只依据下面提供的会议纪要与转录回答问题；"
        + "用简体中文、简洁直接地回答；资料里没有的信息要明说不知道，不要编造。",
      "会议标题：\(title)",
    ]
    if !summary.isEmpty {
      parts.append("会议纪要：\n\(clamp(summary, summaryLimit))")
    }
    if !decisions.isEmpty {
      parts.append("决策：\n\(clamp(decisions, 2_000))")
    }
    if !transcript.isEmpty {
      parts.append("转录（可能截尾，仅保留最近部分）：\n\(clamp(transcript, transcriptLimit))")
    }
    if summary.isEmpty && transcript.isEmpty {
      parts.append("（本会议还没有纪要或转录内容，请如实告知用户先录音或导入音频。）")
    }
    return parts.joined(separator: "\n\n")
  }

  /// AI 问答系统提示词（与桌面端 buildChatSystemPrompt 对齐）：会议元信息、纪要与
  /// 「[mm:ss] 发言人：文本」转录行；要求回答在相应句末附原文时间戳，界面把它们变成回链。
  nonisolated static func chatSystemPrompt(_ context: ChatMeetingContext) -> String {
    func clamp(_ text: String, _ limit: Int) -> String {
      text.count <= limit ? text : "\(text.prefix(limit))…"
    }
    func orPlaceholder(_ text: String, _ placeholder: String) -> String {
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? placeholder : trimmed
    }
    var summaryParts: [String] = []
    if !context.summary.isEmpty { summaryParts.append(clamp(context.summary, 6_000)) }
    if !context.decisions.isEmpty { summaryParts.append("决策：\n\(clamp(context.decisions, 2_000))") }
    if !context.openQuestions.isEmpty {
      summaryParts.append("未决问题：\n\(clamp(context.openQuestions, 2_000))")
    }
    if !context.actionItems.isEmpty {
      summaryParts.append("行动项：\n" + context.actionItems.prefix(40).joined(separator: "\n"))
    }
    return [
      "你是 MinuteFlow 的会议问答助手，根据下方会议材料回答用户关于这场会议的问题。",
      "要求：使用简体中文；优先依据会议内容作答，条目简短；引用发言时注明发言人；",
      "会议材料中没有的信息要明确说明“会议中没有提到”，不要编造。",
      "下方转写每行以 [mm:ss] 开头。回答涉及具体发言、决定或行动项时，在相应句子末尾附上原文时间戳，"
        + "格式严格为 [mm:ss]（长会议可用 [h:mm:ss]），界面会把它们变成可点击的回链；"
        + "只引用转写里真实出现过的时间戳，不要推测或编造。",
      "回答行动项时说明负责人与截止时间，材料里没写的用「待确认」标注。",
      "回答可用简短列表和加粗组织内容，不要输出表格、HTML 或长代码块。",
      "会议标题：\(context.title)",
      "参与者：\(context.participants.joined(separator: "、"))",
      "会议目标：\(orPlaceholder(context.goal, "（未填写）"))",
      "个人笔记：\(orPlaceholder(clamp(context.notes, 3_000), "（无）"))",
      "当前会议纪要：\(summaryParts.isEmpty ? "（尚未生成）" : summaryParts.joined(separator: "\n\n"))",
      "转写记录：",
      transcriptContextText(context.transcriptLines),
    ].joined(separator: "\n")
  }

  /// 转写 → 「[mm:ss] 发言人：文本」行；长会议只保留最近 `cap` 段并注明截断（与桌面端一致）。
  nonisolated static func transcriptContextText(
    _ lines: [ChatTranscriptLine],
    cap: Int = 400
  ) -> String {
    guard !lines.isEmpty else { return "（本场会议还没有转写内容。）" }
    let kept = lines.count > cap ? Array(lines.suffix(cap)) : lines
    let body = kept.map { line in
      "[\(ChatCitationParser.label(for: line.startTime))] \(line.speaker)：\(line.text)"
    }.joined(separator: "\n")
    return lines.count > cap
      ? "（仅保留最近 \(cap) 段，此前还有 \(lines.count - cap) 段。）\n\(body)"
      : body
  }

  // MARK: - 响应 DTO

  /// 非流式响应（choices[0].message.content）。
  private struct WholeResponse: Decodable {
    struct Choice: Decodable {
      struct Message: Decodable {
        let content: String?
      }
      let message: Message?
    }
    let choices: [Choice]
  }

  /// 从整包 JSON 响应取回答正文；不是该格式或内容为空时返回 nil。
  static func wholeAnswer(from body: String) -> String? {
    guard
      let response = try? JSONDecoder().decode(WholeResponse.self, from: Data(body.utf8)),
      let content = response.choices.first?.message?.content,
      !content.isEmpty
    else { return nil }
    return content
  }

  /// SSE 增量块（choices[0].delta.content）。
  struct StreamChunk: Decodable {
    struct Choice: Decodable {
      struct Delta: Decodable {
        let content: String?
      }
      let delta: Delta?
    }
    let choices: [Choice]
  }

  /// 把 Base URL 归一化为 …/<path> 端点（容忍末尾斜杠与已带路径）。
  static func endpoint(baseURL: String, path: String) -> URL? {
    guard
      var components = URLComponents(
        string: baseURL.trimmingCharacters(in: .whitespacesAndNewlines))
    else {
      return nil
    }
    var currentPath = components.path
    if !currentPath.hasSuffix("/") {
      currentPath += "/"
    }
    if !currentPath.hasSuffix("\(path)/") && !currentPath.hasSuffix(path) {
      currentPath += path
    }
    components.path = currentPath
    return components.url
  }
}

// MARK: - 思维链剥离

/// 流式 <think> 剥离器：增量到达时状态机过滤，防内联思维链泄入正文。
struct ThinkingStreamStripper {
  /// 累积未判定的尾部（可能是不完整标记）。
  private var pending = ""
  /// 是否处于 <think>…</think> 区间内。
  private var insideThinking = false

  /// 输入一个增量，返回应显示的正文部分（无可显示内容时为 nil）。
  mutating func push(_ delta: String) -> String? {
    pending += delta
    var output = ""
    loop: while true {
      if insideThinking {
        guard let range = pending.range(of: "</think>") else {
          // 尾部可能是没到齐的结束标记，保留不确定区，其余按思维链吞掉。
          let keep = Self.partialSuffixLength(of: "</think>", in: pending)
          if keep < pending.count {
            pending.removeFirst(pending.count - keep)
          }
          break loop
        }
        pending.removeSubrange(..<range.upperBound)
        insideThinking = false
      } else {
        guard let range = pending.range(of: "<think>") else {
          let keep = Self.partialSuffixLength(of: "<think>", in: pending)
          if keep < pending.count {
            output += String(pending.dropLast(keep))
            pending = String(pending.suffix(keep))
          }
          break loop
        }
        output += String(pending[..<range.lowerBound])
        pending.removeSubrange(..<range.upperBound)
        insideThinking = true
      }
    }
    return output.isEmpty ? nil : output
  }

  /// 流结束时冲刷：闭合区外的残留即正文返回；未闭合的思维链整段丢弃。
  mutating func flush() -> String? {
    if insideThinking {
      pending = ""
      return nil
    }
    let result = pending
    pending = ""
    return result.isEmpty ? nil : result
  }

  /// 计算文本尾部与 `marker` 前缀匹配的最长字符数（保留不确定区用）。
  private static func partialSuffixLength(of marker: String, in text: String) -> Int {
    let characters = Array(text)
    guard !characters.isEmpty else { return 0 }
    var best = 0
    for length in 1...min(marker.count, characters.count) {
      let suffix = String(characters[(characters.count - length)...])
      if marker.hasPrefix(suffix) {
        best = length
      }
    }
    return best
  }
}

// MARK: - 失败记录

/// 一次失败的提问：问题原文（放回输入框 / 重试）与面向用户的原因。
struct ChatFailure: Identifiable, Equatable {
  let id = UUID()
  let question: String
  let message: String
}

// MARK: - 问答上下文

/// 一行转写上下文（会议时间轴秒数 + 发言人 + 文本）。
struct ChatTranscriptLine: Equatable {
  let startTime: TimeInterval
  let speaker: String
  let text: String
}

/// 问答上下文的纯数据快照（与桌面端 chat:send 的 context 同构）。
struct ChatMeetingContext: Equatable {
  var title: String
  var participants: [String]
  var goal: String
  var notes: String
  var summary: String
  var decisions: String
  var openQuestions: String
  var actionItems: [String]
  var transcriptLines: [ChatTranscriptLine]
}

extension ChatMeetingContext {
  /// 从会议模型（及录音中尚未落盘的实时段落）构造上下文。
  @MainActor
  init(meeting: MeetingRecord, liveParagraphs: [NaturalTranscriptParagraph] = []) {
    let stored = meeting.orderedSegments
    let storedIDs = Set(stored.map(\.id))
    let storedLines = stored.map {
      ChatTranscriptLine(startTime: $0.startTime, speaker: $0.speaker, text: $0.text)
    }
    let liveLines = liveParagraphs
      .filter { !storedIDs.contains($0.id) }
      .map { ChatTranscriptLine(startTime: $0.startTime, speaker: $0.speaker, text: $0.text) }
    let dateFormatter = DateFormatter()
    dateFormatter.dateFormat = "M月d日"
    self.init(
      title: meeting.title,
      participants: meeting.participants,
      goal: meeting.goal,
      notes: meeting.personalNotes,
      summary: meeting.summaryText,
      decisions: meeting.decisionsText,
      openQuestions: meeting.openQuestionsText,
      actionItems: meeting.orderedActionItems.map { item in
        let owner = item.owner.trimmingCharacters(in: .whitespacesAndNewlines)
        let due = item.dueDate.map { dateFormatter.string(from: $0) } ?? "待确认"
        return "- \(item.title)（负责人：\(owner.isEmpty ? "待确认" : owner)；截止：\(due)）"
      },
      transcriptLines: (storedLines + liveLines).sorted { $0.startTime < $1.startTime }
    )
  }
}

// MARK: - 时间戳回链

/// 回答里的 [mm:ss] / [h:mm:ss] 时间戳解析（与桌面端 CITATION_PATTERN 一致）。
enum ChatCitationParser {
  /// 回链 URL 的 scheme（只在应用内由 OpenURLAction 消费）。
  static let urlScheme = "minuteflow-cite"

  /// 一段回答切成的片段：普通文本或时间戳引用。
  enum Piece: Equatable {
    case text(String)
    case citation(label: String, seconds: TimeInterval)
  }

  private static let pattern = try! NSRegularExpression(
    pattern: #"\[(\d{1,2}:\d{2}(?::\d{2})?)\]"#
  )

  /// 秒 → 引用标签：一小时内 mm:ss，否则 h:mm:ss（与上下文转录行格式一致）。
  static func label(for seconds: TimeInterval) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    let hours = total / 3_600
    let minutes = (total % 3_600) / 60
    let secs = total % 60
    if hours > 0 {
      return String(format: "%d:%02d:%02d", hours, minutes, secs)
    }
    return String(format: "%02d:%02d", minutes, secs)
  }

  /// 标签 → 秒；分/秒越界（如 12:75）视为不是时间戳。
  static func seconds(from label: String) -> TimeInterval? {
    let parts = label.split(separator: ":").map { Int($0) }
    guard parts.allSatisfy({ $0 != nil }) else { return nil }
    let values = parts.compactMap { $0 }
    switch values.count {
    case 2:
      guard values[1] < 60 else { return nil }
      return TimeInterval(values[0] * 60 + values[1])
    case 3:
      guard values[1] < 60, values[2] < 60 else { return nil }
      return TimeInterval(values[0] * 3_600 + values[1] * 60 + values[2])
    default:
      return nil
    }
  }

  /// 找出文本中全部有效引用：(在文本中的范围, 标签, 秒)。
  static func matches(in text: String) -> [(range: Range<String.Index>, label: String, seconds: TimeInterval)] {
    let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
    return pattern.matches(in: text, range: nsRange).compactMap { match in
      guard
        let whole = Range(match.range, in: text),
        let inner = Range(match.range(at: 1), in: text)
      else { return nil }
      let label = String(text[inner])
      guard let seconds = seconds(from: label) else { return nil }
      return (whole, label, seconds)
    }
  }

  /// 把文本切成普通文本与引用片段（保持原顺序，不丢字）。
  static func pieces(in text: String) -> [Piece] {
    var result: [Piece] = []
    var cursor = text.startIndex
    for match in matches(in: text) {
      if cursor < match.range.lowerBound {
        result.append(.text(String(text[cursor..<match.range.lowerBound])))
      }
      result.append(.citation(label: match.label, seconds: match.seconds))
      cursor = match.range.upperBound
    }
    if cursor < text.endIndex {
      result.append(.text(String(text[cursor...])))
    }
    return result
  }

  /// 回链 URL：minuteflow-cite://seek?t=<秒>。
  static func url(for seconds: TimeInterval) -> URL? {
    URL(string: "\(urlScheme)://seek?t=\(Int(seconds))")
  }

  /// 从回链 URL 取回秒数；不是回链返回 nil。
  static func seconds(from url: URL) -> TimeInterval? {
    guard url.scheme == urlScheme,
      let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?
        .queryItems?.first(where: { $0.name == "t" })?.value,
      let seconds = TimeInterval(value)
    else { return nil }
    return seconds
  }

  /// 回答渲染：行内 Markdown（加粗/斜体/代码）+ 时间戳变成回链（显示为不带括号的时间）。
  static func attributedAnswer(_ text: String) -> AttributedString {
    var result =
      (try? AttributedString(
        markdown: text,
        options: AttributedString.MarkdownParsingOptions(
          interpretedSyntax: .inlineOnlyPreservingWhitespace,
          failurePolicy: .returnPartiallyParsedIfPossible
        )
      )) ?? AttributedString(text)
    let plain = String(result.characters)
    let found = matches(in: plain)
    // 倒序替换，前面的字符偏移不受影响。
    for match in found.reversed() {
      let lower = plain.distance(from: plain.startIndex, to: match.range.lowerBound)
      let length = plain.distance(from: match.range.lowerBound, to: match.range.upperBound)
      let start = result.characters.index(result.characters.startIndex, offsetBy: lower)
      let end = result.characters.index(start, offsetBy: length)
      var link = AttributedString(match.label)
      link.link = url(for: match.seconds)
      result.replaceSubrange(start..<end, with: link)
    }
    return result
  }
}
