//
//  SpeakerManagerView.swift
//  MeetingAssistant
//
//  发言人管理：列出本场会议的发言人与片段数；改名作用于该发言人的全部片段，
//  合并把来源发言人的片段归到目标名下（需确认）。
//

import SwiftData
import SwiftUI

/// 发言人固定配色（“我”为主色，示例说话人有专属色）。
enum SpeakerPalette {
  static func color(for name: String) -> Color {
    switch name {
    case "我": MeetingTheme.primary
    case "刘婷": MeetingTheme.speakerViolet
    case "周哲": MeetingTheme.warning
    default: .secondary
    }
  }
}

struct SpeakerManagerView: View {
  let meeting: MeetingRecord
  @Environment(\.dismiss) private var dismiss
  @Environment(\.modelContext) private var modelContext
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @State private var renameSource: String?
  @State private var renameDraft = ""
  @State private var pendingMerge: MergeRequest?

  private struct MergeRequest: Identifiable {
    let source: String
    let target: String
    let count: Int
    var id: String { "\(source)=>\(target)" }
  }

  private var tallies: [SpeakerTally] {
    TranscriptEditing.speakerTallies(meeting.orderedSegments)
  }

  var body: some View {
    NavigationStack {
      List {
        ForEach(tallies) { tally in
          row(for: tally)
        }
      }
      .overlay {
        if tallies.isEmpty {
          ContentUnavailableView("暂无发言人", systemImage: "person.2")
        }
      }
      .animation(reduceMotion ? ContentMotion.quick : ContentMotion.content, value: tallies)
      .navigationTitle("发言人")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { dismiss() }
        }
      }
      .alert(
        "改名",
        isPresented: Binding(
          get: { renameSource != nil },
          set: { if !$0 { renameSource = nil } }
        )
      ) {
        TextField("称呼", text: $renameDraft)
        Button("确定") { commitRename() }
        Button("取消", role: .cancel) { renameSource = nil }
      } message: {
        if let source = renameSource {
          Text("「\(source)」的全部片段都会改用新名字。")
        }
      }
      .confirmationDialog(
        pendingMerge.map { "把「\($0.source)」合并到「\($0.target)」？" } ?? "",
        isPresented: Binding(
          get: { pendingMerge != nil },
          set: { if !$0 { pendingMerge = nil } }
        ),
        titleVisibility: .visible,
        presenting: pendingMerge
      ) { request in
        Button("合并 \(request.count) 段", role: .destructive) { merge(request) }
        Button("取消", role: .cancel) {}
      } message: { request in
        Text("「\(request.source)」的 \(request.count) 段会归到「\(request.target)」名下，之后不再单独列出。")
      }
    }
  }

  private func row(for tally: SpeakerTally) -> some View {
    HStack(spacing: 12) {
      Circle()
        .fill(SpeakerPalette.color(for: tally.name))
        .frame(width: 10, height: 10)
        .accessibilityHidden(true)
      Text(tally.name)
        .font(.body)
        .lineLimit(1)
      Spacer(minLength: 8)
      Text("\(tally.count) 段")
        .font(.subheadline.monospacedDigit())
        .foregroundStyle(.secondary)
        .contentTransition(.numericText())
      Menu {
        Button {
          beginRename(tally.name)
        } label: {
          Label("改名…", systemImage: "pencil")
        }
        let others = tallies.filter { $0.name != tally.name }
        if !others.isEmpty {
          Menu {
            ForEach(others) { other in
              Button(other.name) {
                pendingMerge = MergeRequest(source: tally.name, target: other.name, count: tally.count)
              }
            }
          } label: {
            Label("合并到", systemImage: "arrow.triangle.merge")
          }
        }
      } label: {
        Image(systemName: "ellipsis.circle")
          .font(.body)
          .foregroundStyle(.secondary)
          .frame(width: 32, height: 32)
          .contentShape(Rectangle())
      }
      .accessibilityLabel("\(tally.name) 的操作")
    }
    .contentShape(Rectangle())
    .onTapGesture { beginRename(tally.name) }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(tally.name)，\(tally.count) 段")
    .accessibilityAction(named: "改名") { beginRename(tally.name) }
  }

  private func beginRename(_ name: String) {
    renameDraft = name
    renameSource = name
  }

  private func commitRename() {
    guard let source = renameSource else { return }
    renameSource = nil
    let name = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name != source else { return }
    // 改成已有发言人的名字等同于合并：走带后果说明的确认。
    if let existing = tallies.first(where: { $0.name == name }) {
      let count = tallies.first(where: { $0.name == source })?.count ?? 0
      pendingMerge = MergeRequest(source: source, target: existing.name, count: count)
      return
    }
    apply(source: source, target: name)
  }

  private func merge(_ request: MergeRequest) {
    pendingMerge = nil
    apply(source: request.source, target: request.target)
  }

  private func apply(source: String, target: String) {
    withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.content) {
      let changed = TranscriptEditing.reassignSpeaker(from: source, to: target, in: meeting.orderedSegments)
      guard !changed.isEmpty else { return }
      TranscriptEditing.markTranscriptEdited(meeting)
    }
    try? modelContext.save()
  }
}
