//
//  ActionItemsOverviewView.swift
//  MeetingAssistant
//
//  跨会议的行动项汇总。
//

import SwiftUI

/// 行动项总览：聚合所有会议里未完成的行动项，按会议分组展示；
/// 由会议库右上角「全部行动项」进入。
struct ActionItemsOverviewView: View {
  let meetings: [MeetingRecord]
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    List {
      if activeItems.isEmpty {
        ContentUnavailableView(
          "暂无行动项",
          systemImage: "checkmark.square",
          description: Text("会议纪要生成的行动项会集中显示在这里")
        )
      } else {
        ForEach(meetingsWithActiveItems, id: \.meeting.id) { group in
          Section(group.meeting.title) {
            ForEach(group.items) { item in
              ActionItemRow(item: item)
                .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
            }
          }
        }
      }
    }
    .themedList()
    .animation(ContentMotion.content, value: activeItems.map(\.item.id))
    .navigationTitle("行动项")
  }

  /** 展平所有会议中未完成的行动项为 (会议, 行动项) 对。 */
  private var activeItems: [(meeting: MeetingRecord, item: ActionItemRecord)] {
    meetings.flatMap { meeting in
      meeting.orderedActionItems
        .filter { $0.status != .done }
        .map { (meeting, $0) }
    }
  }

  /** 每场会议只显示一个分组标题，组内保留行动项原有顺序。 */
  private var meetingsWithActiveItems: [(meeting: MeetingRecord, items: [ActionItemRecord])] {
    meetings.compactMap { meeting in
      let items = meeting.orderedActionItems.filter { $0.status != .done }
      return items.isEmpty ? nil : (meeting, items)
    }
  }
}
