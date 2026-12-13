//
//  ExportSheetView.swift
//  MeetingAssistant
//
//  导出面板：按交付物分组（纪要文档 / 原文转写 / 字幕 / 音频与备份 / 视觉纪要）选格式，
//  按需切换「带时间戳 / 带发言人」，下方实时预览将写进文件的内容，主按钮写盘后打开系统分享。
//  所属层：视图层（Sheet）。
//

import SwiftData
import SwiftUI

// MARK: - 入口按钮

/// 文档页眉的导出按钮：点按时拍下会议快照并弹出导出面板。
struct MeetingExportButton: View {
  let meeting: MeetingRecord
  @State private var session: ExportSession?

  var body: some View {
    Button {
      session = ExportSession(snapshot: MeetingExportSnapshot(meeting: meeting))
    } label: {
      Image(systemName: "square.and.arrow.up")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)
        .frame(width: 34, height: 34)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("分享或导出")
    .sheet(item: $session) { session in
      ExportSheetView(meeting: meeting, snapshot: session.snapshot)
    }
  }
}

/// 一次导出会话：快照在打开面板时固定，预览与最终文件基于同一份数据。
struct ExportSession: Identifiable {
  let id = UUID()
  let snapshot: MeetingExportSnapshot
}

// MARK: - 导出面板

struct ExportSheetView: View {
  let meeting: MeetingRecord
  let snapshot: MeetingExportSnapshot

  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var plates

  private let groups: [ExportGroup]
  @State private var choiceID: String
  /// 每组上次选中的格式：切回该组时回到原位，而不是重置为第一项。
  @State private var rememberedChoice: [String: String] = [:]
  /// 组切换方向（+1 向后 / −1 向前），决定格式行从哪一侧滑入。
  @State private var direction: CGFloat = 1
  @State private var includeTimestamps = true
  @State private var includeSpeakers = true
  @State private var isExporting = false
  @State private var exportCount = 0
  @State private var shareItem: ShareItem?
  @State private var errorMessage: String?

  init(meeting: MeetingRecord, snapshot: MeetingExportSnapshot) {
    self.meeting = meeting
    self.snapshot = snapshot
    let groups = ExportCatalog.groups(
      hasTranscript: !snapshot.segments.isEmpty,
      hasAudio: snapshot.audioURL != nil,
      visualReady: snapshot.visualReady
    )
    self.groups = groups
    _choiceID = State(initialValue: groups.first?.choices.first?.id ?? "summary-docx")
  }

  // MARK: 派生

  private var choice: ExportChoice {
    groups.lazy.flatMap(\.choices).first { $0.id == choiceID } ?? groups[0].choices[0]
  }

  private var group: ExportGroup {
    groups.first { $0.choices.contains(choice) } ?? groups[0]
  }

  private var options: ExportOptions {
    ExportOptions(
      scope: choice.scope,
      includeTimestamps: includeTimestamps,
      includeSpeakers: includeSpeakers
    )
  }

  private var fileName: String {
    ExportFormatter.fileName(snapshot, format: choice.format, scope: choice.scope)
  }

  private var preview: String? {
    ExportFormatter.preview(snapshot, format: choice.format, options: options)
  }

  /// 预览内容身份：格式或选项变化时整块交叉淡入，并让滚动回到顶部。
  private var previewKey: String {
    "\(choice.id)-\(choice.offersTimestamps && includeTimestamps)-\(choice.offersSpeakers && includeSpeakers)"
  }

  private var selectionAnimation: Animation {
    reduceMotion ? .easeOut(duration: 0.15) : ContentMotion.quick
  }

  // MARK: 视图

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 14) {
        groupPicker
        formatPicker
        if choice.offersTimestamps || choice.offersSpeakers {
          optionToggles
            .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
        }
        previewCard
      }
      .padding(.horizontal, 20)
      .padding(.top, 4)
      .frame(maxHeight: .infinity, alignment: .top)
      .safeAreaInset(edge: .bottom, spacing: 12) { exportButton }
      .background(MeetingTheme.canvas)
      .navigationTitle("导出")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.subheadline.weight(.semibold))
          }
          .accessibilityLabel("关闭")
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .presentationBackground(MeetingTheme.canvas)
    .sensoryFeedback(.selection, trigger: choiceID)
    .sensoryFeedback(.success, trigger: exportCount)
    .sheet(item: $shareItem) { item in
      ShareSheet(items: [item.url])
        .presentationDetents([.medium, .large])
    }
    .alert(
      "导出失败",
      isPresented: Binding(
        get: { errorMessage != nil },
        set: { if !$0 { errorMessage = nil } }
      )
    ) {
      Button("好") { errorMessage = nil }
    } message: {
      Text(errorMessage ?? "")
    }
  }

  // MARK: 分组与格式

  /// 交付物分组：横向胶囊，选中底板在组间滑动（同一个对象换位置）。
  private var groupPicker: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(groups) { candidate in
          let selected = candidate.id == group.id
          Button {
            select(group: candidate)
          } label: {
            Text(candidate.label)
              .font(.subheadline.weight(selected ? .semibold : .regular))
              .foregroundStyle(selected ? DesignTokens.accentText : .secondary)
              .padding(.horizontal, 14)
              .padding(.vertical, 8)
              .background {
                if selected {
                  Capsule()
                    .fill(MeetingTheme.primarySoft)
                    .plate(id: "group", in: plates, enabled: !reduceMotion)
                }
              }
              .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
    }
    .scrollClipDisabled()
  }

  /// 当前组的格式：等宽图块，换组时整行从切换方向滑入。
  private var formatPicker: some View {
    HStack(spacing: 8) {
      ForEach(group.choices) { candidate in
        let selected = candidate.id == choice.id
        Button {
          withAnimation(selectionAnimation) {
            choiceID = candidate.id
            rememberedChoice[group.id] = candidate.id
          }
        } label: {
          VStack(spacing: 6) {
            Image(systemName: candidate.systemImage)
              .font(.title3)
            Text(candidate.label)
              .font(.footnote.weight(.medium))
              .lineLimit(1)
              .minimumScaleFactor(0.8)
          }
          .foregroundStyle(selected ? DesignTokens.accentText : .primary)
          .frame(maxWidth: .infinity, minHeight: 68)
          // 选中底板垫在图标与文字之下：叠在上面会把内容蒙成"禁用"的灰度。
          .background {
            ZStack {
              RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(MeetingTheme.surface)
              if selected {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                  .fill(MeetingTheme.primarySoft.opacity(0.6))
                  .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                      .strokeBorder(MeetingTheme.primary, lineWidth: 1.5)
                  )
                  .plate(id: "format-\(group.id)", in: plates, enabled: !reduceMotion)
              }
            }
          }
          .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(group.label)，\(candidate.label)")
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .id(group.id)
    .transition(groupTransition)
  }

  private var groupTransition: AnyTransition {
    if reduceMotion { return .opacity }
    return .asymmetric(
      insertion: .offset(x: 28 * direction).combined(with: .opacity),
      removal: .offset(x: -28 * direction).combined(with: .opacity)
    )
  }

  private var optionToggles: some View {
    HStack(spacing: 8) {
      if choice.offersTimestamps {
        Toggle(isOn: $includeTimestamps.animation(selectionAnimation)) {
          Label("带时间戳", systemImage: "clock")
        }
      }
      if choice.offersSpeakers {
        Toggle(isOn: $includeSpeakers.animation(selectionAnimation)) {
          Label("带发言人", systemImage: "person")
        }
      }
    }
    .toggleStyle(.button)
    .buttonBorderShape(.capsule)
    .controlSize(.small)
    .font(.footnote.weight(.medium))
    .tint(MeetingTheme.primary)
  }

  // MARK: 预览

  /// 预览卡：文件名 + 将写进文件的文本（等宽、可滚动、截断约 2600 字）。
  private var previewCard: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Image(systemName: choice.systemImage)
          .foregroundStyle(MeetingTheme.primary)
        Text(fileName)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 8)
        if choice.format == .audio, let size = audioSize {
          Text(size).foregroundStyle(.secondary)
        }
      }
      .font(.footnote.weight(.medium))
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .accessibilityElement(children: .combine)

      Divider().overlay(MeetingTheme.divider)

      Group {
        if let preview {
          ScrollView {
            Text(preview)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(.secondary)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(14)
          }
          .accessibilityLabel("预览")
        } else {
          Image(systemName: choice.systemImage)
            .font(.system(size: 40, weight: .light))
            .foregroundStyle(.tertiary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityHidden(true)
        }
      }
      .frame(maxWidth: .infinity, minHeight: 96, maxHeight: .infinity)
      .id(previewKey)
      .transition(.opacity)
    }
    .cardSurface(cornerRadius: 16)
  }

  private var audioSize: String? {
    guard let url = snapshot.audioURL,
      let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber
    else { return nil }
    return ByteCountFormatter.string(fromByteCount: bytes.int64Value, countStyle: .file)
  }

  // MARK: 导出

  /// 主操作：同一个按钮在导出中形变为进度指示，不跳出新视图。
  private var exportButton: some View {
    Button {
      Task { await runExport() }
    } label: {
      ZStack {
        Text(exportTitle)
          .opacity(isExporting ? 0 : 1)
        ProgressView()
          .tint(.white)
          .opacity(isExporting ? 1 : 0)
      }
      .font(.headline)
      .frame(maxWidth: .infinity, minHeight: 50)
      .contentTransition(.opacity)
    }
    .buttonStyle(.borderedProminent)
    .buttonBorderShape(.roundedRectangle(radius: 14))
    .tint(MeetingTheme.primaryStrong)
    .disabled(isExporting)
    .accessibilityLabel(isExporting ? "正在导出" : exportTitle)
    .padding(.horizontal, 20)
    .padding(.bottom, 8)
  }

  /// 「导出 Word 文档」「导出纯文本」：西文标签前留空格。
  private var exportTitle: String {
    let isLatin = choice.label.unicodeScalars.first.map { $0.isASCII } ?? false
    return isLatin ? "导出 \(choice.label)" : "导出\(choice.label)"
  }

  private func select(group candidate: ExportGroup) {
    guard candidate.id != group.id else { return }
    let from = groups.firstIndex(of: group) ?? 0
    let to = groups.firstIndex(of: candidate) ?? 0
    direction = to >= from ? 1 : -1
    withAnimation(selectionAnimation) {
      choiceID = rememberedChoice[candidate.id] ?? candidate.choices[0].id
    }
  }

  @MainActor
  private func runExport() async {
    withAnimation(selectionAnimation) { isExporting = true }
    defer { withAnimation(selectionAnimation) { isExporting = false } }
    do {
      let url = try await ExportService().export(
        snapshot: snapshot,
        meeting: meeting,
        format: choice.format,
        options: options
      )
      exportCount += 1
      shareItem = ShareItem(url: url)
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}

// MARK: - 选中底板

private extension View {
  /// 选中底板的共享几何：减弱动态效果时不滑动，只随选中态淡入淡出。
  @ViewBuilder
  func plate(id: String, in namespace: Namespace.ID, enabled: Bool) -> some View {
    if enabled {
      matchedGeometryEffect(id: id, in: namespace)
    } else {
      self
    }
  }
}
