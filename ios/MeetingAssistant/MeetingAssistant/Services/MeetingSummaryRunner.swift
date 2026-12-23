//
//  MeetingSummaryRunner.swift
//  MeetingAssistant
//
//  纪要生成的唯一流水线：手动「生成/更新纪要」与结束录音后的自动终稿共用。
//  会后（标准/高精度档）先补一轮 AI 校对，再按模板与质量档位生成并写回会议。
//  FinalSummaryCenter 持有结束录音后自动发起的终稿任务：舞台收起、页面切换都不打断它，
//  纪要页据此显示「正在整理最终纪要」并提供取消。
//  所属层：服务层。
//

import Observation
import SwiftData
import SwiftUI

@MainActor
enum MeetingSummaryRunner {
  /// 生成并写回纪要，返回流水线结果（视觉纪要等后续步骤沿用其草稿）。
  /// - 录音中的滚动更新走快速档；会后最终纪要按设置的质量档位。
  /// - 取消时抛出 CancellationError，调用方静默收尾。
  @discardableResult
  static func run(
    meeting: MeetingRecord,
    template: SummaryTemplate,
    liveTail: String,
    context: ModelContext,
    preferences: AppPreferences,
    onStage: @escaping @MainActor (String) -> Void
  ) async throws -> SummaryOutcome {
    // 先确认配置与授权：后面的自动校对会忽略失败，不能让它吞掉「不允许」后再问一次。
    _ = try SummaryService().chatContext(preferences: preferences)
    try await RemoteAIConsent.shared.require(.text, baseURL: preferences.summaryBaseURL)
    let quality: ProcessingQuality = meeting.status == .recording ? .fast : preferences.processingQuality
    // 与桌面端一致：标准/高精度档生成会后纪要前，若转写尚未校对，先自动跑一轮 AI 校对
    // （保留原稿可恢复）；校对失败不阻断纪要生成。
    if quality != .fast,
      meeting.status != .recording,
      !meeting.transcriptSegments.isEmpty,
      !meeting.transcriptSegments.contains(where: \.isCorrected),
      !TranscriptCorrectionCenter.shared.isRunning(meeting.id)
    {
      onStage("正在校对转写…")
      if let corrected = try? await TranscriptCorrectionService.run(
        meeting: meeting,
        preferences: preferences,
        onProgress: { current, total in
          Task { @MainActor in
            onStage(total > 0 ? "正在校对转写 \(current)/\(total)…" : "正在校对转写…")
          }
        }
      ), corrected.outcome.corrected > 0 {
        try? context.save()
      }
      try Task.checkCancellation()
    }
    let request = SummaryRequest.from(
      meeting: meeting,
      liveTail: liveTail,
      template: template,
      quality: quality,
      preferences: preferences
    )
    let outcome = try await SummaryPipeline.run(request, preferences: preferences) { stage in
      onStage(stage)
    }
    try Task.checkCancellation()
    withAnimation(ContentMotion.content) {
      meeting.apply(outcome: outcome, template: template, quality: quality)
    }
    try context.save()
    return outcome
  }

  /// 会议当前生效的纪要模板（会议级覆盖优先，其次是设置里的默认模板）。
  static func template(for meeting: MeetingRecord, preferences: AppPreferences) -> SummaryTemplate {
    meeting.summaryTemplateID.isEmpty
      ? preferences.summaryTemplate : SummaryTemplate.byID(meeting.summaryTemplateID)
  }
}

/// 结束录音后的终稿任务：录音一停就从「实时转写」接力到「整理最终纪要」。
@MainActor
@Observable
final class FinalSummaryCenter {
  static let shared = FinalSummaryCenter()

  /// 正在整理终稿的会议 → 当前阶段文案（空串表示刚开始）。
  private(set) var stages: [UUID: String] = [:]
  @ObservationIgnored private var tasks: [UUID: Task<Void, Never>] = [:]

  func stage(for meetingID: UUID) -> String? { stages[meetingID] }

  func isRunning(_ meetingID: UUID) -> Bool { stages[meetingID] != nil }

  /// 结束录音后是否值得自动整理：配置了在线 AI 总结，且确实录到了内容。
  static func shouldStart(for meeting: MeetingRecord, preferences: AppPreferences) -> Bool {
    preferences.summaryProvider == .openAICompatible
      && meeting.transcriptSegments.contains {
        !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      }
  }

  /// 发起终稿；已在整理的会议不重复发起。失败以 Toast 提示，纪要页的「更新纪要」可随时重试。
  func start(
    meeting: MeetingRecord,
    context: ModelContext,
    preferences: AppPreferences,
    appState: AppState
  ) {
    let id = meeting.id
    guard tasks[id] == nil else { return }
    withAnimation(ContentMotion.quick) { stages[id] = "" }
    tasks[id] = Task { [weak self] in
      do {
        try await MeetingSummaryRunner.run(
          meeting: meeting,
          template: MeetingSummaryRunner.template(for: meeting, preferences: preferences),
          liveTail: "",
          context: context,
          preferences: preferences
        ) { stage in
          guard self?.stages[id] != nil else { return }
          self?.stages[id] = stage
        }
      } catch is CancellationError {
      } catch RemoteAIConsentError.declined {
        // 用户刚选择了不允许，不再重复提示；保留「继续录音」的提示条。
      } catch {
        if !Task.isCancelled {
          appState.showToast("最终纪要未能生成：\(error.localizedDescription)", tone: .warning)
        }
      }
      self?.finish(id)
    }
  }

  func cancel(_ meetingID: UUID) {
    tasks[meetingID]?.cancel()
    finish(meetingID)
  }

  private func finish(_ meetingID: UUID) {
    tasks[meetingID] = nil
    withAnimation(ContentMotion.quick) { stages[meetingID] = nil }
  }
}
