//
//  MeetingStream.swift
//  MeetingAssistant
//
//  会议流：iPhone 与 iPad 共用的会议库。每张卡片带一条「说话密度指纹」，
//  一眼看出会议多长、哪里讨论最密；点开时卡片放大成会议空间（返回时缩回原位）。
//

import SwiftData
import SwiftUI

struct MeetingStreamList: View {
  @Environment(AppState.self) private var appState
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Query(sort: \MeetingTopic.createdAt) private var topics: [MeetingTopic]
  let meetings: [MeetingRecord]
  @Binding var searchText: String
  /// 卡片放大转场的命名空间（iPhone）；iPad 用选中态，不需要。
  var zoom: Namespace.ID?
  var highlightsSelection = false
  let onOpen: (MeetingRecord) -> Void

  var body: some View {
    let snapshot = LibrarySnapshot(meetings: meetings, topicID: appState.selectedTopicID, query: searchText)
    List {
      TopicShelfView(topics: topics, meetings: meetings)
        .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 6, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)

      ForEach(snapshot.groups) { group in
        Section {
          ForEach(group.hits) { hit in
            card(hit)
          }
        } header: {
          Text(group.label)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .textCase(nil)
        }
        .listSectionSeparator(.hidden)
      }
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .background(MeetingTheme.canvas)
    .overlay {
      if snapshot.isEmpty {
        LibraryEmptyState(
          isSearching: snapshot.isSearching,
          query: searchText,
          topicName: topics.first { $0.id == appState.selectedTopicID }?.name,
          onClearSearch: { searchText = "" }
        )
        .padding(.top, 60)
      }
    }
    .animation(reduceMotion ? nil : ContentMotion.content, value: snapshot.groups.flatMap { $0.hits.map(\.id) })
  }

  @ViewBuilder
  private func card(_ hit: MeetingSearch.Hit) -> some View {
    let meeting = hit.meeting
    let selected = highlightsSelection && appState.selectedMeetingID == meeting.id
    Button {
      onOpen(meeting)
    } label: {
      MeetingCard(
        meeting: meeting,
        query: searchText,
        snippet: hit.snippet,
        topic: topics.first { $0.id == meeting.topicID },
        isSelected: selected
      )
      .zoomSource(id: meeting.id, in: zoom)
    }
    .buttonStyle(PressScaleStyle(scale: 0.97))
    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
    .listRowBackground(Color.clear)
    .listRowSeparator(.hidden)
    .meetingRowActions(meeting, topics: topics)
  }
}

/// 会议卡片：标题、一句话概览（或搜索命中）、说话密度指纹、时间与主题。
struct MeetingCard: View {
  let meeting: MeetingRecord
  var query = ""
  var snippet: String?
  var topic: MeetingTopic?
  var isSelected = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        if meeting.status == .recording {
          Circle()
            .fill(Stage.record)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
        }
        Text(MeetingSearch.highlighted(meeting.title, query: query))
          .font(.headline)
          .foregroundStyle(.primary)
          .lineLimit(2)
          .multilineTextAlignment(.leading)
        Spacer(minLength: 4)
        if meeting.isFavorite {
          Image(systemName: "star.fill")
            .font(.caption)
            .foregroundStyle(.yellow)
            .accessibilityHidden(true)
        }
      }

      if let preview {
        Text(MeetingSearch.highlighted(preview, query: query))
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .lineLimit(2)
          .multilineTextAlignment(.leading)
      }

      // 没有转写就不画：一条平线会被读成「整场都没人说话」。
      let densities = SpeechSignature.densities(for: meeting, buckets: 60)
      if !densities.isEmpty {
        SignatureWaveform(
          values: densities,
          barWidth: 2.5,
          spacing: 2.5,
          tint: (topic?.color.color ?? MeetingTheme.primary).opacity(0.85)
        )
        .frame(height: 24)
      }

      HStack(spacing: 6) {
        Text(LibraryDate.relative(meeting.startedAt))
        Text("·")
        statusText
        Spacer(minLength: 6)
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
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(MeetingTheme.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 22, style: .continuous)
        .strokeBorder(isSelected ? MeetingTheme.primary : .clear, lineWidth: 2)
    }
    .shadow(color: .black.opacity(0.05), radius: 12, y: 3)
    .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityText)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  @ViewBuilder
  private var statusText: some View {
    switch meeting.status {
    case .recording: Text("录音中").foregroundStyle(Stage.record)
    case .interrupted: Text("已中断").foregroundStyle(MeetingTheme.warning)
    default:
      Text(meeting.duration > 0 ? MeetingFormatters.compactDuration(meeting.duration) : "未录音")
    }
  }

  /// 搜索时显示命中片段；平时显示一句话概览，没有就不占位。
  private var preview: String? {
    if let snippet, !query.isEmpty { return snippet }
    let overview = meeting.summaryOverview.trimmingCharacters(in: .whitespacesAndNewlines)
    return overview.isEmpty ? nil : overview
  }

  private var accessibilityText: String {
    var parts = [meeting.title, LibraryDate.relative(meeting.startedAt)]
    switch meeting.status {
    case .recording: parts.append("录音中")
    case .interrupted: parts.append("录音已中断")
    default: if meeting.duration > 0 { parts.append("时长 \(MeetingFormatters.compactDuration(meeting.duration))") }
    }
    if meeting.isFavorite { parts.append("已收藏") }
    if let topic { parts.append("主题 \(topic.name)") }
    if let preview { parts.append(preview) }
    return parts.joined(separator: "，")
  }
}

extension View {
  /// 卡片作为放大转场的起点（命名空间为空时不做任何事）。
  @ViewBuilder
  func zoomSource(id: UUID, in namespace: Namespace.ID?) -> some View {
    if let namespace {
      self.matchedTransitionSource(id: id, in: namespace) { source in
        source.clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
      }
    } else {
      self
    }
  }
}
