//
//  TopicShelfView.swift
//  MeetingAssistant
//
//  会议库「主题书架」（对齐桌面端 LibraryTopicShelf）：
//  - 横向一排主题：「全部会议」+ 各主题（色点、名称、会议数），末尾「新建主题」；
//  - 选中底板在主题之间弹簧滑动（同一个对象移动，而不是每个按钮各自闪烁）；
//  - 长按主题：重命名与换色、移入会议、删除主题（删除只解除归属，会议保留）；
//  - 可把会议行拖到主题上归类，拖到「全部会议」即移出主题。
//

import SwiftData
import SwiftUI

struct TopicShelfView: View {
  @Environment(AppState.self) private var appState
  @Environment(\.modelContext) private var modelContext
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  let topics: [MeetingTopic]
  let meetings: [MeetingRecord]

  @Namespace private var plate
  @State private var editor: TopicEditorTarget?
  @State private var pickerTopic: MeetingTopic?
  @State private var pendingDeletion: MeetingTopic?
  @State private var dropTargetID: String?

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          chip(id: "all", title: "全部会议", color: nil, count: meetings.count, topic: nil)
          ForEach(topics) { topic in
            chip(
              id: topic.id.uuidString,
              title: topic.name,
              color: topic.color.color,
              count: meetings.filter { $0.topicID == topic.id }.count,
              topic: topic
            )
          }
          Button {
            editor = .create
          } label: {
            Image(systemName: "plus")
              .font(.subheadline.weight(.semibold))
              .frame(width: 34, height: 34)
              .background(MeetingTheme.surfaceRaised, in: Circle())
          }
          .buttonStyle(.plain)
          .foregroundStyle(.secondary)
          .accessibilityLabel("新建主题")
          .accessibilityIdentifier("new-topic-button")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
      }
      .onChange(of: appState.selectedTopicID) { _, id in
        withAnimation(motion) { proxy.scrollTo(id?.uuidString ?? "all", anchor: .center) }
      }
    }
    .sheet(item: $editor) { target in
      TopicEditorSheet(target: target, topics: topics) { name, color in
        save(target: target, name: name, color: color)
      }
    }
    .sheet(item: $pickerTopic) { topic in
      TopicMeetingPickerSheet(topic: topic, topics: topics, meetings: meetings)
    }
    .confirmationDialog(
      "删除主题「\(pendingDeletion?.name ?? "")」？",
      isPresented: Binding(get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }),
      titleVisibility: .visible
    ) {
      Button("删除主题", role: .destructive) {
        if let topic = pendingDeletion { delete(topic) }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("此主题下的会议将保留在「全部会议」中。")
    }
  }

  private var motion: Animation {
    reduceMotion ? ContentMotion.quick : ContentMotion.morph
  }

  // MARK: - 主题项

  private func chip(id: String, title: String, color: Color?, count: Int, topic: MeetingTopic?) -> some View {
    let selected = (appState.selectedTopicID?.uuidString ?? "all") == id
    let isDropTarget = dropTargetID == id
    return Button {
      withAnimation(motion) { appState.selectedTopicID = topic?.id }
    } label: {
      HStack(spacing: 6) {
        if let color {
          Circle().fill(color).frame(width: 8, height: 8)
        }
        Text(title)
          .font(.subheadline.weight(selected ? .semibold : .regular))
          .lineLimit(1)
        Text("\(count)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
          .contentTransition(.numericText())
      }
      .padding(.horizontal, 12)
      .frame(height: 34)
      .background {
        if selected {
          Capsule()
            .fill(MeetingTheme.surface)
            .shadow(color: .black.opacity(0.08), radius: 4, y: 1)
            .matchedGeometryEffect(id: "topic-plate", in: plate)
        }
      }
      .overlay {
        Capsule()
          .strokeBorder(isDropTarget ? (color ?? MeetingTheme.primary) : MeetingTheme.divider, lineWidth: isDropTarget ? 2 : 1)
      }
      .scaleEffect(isDropTarget ? 1.06 : 1)
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .foregroundStyle(selected ? .primary : .secondary)
    .id(id)
    .accessibilityLabel("\(title)，\(count) 场会议")
    .accessibilityAddTraits(selected ? .isSelected : [])
    .contextMenu {
      if let topic {
        Button {
          editor = .edit(topic)
        } label: {
          Label("重命名与换色", systemImage: "pencil")
        }
        Button {
          pickerTopic = topic
        } label: {
          Label("移入会议…", systemImage: "tray.and.arrow.down")
        }
        Divider()
        Button(role: .destructive) {
          pendingDeletion = topic
        } label: {
          Label("删除主题", systemImage: "trash")
        }
      }
    }
    .dropDestination(for: String.self) { items, _ in
      guard let raw = items.first, let meetingID = UUID(uuidString: raw) else { return false }
      assign(meetingID: meetingID, to: topic)
      return true
    } isTargeted: { targeted in
      withAnimation(ContentMotion.quick) {
        if targeted { dropTargetID = id } else if dropTargetID == id { dropTargetID = nil }
      }
    }
  }

  // MARK: - 操作

  private func save(target: TopicEditorTarget, name: String, color: TopicColor) {
    switch target {
    case .create:
      let topic = MeetingTopic(name: name, color: color)
      modelContext.insert(topic)
      try? modelContext.save()
      withAnimation(motion) {
        appState.selectedTopicID = topic.id
        appState.searchText = ""
      }
    case .edit(let topic):
      topic.name = name
      topic.color = color
      topic.updatedAt = .now
      try? modelContext.save()
    }
  }

  private func delete(_ topic: MeetingTopic) {
    for meeting in meetings where meeting.topicID == topic.id {
      meeting.topicID = nil
    }
    if appState.selectedTopicID == topic.id {
      withAnimation(motion) { appState.selectedTopicID = nil }
    }
    let name = topic.name
    modelContext.delete(topic)
    try? modelContext.save()
    appState.showToast("已删除主题「\(name)」，会议仍在「全部会议」中")
  }

  private func assign(meetingID: UUID, to topic: MeetingTopic?) {
    guard let meeting = meetings.first(where: { $0.id == meetingID }) else { return }
    guard meeting.topicID != topic?.id else { return }
    withAnimation(motion) { meeting.topicID = topic?.id }
    meeting.updatedAt = .now
    try? modelContext.save()
    appState.showToast(topic.map { "已移入「\($0.name)」" } ?? "已移出主题")
  }
}

// MARK: - 主题编辑

enum TopicEditorTarget: Identifiable {
  case create
  case edit(MeetingTopic)

  var id: String {
    switch self {
    case .create: "create"
    case .edit(let topic): topic.id.uuidString
    }
  }
}

/// 新建 / 编辑主题：名称（≤32 字，同名校验）+ 6 色色标。
struct TopicEditorSheet: View {
  @Environment(\.dismiss) private var dismiss
  let target: TopicEditorTarget
  let topics: [MeetingTopic]
  let onSave: (String, TopicColor) -> Void

  @State private var name: String
  @State private var color: TopicColor
  @FocusState private var nameFocused: Bool

  init(target: TopicEditorTarget, topics: [MeetingTopic], onSave: @escaping (String, TopicColor) -> Void) {
    self.target = target
    self.topics = topics
    self.onSave = onSave
    switch target {
    case .create:
      _name = State(initialValue: "")
      _color = State(initialValue: TopicColor.rotating(after: topics.count))
    case .edit(let topic):
      _name = State(initialValue: topic.name)
      _color = State(initialValue: topic.color)
    }
  }

  private var trimmed: String {
    String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(MeetingTopic.maxNameLength))
  }

  private var duplicate: Bool {
    let editingID: UUID? = if case .edit(let topic) = target { topic.id } else { nil }
    return topics.contains { $0.id != editingID && $0.name.lowercased() == trimmed.lowercased() }
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("主题名称", text: $name)
            .focused($nameFocused)
            .submitLabel(.done)
            .onSubmit(commit)
            .accessibilityIdentifier("topic-name-field")
          if duplicate {
            Label("已存在同名主题", systemImage: "exclamationmark.circle")
              .font(.footnote)
              .foregroundStyle(MeetingTheme.warning)
              .transition(.opacity)
          }
        }
        Section("色标") {
          HStack(spacing: 14) {
            ForEach(TopicColor.allCases) { option in
              Button {
                withAnimation(ContentMotion.quick) { color = option }
              } label: {
                Circle()
                  .fill(option.color)
                  .frame(width: 30, height: 30)
                  .overlay {
                    if option == color {
                      Image(systemName: "checkmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .transition(.scale.combined(with: .opacity))
                    }
                  }
                  .scaleEffect(option == color ? 1.1 : 1)
              }
              .buttonStyle(.plain)
              .accessibilityLabel(option.title)
              .accessibilityAddTraits(option == color ? .isSelected : [])
            }
          }
          .padding(.vertical, 4)
        }
      }
      .themedList()
      .animation(ContentMotion.quick, value: duplicate)
      .navigationTitle(isCreating ? "新建主题" : "编辑主题")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(isCreating ? "创建" : "保存", action: commit)
            .disabled(trimmed.isEmpty || duplicate)
            .accessibilityIdentifier("topic-save-button")
        }
      }
      .onAppear { nameFocused = true }
    }
    .presentationDetents([.medium])
  }

  private var isCreating: Bool {
    if case .create = target { return true }
    return false
  }

  private func commit() {
    guard !trimmed.isEmpty, !duplicate else { return }
    onSave(trimmed, color)
    dismiss()
  }
}

// MARK: - 批量移入会议

/// 多选会议移入某主题；显示每场会议当前所属主题。
struct TopicMeetingPickerSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.modelContext) private var modelContext
  @Environment(AppState.self) private var appState

  let topic: MeetingTopic
  let topics: [MeetingTopic]
  let meetings: [MeetingRecord]

  @State private var selection = Set<UUID>()
  @State private var query = ""

  private var candidates: [MeetingRecord] {
    let pool = meetings.filter { $0.topicID != topic.id }
    return MeetingSearch.search(pool, query: query).map(\.meeting)
  }

  var body: some View {
    NavigationStack {
      List(candidates, selection: $selection) { meeting in
        VStack(alignment: .leading, spacing: 4) {
          Text(meeting.title).lineLimit(2)
          HStack(spacing: 6) {
            Text(LibraryDate.relative(meeting.startedAt))
            if let current = topics.first(where: { $0.id == meeting.topicID }) {
              Circle().fill(current.color.color).frame(width: 6, height: 6)
              Text(current.name)
            } else {
              Text("未归类")
            }
          }
          .font(.caption)
          .foregroundStyle(.secondary)
        }
        .tag(meeting.id)
      }
      .environment(\.editMode, .constant(.active))
      .themedList()
      .searchable(text: $query, prompt: "搜索会议")
      .overlay {
        if candidates.isEmpty {
          ContentUnavailableView("没有可移入的会议", systemImage: "tray")
        }
      }
      .navigationTitle("移入「\(topic.name)」")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(selection.isEmpty ? "移入" : "移入 \(selection.count) 场") { commit() }
            .disabled(selection.isEmpty)
        }
      }
    }
  }

  private func commit() {
    let moved = meetings.filter { selection.contains($0.id) }
    for meeting in moved {
      meeting.topicID = topic.id
      meeting.updatedAt = .now
    }
    try? modelContext.save()
    appState.showToast("已将 \(moved.count) 场会议移入「\(topic.name)」")
    dismiss()
  }
}
