//
//  TranscriptFindBar.swift
//  MeetingAssistant
//
//  转写面板的查找 / 替换条：从放大镜按钮形变展开（同一个输入框背景），
//  收起时缩回按钮位置。匹配计数 n/m、上一个 / 下一个、按发言人筛选、替换与全部替换。
//

import SwiftUI

/// 查找条。所有状态由转写面板持有；这里只负责呈现与转发操作。
struct TranscriptFindBar: View {
  @Binding var query: String
  @Binding var replacement: String
  @Binding var showsReplace: Bool
  @Binding var speakerFilter: String?
  let speakers: [String]
  let matchCount: Int
  /// 当前匹配（0 起）；matchCount 为 0 时忽略。
  let currentIndex: Int
  /// 与放大镜按钮共享的形变命名空间；减弱动态效果时为 nil。
  let morphNamespace: Namespace.ID?
  var onPrevious: () -> Void
  var onNext: () -> Void
  var onReplace: () -> Void
  var onReplaceAll: () -> Void
  var onDone: () -> Void

  @FocusState private var queryFocused: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        queryField
        Button(action: onPrevious) {
          Image(systemName: "chevron.up")
            .frame(width: 30, height: 32)
        }
        .disabled(matchCount == 0)
        .accessibilityLabel("上一个匹配")
        Button(action: onNext) {
          Image(systemName: "chevron.down")
            .frame(width: 30, height: 32)
        }
        .disabled(matchCount == 0)
        .accessibilityLabel("下一个匹配")
        Button("完成", action: onDone)
          .font(.subheadline.weight(.semibold))
      }
      .buttonStyle(.borderless)
      .tint(MeetingTheme.primary)

      HStack(spacing: 8) {
        speakerMenu
        Button {
          withAnimation(reduceMotion ? ContentMotion.quick : ContentMotion.morph) { showsReplace.toggle() }
        } label: {
          chip(title: "替换", systemImage: "arrow.left.arrow.right", active: showsReplace)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(showsReplace ? "收起替换" : "显示替换")
        .accessibilityAddTraits(showsReplace ? .isSelected : [])
        Spacer(minLength: 0)
      }

      if showsReplace {
        HStack(spacing: 8) {
          TextField("替换为", text: $replacement)
            .textFieldStyle(.plain)
            .font(.subheadline)
            .submitLabel(.done)
            .padding(.horizontal, 10)
            .frame(height: 34)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color(.tertiarySystemFill)))
            .accessibilityLabel("替换为")
          Button("替换", action: onReplace)
            .buttonStyle(.bordered)
            .disabled(matchCount == 0)
            .accessibilityLabel("替换当前匹配")
          Button("全部替换", action: onReplaceAll)
            .buttonStyle(.borderedProminent)
            .disabled(matchCount == 0)
        }
        .controlSize(.small)
        .tint(MeetingTheme.primary)
        .transition(
          reduceMotion
            ? .opacity
            : .move(edge: .top).combined(with: .opacity)
        )
      }
    }
    .task {
      // 等形变起步后再弹键盘，避免两段动画互相打断。
      try? await Task.sleep(for: .milliseconds(120))
      queryFocused = true
    }
  }

  private var queryField: some View {
    HStack(spacing: 6) {
      Image(systemName: "magnifyingglass")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      TextField("查找", text: $query)
        .textFieldStyle(.plain)
        .font(.subheadline)
        .focused($queryFocused)
        .submitLabel(.search)
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
        .onSubmit(onNext)
        .accessibilityLabel("查找转写内容")
      if !query.isEmpty {
        Text(matchCount == 0 ? "0" : "\(currentIndex + 1)/\(matchCount)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(matchCount == 0 ? AnyShapeStyle(MeetingTheme.warning) : AnyShapeStyle(.secondary))
          .contentTransition(.numericText())
          .accessibilityLabel(matchCount == 0 ? "没有匹配" : "第 \(currentIndex + 1) 个，共 \(matchCount) 个匹配")
        Button {
          query = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(.tertiary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("清除查找")
      }
    }
    .padding(.horizontal, 10)
    .frame(height: 34)
    .frame(maxWidth: .infinity)
    .background {
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .fill(Color(.tertiarySystemFill))
        .findMorph(namespace: morphNamespace)
    }
  }

  private var speakerMenu: some View {
    Menu {
      Picker("发言人", selection: $speakerFilter) {
        Text("全部发言人").tag(String?.none)
        ForEach(speakers, id: \.self) { name in
          Text(name).tag(String?.some(name))
        }
      }
    } label: {
      chip(
        title: speakerFilter ?? "全部发言人",
        systemImage: speakerFilter == nil ? "person.2" : "person.fill",
        active: speakerFilter != nil
      )
    }
    .buttonStyle(.plain)
    .accessibilityLabel("按发言人筛选，当前\(speakerFilter ?? "全部发言人")")
  }

  private func chip(title: String, systemImage: String, active: Bool) -> some View {
    Label(title, systemImage: systemImage)
      .font(.caption.weight(.medium))
      .lineLimit(1)
      .padding(.horizontal, 9)
      .padding(.vertical, 5)
      .foregroundStyle(active ? MeetingTheme.primary : Color.secondary)
      .background(
        Capsule().fill(active ? MeetingTheme.primary.opacity(0.12) : Color(.tertiarySystemFill))
      )
      .contentShape(Capsule())
  }
}

/// 放大镜按钮与查找框共享的形变 id。
enum TranscriptFindMorph {
  static let fieldID = "transcript-find-field"
}

extension View {
  /// 有命名空间时参与放大镜 ↔ 查找框的形变；减弱动态效果时不做形变。
  @ViewBuilder
  func findMorph(namespace: Namespace.ID?) -> some View {
    if let namespace {
      matchedGeometryEffect(id: TranscriptFindMorph.fieldID, in: namespace)
    } else {
      self
    }
  }
}
