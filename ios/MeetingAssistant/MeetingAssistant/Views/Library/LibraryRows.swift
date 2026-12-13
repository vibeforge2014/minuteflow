//
//  LibraryRows.swift
//  MeetingAssistant
//
//  会议库共用部件（iPad 侧栏与 iPhone 会议列表共用）：
//  - LibraryDate：今天 HH:mm / 昨天 HH:mm / M月d日 / yyyy年M月d日；
//  - MeetingLibraryRow：标题（搜索高亮）、命中摘要、日期时长、主题色标；
//  - meetingRowActions：左滑收藏、右滑移到最近删除（可撤销）、长按菜单移到主题；
//  - LibrarySnapshot：按主题筛选 + 搜索排序 + 时间分组的一次性计算结果。
//

import SwiftData
import SwiftUI

enum LibraryDate {
  static func relative(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> String {
    let time = date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
    if calendar.isDate(date, inSameDayAs: now) { return "今天 \(time)" }
    if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
      calendar.isDate(date, inSameDayAs: yesterday)
    {
      return "昨天 \(time)"
    }
    let components = calendar.dateComponents([.year, .month, .day], from: date)
    let month = components.month ?? 1
    let day = components.day ?? 1
    if calendar.component(.year, from: now) == components.year {
      return "\(month)月\(day)日"
    }
    return "\(components.year ?? 0)年\(month)月\(day)日"
  }
}

/// 会议库当前视图的计算结果。
struct LibrarySnapshot {
  let groups: [LibraryGroup]
  let isSearching: Bool
  let isEmpty: Bool

  @MainActor
  init(meetings: [MeetingRecord], topicID: UUID?, query: String) {
    let scoped = topicID.map { id in meetings.filter { $0.topicID == id } } ?? meetings
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    isSearching = !trimmed.isEmpty
    let hits = MeetingSearch.search(scoped, query: trimmed)
    groups = LibraryGroup.group(hits, searching: isSearching)
    isEmpty = hits.isEmpty
  }
}

/// 会议库行：标题（录音中红点 / 星标）、命中摘要、日期与时长、主题色标。
struct MeetingLibraryRow: View {
  let meeting: MeetingRecord
  var query: String = ""
  var snippet: String? = nil
  /// 在「全部会议」视图里显示所属主题。
  var topic: MeetingTopic? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        if meeting.status == .recording {
          Circle()
            .fill(.red)
            .frame(width: 7, height: 7)
            .accessibilityHidden(true)
        }
        Text(MeetingSearch.highlighted(meeting.title, query: query))
          .font(.subheadline.weight(.medium))
          .lineLimit(2)
        Spacer(minLength: 4)
        if meeting.isFavorite {
          Image(systemName: "star.fill")
            .font(.caption2)
            .foregroundStyle(.yellow)
            .accessibilityHidden(true)
        }
      }
      if let snippet {
        Text(MeetingSearch.highlighted(snippet, query: query))
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      HStack(spacing: 8) {
        Text(LibraryDate.relative(meeting.startedAt))
        switch meeting.status {
        case .recording:
          Text("进行中").foregroundStyle(MeetingTheme.success)
        case .interrupted:
          Text("已中断").foregroundStyle(MeetingTheme.warning)
        default:
          Text(MeetingFormatters.compactDuration(meeting.duration))
        }
        if let topic {
          HStack(spacing: 4) {
            Circle().fill(topic.color.color).frame(width: 6, height: 6)
            Text(topic.name).lineLimit(1)
          }
        }
      }
      .font(.caption)
      .foregroundStyle(.secondary)
    }
    .padding(.vertical, 3)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText)
  }

  private var accessibilityText: String {
    var parts = [meeting.title, meeting.status.title, "时长 \(MeetingFormatters.compactDuration(meeting.duration))"]
    if let topic { parts.append("主题 \(topic.name)") }
    if let snippet { parts.append(snippet) }
    return parts.joined(separator: "，")
  }
}

/// 会议行通用操作：收藏、移到主题、移到最近删除（Toast 撤销）；支持拖到主题书架。
struct MeetingRowActions: ViewModifier {
  @Environment(AppState.self) private var appState
  @Environment(\.modelContext) private var modelContext

  let meeting: MeetingRecord
  let topics: [MeetingTopic]
  /// 删除后若当前选中被删，交给调用方挑选下一场。
  var onDeleted: (() -> Void)? = nil

  func body(content: Content) -> some View {
    content
      .swipeActions(edge: .leading) {
        Button {
          toggleFavorite()
        } label: {
          Label(meeting.isFavorite ? "取消收藏" : "收藏", systemImage: meeting.isFavorite ? "star.slash" : "star")
        }
        .tint(.yellow)
      }
      .swipeActions(edge: .trailing) {
        Button(role: .destructive) {
          softDelete()
        } label: {
          Label("移到最近删除", systemImage: "trash")
        }
      }
      .contextMenu {
        Button {
          toggleFavorite()
        } label: {
          Label(meeting.isFavorite ? "取消收藏" : "收藏", systemImage: meeting.isFavorite ? "star.slash" : "star")
        }
        if !topics.isEmpty || meeting.topicID != nil {
          Menu {
            ForEach(topics) { topic in
              Button {
                move(to: topic)
              } label: {
                if meeting.topicID == topic.id {
                  Label(topic.name, systemImage: "checkmark")
                } else {
                  Text(topic.name)
                }
              }
            }
            if meeting.topicID != nil {
              Divider()
              Button {
                move(to: nil)
              } label: {
                Label("移出主题", systemImage: "tray.and.arrow.up")
              }
            }
          } label: {
            Label("移到主题", systemImage: "folder")
          }
        }
        Divider()
        Button(role: .destructive) {
          softDelete()
        } label: {
          Label("移到最近删除", systemImage: "trash")
        }
      }
      .draggable(meeting.id.uuidString) {
        Label(meeting.title, systemImage: "doc.text")
          .padding(10)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
      }
  }

  private func toggleFavorite() {
    withAnimation(ContentMotion.content) { meeting.isFavorite.toggle() }
    try? modelContext.save()
  }

  private func move(to topic: MeetingTopic?) {
    withAnimation(ContentMotion.content) { meeting.topicID = topic?.id }
    meeting.updatedAt = .now
    try? modelContext.save()
    appState.showToast(topic.map { "已移入「\($0.name)」" } ?? "已移出主题")
  }

  private func softDelete() {
    withAnimation(ContentMotion.content) { meeting.isDeleted = true }
    meeting.updatedAt = .now
    try? modelContext.save()
    onDeleted?()
    let target = meeting
    let context = modelContext
    appState.showToast("会议已移到最近删除", actionTitle: "撤销") {
      withAnimation(ContentMotion.content) { target.isDeleted = false }
      try? context.save()
    }
  }
}

extension View {
  func meetingRowActions(
    _ meeting: MeetingRecord,
    topics: [MeetingTopic],
    onDeleted: (() -> Void)? = nil
  ) -> some View {
    modifier(MeetingRowActions(meeting: meeting, topics: topics, onDeleted: onDeleted))
  }
}

/// 会议库空态：区分「主题里还没有会议」与「搜索无结果」。
struct LibraryEmptyState: View {
  @Environment(AppState.self) private var appState
  let isSearching: Bool
  let query: String
  let topicName: String?
  var onClearSearch: () -> Void

  var body: some View {
    if isSearching {
      ContentUnavailableView {
        Label("没有找到与「\(query)」匹配的会议", systemImage: "magnifyingglass")
      } actions: {
        Button("清除搜索", action: onClearSearch)
      }
    } else if let topicName {
      ContentUnavailableView {
        Label("「\(topicName)」里还没有会议", systemImage: "folder")
      } description: {
        Text("长按会议可移入主题，也可以在主题里新建会议")
      }
    } else {
      ContentUnavailableView("还没有会议", systemImage: "waveform.badge.mic")
    }
  }
}
