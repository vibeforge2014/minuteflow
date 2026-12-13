//
//  ReleaseNotesView.swift
//  MeetingAssistant
//
//  更新日志：当前版本的更新内容 + 可折叠的历史版本（对齐桌面端 ReleaseNotesList）。
//

import SwiftUI

struct ReleaseNotesView: View {
  @Environment(\.dismiss) private var dismiss
  var showsDoneButton = false
  @State private var showsHistory = false

  var body: some View {
    List {
      if let current = ReleaseNotes.current {
        releaseSection(current)
        let history = ReleaseNotes.all.filter { $0.version != current.version }
        if !history.isEmpty {
          Section {
            DisclosureGroup("历史版本更新日志", isExpanded: $showsHistory) {
              ForEach(history) { note in
                VStack(alignment: .leading, spacing: 8) {
                  versionHeader(note)
                  sectionsBody(note)
                }
                .padding(.vertical, 6)
              }
            }
          }
        }
      } else {
        ContentUnavailableView("暂无更新日志", systemImage: "doc.text")
      }
    }
    .themedList()
    .navigationTitle("更新日志")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if showsDoneButton {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { dismiss() }
        }
      }
    }
  }

  private func releaseSection(_ note: ReleaseNote) -> some View {
    Section {
      sectionsBody(note)
    } header: {
      versionHeader(note)
    }
  }

  private func versionHeader(_ note: ReleaseNote) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Text(note.version).font(.headline)
      if let date = note.date {
        Text(date).font(.caption).foregroundStyle(.secondary)
      }
    }
    .textCase(nil)
  }

  @ViewBuilder
  private func sectionsBody(_ note: ReleaseNote) -> some View {
    ForEach(note.sections, id: \.title) { section in
      VStack(alignment: .leading, spacing: 6) {
        Text(section.title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(MeetingTheme.primary)
        ForEach(section.items, id: \.self) { item in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Circle().fill(.secondary).frame(width: 4, height: 4).accessibilityHidden(true)
            Text(item).font(.subheadline)
          }
        }
      }
      .padding(.vertical, 4)
    }
  }
}
