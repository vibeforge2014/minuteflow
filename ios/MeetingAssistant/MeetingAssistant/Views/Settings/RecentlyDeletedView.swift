//
//  RecentlyDeletedView.swift
//  MeetingAssistant
//
//  最近删除：恢复或永久删除软删除的会议。
//

import SwiftData
import SwiftUI
import UIKit

/// 最近删除页：列出软删除的会议并支持恢复。
/// 导航位置：设置页内 NavigationLink push 进入。
struct RecentlyDeletedView: View {
  /// 全部会议（按更新时间倒序）。
  @Query(sort: \MeetingRecord.updatedAt, order: .reverse)
  private var meetings: [MeetingRecord]

  var body: some View {
    List {
      if deletedMeetings.isEmpty {
        ContentUnavailableView(
          "最近删除为空",
          systemImage: "trash",
          description: Text("从会议库删除的内容可以在这里恢复")
        )
      } else {
        ForEach(deletedMeetings) { meeting in
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(meeting.title)
              Text(meeting.updatedAt, format: .dateTime.month().day().hour().minute())
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer()
            Button("恢复") {
              meeting.isDeleted = false
              meeting.updatedAt = .now
            }
            .buttonStyle(.bordered)
          }
        }
      }
    }
    .themedList()
    .navigationTitle("最近删除")
  }

  /// 仅保留软删除标记的会议。
  private var deletedMeetings: [MeetingRecord] {
    meetings.filter(\.isDeleted)
  }
}

// MARK: - 首次引导
