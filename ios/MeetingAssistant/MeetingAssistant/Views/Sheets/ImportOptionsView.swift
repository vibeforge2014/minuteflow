//
//  ImportOptionsView.swift
//  MeetingAssistant
//
//  导入确认（对齐桌面端导入抽屉）：选中文件后可改会议标题，设置转录语言、
//  本次术语、所属主题与「转录后自动生成纪要」，确认按钮固定在底部。
//

import SwiftData
import SwiftUI

struct ImportOptionsView: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(AppPreferences.self) private var preferences
  @Environment(AppState.self) private var appState
  @Query(sort: \MeetingTopic.createdAt) private var topics: [MeetingTopic]

  let staged: StagedImport
  let onConfirm: (ImportOptions) -> Void
  let onCancel: () -> Void

  @State private var title = ""
  @State private var language = "zh-CN"
  @State private var termsText = ""
  @State private var autoSummarize = true
  @State private var topicID: UUID?

  var body: some View {
    NavigationStack {
      Form {
        Section {
          HStack(spacing: 12) {
            Image(systemName: "waveform")
              .font(.title2)
              .foregroundStyle(MeetingTheme.primary)
              .frame(width: 44, height: 44)
              .background(MeetingTheme.primarySoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
              TextField("会议标题", text: $title)
                .font(.headline)
                .accessibilityIdentifier("import-title-field")
              Text(fileMeta)
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          }
        }

        Section {
          Picker("转录语言", selection: $language) {
            Text("中文（简体）").tag("zh-CN")
            Text("English").tag("en-US")
            Text("日本語").tag("ja-JP")
          }
          if !topics.isEmpty {
            Picker("主题", selection: $topicID) {
              Text("未归类").tag(UUID?.none)
              ForEach(topics) { topic in
                Text(topic.name).tag(UUID?.some(topic.id))
              }
            }
          }
          TextField("本次术语（可选）", text: $termsText, axis: .vertical)
            .lineLimit(1...3)
            .onChange(of: termsText) { _, value in
              if value.count > 180 { termsText = String(value.prefix(180)) }
            }
            .accessibilityHint("用顿号或逗号分隔，帮助识别专有名词")
        }

        if preferences.summaryProvider == .openAICompatible {
          Section {
            Toggle("转录后自动生成纪要", isOn: $autoSummarize)
          }
        }
      }
      .themedList()
      .safeAreaInset(edge: .bottom) {
        Button {
          onConfirm(
            ImportOptions(
              title: title,
              language: language,
              extraTerms: ImportOptions.parseTerms(termsText),
              autoSummarize: autoSummarize && preferences.summaryProvider == .openAICompatible,
              topicID: topicID
            )
          )
          dismiss()
        } label: {
          Text("确认导入")
            .font(.headline)
            .frame(maxWidth: .infinity)
            .frame(height: 50)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.roundedRectangle(radius: 14))
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .accessibilityIdentifier("import-confirm-button")
      }
      .navigationTitle("导入录音")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") {
            onCancel()
            dismiss()
          }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .interactiveDismissDisabled()
    .onAppear {
      title = staged.originalName
      language = preferences.language
      topicID = appState.selectedTopicID
    }
  }

  private var fileMeta: String {
    let size = ByteCountFormatter.string(fromByteCount: Int64(staged.byteCount), countStyle: .file)
    return staged.duration > 1 ? "\(MeetingFormatters.compactDuration(staged.duration)) · \(size)" : size
  }
}
