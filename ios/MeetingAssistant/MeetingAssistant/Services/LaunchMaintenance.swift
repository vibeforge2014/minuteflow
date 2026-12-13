//
//  LaunchMaintenance.swift
//  MeetingAssistant
//
//  启动维护（对齐桌面端）：
//  1. 中断恢复：上次 App 被系统终止时仍处于「录音中」的会议标记为「录音已中断」，
//     已落盘的音频文件挂回会议，转写与笔记保持不变；
//  2. 录音保留：按「设置 → 存储与隐私 → 保留原始录音」清理过期音频，只删音频，
//     笔记、转写与纪要全部保留。
//

import Foundation
import SwiftData

@MainActor
enum LaunchMaintenance {
  struct Report {
    var interruptedTitles: [String] = []
    var prunedRecordings = 0
  }

  static func run(
    modelContext: ModelContext,
    preferences: AppPreferences,
    activeRecordingMeetingID: UUID?,
    now: Date = .now
  ) -> Report {
    var report = Report()
    let meetings = (try? modelContext.fetch(FetchDescriptor<MeetingRecord>())) ?? []

    for meeting in meetings where meeting.status == .recording && meeting.id != activeRecordingMeetingID {
      meeting.status = .interrupted
      if meeting.audioFilename == nil, let orphan = latestRecording(for: meeting.id) {
        meeting.audioFilename = orphan.lastPathComponent
      }
      meeting.updatedAt = now
      report.interruptedTitles.append(meeting.title)
    }

    if preferences.retention != .forever {
      let days = Double(preferences.retention.rawValue)
      for meeting in meetings where meeting.id != activeRecordingMeetingID {
        guard
          meeting.status == .completed,
          let filename = meeting.audioFilename,
          let url = MeetingPlayer.resolvableAudioURL(forFilename: filename)
        else { continue }
        // 「转录完成后删除」要求已有转写；按天数保留以录音开始时间计。
        let expired =
          preferences.retention == .afterTranscription
          ? !meeting.transcriptSegments.isEmpty
          : now.timeIntervalSince(meeting.startedAt) > days * 86_400
        guard expired else { continue }
        if (try? FileManager.default.removeItem(at: url)) != nil {
          meeting.audioFilename = nil
          report.prunedRecordings += 1
        }
      }
    }

    try? modelContext.save()
    return report
  }

  /// 找到某会议在 Recordings 目录下最新的一份录音（文件名以会议 id 开头）。
  private static func latestRecording(for meetingID: UUID) -> URL? {
    let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let directory = root.appendingPathComponent("Recordings", isDirectory: true)
    let files = (try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.contentModificationDateKey]
    )) ?? []
    return files
      .filter { $0.lastPathComponent.hasPrefix(meetingID.uuidString) }
      .max {
        let lhs = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        let rhs = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        return lhs < rhs
      }
  }
}
