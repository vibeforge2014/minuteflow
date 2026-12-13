//
//  MeetingChatPanelView.swift
//  MeetingAssistant
//
//  AI 问答面板：基于当前会议的纪要与转录回答问题（复用已启用的在线纪要模型，
//  只发送文本上下文）。iPad 作为洞察面板第三标签，iPhone 作为详情分段之一。
//  回答以打字机平滑铺出，等待期间显示输入点动画；回答里的 [mm:ss] 时间戳可点按
//  跳到原文播放位置；可停止生成、失败重试（问题放回输入框）。未配置在线模型时给出
//  可行动的设置引导而不是静默失败。
//  所属层：视图层。
//

import SwiftUI

/// AI 问答面板：消息列表 + 输入栏。
struct MeetingChatPanelView: View {
  /// 会话存储（按会议维护问答历史与打字机状态）。
  @Environment(MeetingChatStore.self) private var chatStore
  /// 用户偏好（判断在线模型是否已配置）。
  @Environment(AppPreferences.self) private var preferences
  /// 录音协调器（录音中拼入实时转录上下文）。
  @Environment(RecordingCoordinator.self) private var recorder
  /// 全局 UI 状态（打开设置弹层）。
  @Environment(AppState.self) private var appState
  /// 回放播放器（时间戳回链跳转）。
  @Environment(MeetingPlayer.self) private var player
  /// iPhone 上「去设置」直接切底部设置 tab，避免 sheet 叠 sheet 还要多退一层。
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  /// 关闭包着本面板的弹层（iPhone 问答 sheet）。
  @Environment(\.dismiss) private var dismiss
  /// 目标会议。
  let meeting: MeetingRecord
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 输入框草稿。
  @State private var draft = ""
  /// 回链无法跳转等轻提示（inline 展示）。
  @State private var notice: String?

  /// 当前会议的会话轮次。
  private var turns: [ChatTurn] {
    chatStore.turns(for: meeting.id)
  }

  /// 本会议是否正在作答（网络请求在途；打字机收尾不算）。
  private var isAnswering: Bool {
    chatStore.isStreaming(meeting.id)
  }

  /// 最近一次失败（问题原文 + 原因）。
  private var failure: ChatFailure? {
    chatStore.failure(for: meeting.id)
  }

  /// 是否可发送（有草稿且当前没有在途回答）。
  private var canSend: Bool {
    !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !isAnswering
  }

  /// 在线模型是否已配置（问答与纪要共用）。
  private var isConfigured: Bool {
    preferences.summaryProvider == .openAICompatible
  }

  var body: some View {
    VStack(spacing: 0) {
      if !isConfigured {
        setupGuidance
      } else {
        panelHeader
        messageList
        modelSwitchBar
        inputBar
      }
    }
    .background(MeetingTheme.surface)
    // 失败不丢字：问题放回输入框（输入框已有新内容时不覆盖），可直接改后重发或点「重试」。
    .onChange(of: failure?.id) { _, _ in
      guard let failure, draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
      draft = failure.question
    }
    .onChange(of: meeting.id) { _, _ in
      notice = nil
    }
  }

  // MARK: - 面板页眉

  /// 面板页眉：副标题说明回答依据；有对话时提供「清空对话」。
  private var panelHeader: some View {
    HStack(alignment: .firstTextBaseline) {
      VStack(alignment: .leading, spacing: 2) {
        Text("AI 问答")
          .font(.headline)
        Text("基于本场会议的转写与纪要回答")
          .font(.caption)
          .foregroundStyle(.secondary)
      }
      Spacer()
      if !turns.isEmpty {
        Button {
          chatStore.clearSession(for: meeting.id)
        } label: {
          Image(systemName: "eraser")
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
        .accessibilityLabel("清空这场会议的问答记录")
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(MeetingTheme.surface)
    .overlay(alignment: .bottom) { Divider() }
  }

  // MARK: - 设置引导

  /// 未配置在线模型：可行动的空态（直达设置，不静默降级）。
  private var setupGuidance: some View {
    VStack(spacing: 14) {
      ContentUnavailableView {
        Label("AI 问答需要在线模型", systemImage: "sparkles")
      } description: {
        Text("问答与「AI 总结」共用同一个在线模型；配置后只发送当前会议的纪要与转录文本，绝不上传音频。")
      } actions: {
        Button("去设置") {
          if horizontalSizeClass == .compact {
            // iPhone：关掉问答 sheet 并切到底部设置 tab，不再 sheet 叠 sheet。
            dismiss()
            appState.selectedPhoneTab = .settings
          } else {
            appState.presentedSheet = .settings
          }
        }
        .buttonStyle(.borderedProminent)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  // MARK: - 消息列表

  /// 消息列表：气泡布局 + 等待输入点 + 空态引导。
  private var messageList: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(spacing: 12) {
          if turns.isEmpty {
            VStack(spacing: 12) {
              Label("", systemImage: "bubble.left.and.bubble.right")
                .labelStyle(.iconOnly)
                .font(.system(size: 28, weight: .medium))
                .foregroundStyle(MeetingTheme.primary)
              Text("问问这场会议的任何内容——重点、决定、待办，或者某段讨论的细节。")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
              // 猜你想问：从当前纪要内容推导，点按即发送（与桌面端一致）；
              // 会议还没有任何内容时不给建议，免得问出一串“没有提到”。
              VStack(spacing: 8) {
                ForEach(suggestedQuestions, id: \.self) { question in
                  Button {
                    send(question)
                  } label: {
                    Text(question)
                      .font(.subheadline)
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .padding(.horizontal, 12)
                      .padding(.vertical, 9)
                      .background(
                        MeetingTheme.surfaceRaised,
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                      )
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel("猜你想问：\(question)")
                }
              }
              .accessibilityElement(children: .contain)
              .accessibilityLabel("猜你想问")
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 36)
            .padding(.horizontal, 6)
          }

          ForEach(turns) { turn in
            ChatBubbleView(
              turn: turn,
              onRetryStopped: turn.id == turns.last?.id && turn.isStopped && !isAnswering
                ? { retryStopped() } : nil,
              onCite: openCitation
            )
            .id(turn.id)
            .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
          }

          if let failure {
            failureRow(failure)
              .id("chat-failure")
              .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
          }

          if let notice {
            Label(notice, systemImage: "info.circle")
              .font(.caption)
              .foregroundStyle(.secondary)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 14)
              .transition(.opacity)
          }
        }
        .padding(14)
        .padding(.bottom, 8)
      }
      .animation(reduceMotion ? nil : ContentMotion.content, value: failure?.id)
      .scrollDismissesKeyboard(.interactively)
      .defaultScrollAnchor(.bottom)
      // 新轮次或铺字推进时保持最底部可见（歌词式跟随）。
      .onChange(of: turns.map(\.id)) { _, _ in
        guard let last = turns.last else { return }
        if reduceMotion {
          proxy.scrollTo(last.id, anchor: .bottom)
        } else {
          withAnimation(ContentMotion.content) {
            proxy.scrollTo(last.id, anchor: .bottom)
          }
        }
      }
    }
  }

  // MARK: - 模型胶囊

  /// 输入区上方的模型胶囊（与桌面端 ChatPanel 同一契约）：显示问答正在复用的
  /// 「AI 总结」在线模型；iOS 为单配置，菜单提供直达设置的入口而不是档案列表。
  private var modelSwitchBar: some View {
    HStack {
      Menu {
        Button {
          openSettings()
        } label: {
          Label("在设置中管理服务…", systemImage: "slider.horizontal.3")
        }
      } label: {
        HStack(spacing: 5) {
          Circle()
            .fill(MeetingTheme.success)
            .frame(width: 6, height: 6)
          Text(modelDisplayName)
            .lineLimit(1)
          Text("在线")
            .font(.caption2.weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(MeetingTheme.primary.opacity(0.12), in: Capsule())
            .foregroundStyle(MeetingTheme.primary)
          Image(systemName: "chevron.down")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.tertiary)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(MeetingTheme.surfaceRaised, in: Capsule())
      }
      .accessibilityLabel("问答模型：\(modelDisplayName)，点按管理")
      Spacer()
    }
    .padding(.horizontal, 14)
    .padding(.top, 8)
  }

  /// 胶囊里显示的模型名：偏好里没填时退回「在线模型」占位。
  private var modelDisplayName: String {
    let name = preferences.summaryModel.trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty ? "在线模型" : name
  }

  /// 直达设置的路径与「去设置」引导一致：iPhone 切底部设置标签，iPad 弹设置 sheet。
  private func openSettings() {
    if horizontalSizeClass == .compact {
      dismiss()
      appState.selectedPhoneTab = .settings
    } else {
      appState.presentedSheet = .settings
    }
  }

  // MARK: - 输入栏

  /// 输入栏：多行输入 + 发送按钮；流式中禁用并显示忙碌态。
  private var inputBar: some View {
    HStack(alignment: .bottom, spacing: 10) {
      TextField("问一些关于这场会议的问题…", text: $draft, axis: .vertical)
        .textFieldStyle(.plain)
        .lineLimit(1...4)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
          MeetingTheme.surfaceRaised,
          in: RoundedRectangle(cornerRadius: 18, style: .continuous)
        )
        .onSubmit { send() }
        .accessibilityIdentifier("chat-input-field")

      // 作答中：发送键原地变成停止键（同一控件换状态）；已生成的内容会保留。
      Button {
        if isAnswering {
          chatStore.stop(meetingID: meeting.id)
        } else {
          send()
        }
      } label: {
        Image(systemName: isAnswering ? "stop.circle.fill" : "arrow.up.circle.fill")
          .font(.system(size: 30))
          .contentTransition(.symbolEffect(.replace))
          .foregroundStyle(
            canSend || isAnswering
              ? MeetingTheme.primary : Color.secondary.opacity(0.4)
          )
      }
      .buttonStyle(.plain)
      .disabled(!canSend && !isAnswering)
      .animation(ContentMotion.quick, value: isAnswering)
      .accessibilityLabel(isAnswering ? "停止回答" : "发送问题")
      .accessibilityIdentifier("chat-send-button")
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(MeetingTheme.surface)
    .overlay(alignment: .top) { Divider() }
  }

  // MARK: - 动作

  /// 「猜你想问」（与桌面端 ChatPanel 同一套规则）：指向会议真正需要交付的东西——
  /// 谁做什么、还没定下什么、已经确认了什么；会议还没有任何内容时不给建议。
  private var suggestedQuestions: [String] {
    let hasContent = !meeting.transcriptSegments.isEmpty
      || !meeting.summaryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || (recorder.activeMeetingID == meeting.id && !recorder.liveParagraphs.isEmpty)
    guard hasContent else { return [] }
    var questions: [String] = []
    if !meeting.orderedActionItems.isEmpty {
      questions.append("谁负责哪些事项，分别什么时候交付？")
    }
    if !meeting.openQuestionsText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      questions.append("还有哪些未决问题需要跟进？")
    }
    if !meeting.decisionsText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      questions.append("这次会议确认了哪些决定？")
    }
    for fallback in ["这次会议确认了什么？", "下一步要做什么？"] where !questions.contains(fallback) {
      questions.append(fallback)
    }
    return Array(questions.prefix(3))
  }

  /// 失败行：原因 + 「重试」（原样重发失败的问题）。
  private func failureRow(_ failure: ChatFailure) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Label(failure.message, systemImage: "exclamationmark.triangle")
        .font(.caption)
        .foregroundStyle(MeetingTheme.warning)
        .frame(maxWidth: .infinity, alignment: .leading)
      Button("重试") {
        retryFailed(failure)
      }
      .font(.caption.weight(.semibold))
      .buttonStyle(.borderless)
      .disabled(isAnswering)
      .accessibilityLabel("重试：\(failure.question)")
    }
    .padding(.horizontal, 14)
  }

  /// 发送当前草稿。
  private func send() {
    let question = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !question.isEmpty else { return }
    send(question)
  }

  /// 发送一条问题（草稿、「猜你想问」或重试）；失败由存储记录，界面就地展示并放回输入框。
  private func send(_ question: String) {
    let question = question.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !question.isEmpty, !isAnswering else { return }
    draft = ""
    notice = nil
    let live = recorder.activeMeetingID == meeting.id ? recorder.liveParagraphs : []
    let target = meeting
    Task {
      try? await chatStore.send(
        question: question,
        meeting: target,
        liveParagraphs: live,
        preferences: preferences
      )
    }
  }

  /// 重试失败的问题：输入框里还是同一个问题时一并清空，避免重复。
  private func retryFailed(_ failure: ChatFailure) {
    if draft.trimmingCharacters(in: .whitespacesAndNewlines) == failure.question {
      draft = ""
    }
    chatStore.clearFailure(for: meeting.id)
    send(failure.question)
  }

  /// 重新提问被停止的问题：移除那一问一答后原样重发。
  private func retryStopped() {
    guard let question = chatStore.takeStoppedExchange(for: meeting.id) else { return }
    send(question)
  }

  /// 时间戳回链：跳到原文播放位置并播放（必要时挂载本会议音频，回放条随之展开）。
  private func openCitation(_ seconds: TimeInterval) {
    if recorder.isRecording {
      withAnimation(ContentMotion.quick) { notice = "录音中暂不能回放原文。" }
      return
    }
    if player.playCitation(meeting: meeting, at: seconds) {
      withAnimation(ContentMotion.quick) { notice = nil }
    } else {
      withAnimation(ContentMotion.quick) { notice = "这场会议没有可回放的本机录音。" }
    }
  }
}

// MARK: - 气泡

/// 单条消息气泡：用户右侧主色底、助手左侧浅底；助手流式未开始铺字时显示输入点。
/// 助手回答里的时间戳渲染为回链，点按跳到原文；被停止的回答标「已停止」。
struct ChatBubbleView: View {
  /// 展示的轮次（目标文本与打字机可见文本分开读）。
  let turn: ChatTurn
  /// 「重新提问」（仅最后一条被停止的回答提供）。
  var onRetryStopped: (() -> Void)? = nil
  /// 点按时间戳回链（秒）。
  var onCite: ((TimeInterval) -> Void)? = nil

  private var isUser: Bool { turn.role == "user" }

  var body: some View {
    HStack(alignment: .bottom, spacing: 8) {
      if isUser { Spacer(minLength: 28) }
      VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
        if isUser {
          Text(turn.displayedText)
            .font(.subheadline)
            .foregroundStyle(.white)
            .fixedSize(horizontal: false, vertical: true)
        } else if !turn.displayedText.isEmpty {
          Text(ChatCitationParser.attributedAnswer(turn.displayedText))
            .font(.subheadline)
            .foregroundStyle(.primary)
            .tint(MeetingTheme.primaryStrong)
            .fixedSize(horizontal: false, vertical: true)
            .environment(\.openURL, OpenURLAction { url in
              guard let seconds = ChatCitationParser.seconds(from: url) else {
                return .systemAction
              }
              onCite?(seconds)
              return .handled
            })
        }
        if !isUser, turn.isStreaming, turn.displayedText.isEmpty {
          TypingDots()
            .padding(.vertical, 4)
        }
        if !isUser, turn.isStopped {
          HStack(spacing: 10) {
            Text("已停止")
              .font(.caption)
              .foregroundStyle(.secondary)
            if let onRetryStopped {
              Button("重新提问", action: onRetryStopped)
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderless)
            }
          }
        }
      }
      .padding(.horizontal, 13)
      .padding(.vertical, 9)
      .background(
        isUser
          ? AnyShapeStyle(MeetingTheme.primary)
          : AnyShapeStyle(MeetingTheme.primarySoft),
        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
      )
      if !isUser { Spacer(minLength: 28) }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(isUser ? "我的提问" : (turn.isStopped ? "AI 回答，已停止" : "AI 回答"))
  }
}

/// 等待输入点：三点呼吸动画（Reduced Motion 时退化为静态省略号）。
private struct TypingDots: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var phase = false

  var body: some View {
    HStack(spacing: 4) {
      ForEach(0..<3, id: \.self) { index in
        Circle()
          .fill(MeetingTheme.primary.opacity(0.75))
          .frame(width: 6, height: 6)
          .opacity(reduceMotion ? 0.7 : (phase ? 0.35 : 1))
          .animation(
            reduceMotion
              ? nil
              : .easeInOut(duration: 0.5)
                .repeatForever()
                .delay(Double(index) * 0.16),
            value: phase
          )
      }
    }
    .onAppear { phase = true }
    .accessibilityLabel("正在思考")
  }
}
