//
//  GlossarySettingsView.swift
//  MeetingAssistant
//
//  术语表（对齐桌面端 GlossarySettingsSection）：
//  1. 内置领域：5 个领域可常驻启用，展开预览内置术语与常见误听；
//  2. 自定义术语：标准术语 + 选填常见误听，粘贴多条自动拆分批量添加；左滑删除；
//  3. 批量编辑：整表以「每行一条」的文本编辑，完成时统一解析去重。
//

import SwiftUI

// MARK: - 纯逻辑

/// 术语表编辑规则（纯函数，便于单测）。
enum GlossaryEditor {
  /// 推荐条数：前 20 条优先进入语音识别提示，全部条目都用于 AI 校对。
  static let recommendedBudget = 20

  /// 批量拆分用的分隔符（换行之外）。
  private static let inlineSeparators: Set<Character> = [",", "，", "、", ";", "；"]
  /// 单条映射写法的标记：含这些标记的行整体视为一条（其中的顿号属于误听列表）。
  private static let mappingMarkers = ["->", "=>", "→", "=", "＝", "｜"]

  /// 拆分粘贴文本：先按行拆；不含映射标记的行再按 、，,；; 拆成多条。
  static func splitPasted(_ text: String) -> [String] {
    text
      .split(whereSeparator: \.isNewline)
      .flatMap { line -> [String] in
        let line = String(line)
        if mappingMarkers.contains(where: { line.contains($0) }) { return [line] }
        return line.split(whereSeparator: { inlineSeparators.contains($0) }).map(String.init)
      }
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
  }

  /// 输入框内容 → 待加入的原始条目：填了误听时合成一条，否则按粘贴规则拆分。
  static func incomingEntries(term: String, aliases: String) -> [String] {
    let term = term.trimmingCharacters(in: .whitespacesAndNewlines)
    let aliasText = aliases.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !term.isEmpty else { return [] }
    guard !aliasText.isEmpty else { return splitPasted(term) }
    let aliasList = aliasText
      .split(whereSeparator: { "、,，;；/\n".contains($0) })
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
    return [GlossaryEntry(term: term, aliases: aliasList).formatted]
  }

  /// 合并：同名术语（不区分大小写）原位更新写法并合并误听，新术语追加到末尾。
  static func merge(_ glossary: [String], adding incoming: [String]) -> [String] {
    var order: [String] = []
    var entries: [String: GlossaryEntry] = [:]
    func absorb(_ raw: String) {
      guard let parsed = GlossaryEntry.parse(raw) else { return }
      let key = parsed.term.lowercased()
      if var existing = entries[key] {
        existing.term = parsed.term
        for alias in parsed.aliases where !existing.aliases.contains(alias) {
          existing.aliases.append(alias)
        }
        entries[key] = existing
      } else {
        order.append(key)
        entries[key] = parsed
      }
    }
    glossary.forEach(absorb)
    incoming.forEach(absorb)
    return order.compactMap { entries[$0]?.formatted }
  }

  /// 批量编辑提交：每行一条，解析失败的行丢弃，同名术语保留第一条。
  static func normalizeBatch(_ text: String) -> [String] {
    var seen = Set<String>()
    return text
      .split(whereSeparator: \.isNewline)
      .compactMap { GlossaryEntry.parse(String($0)) }
      .filter { seen.insert($0.term.lowercased()).inserted }
      .map(\.formatted)
  }
}

// MARK: - 视图

/// 术语表设置页。
/// 导航位置：设置 → 模型服务 → 术语表（push）。
struct GlossarySettingsView: View {
  @Environment(AppPreferences.self) private var preferences
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// 正在预览的内置领域。
  @State private var expandedDomainID: String?
  /// 标准术语输入（支持粘贴多条）。
  @State private var termInput = ""
  /// 常见误听输入（选填）。
  @State private var aliasInput = ""
  /// 是否处于批量编辑。
  @State private var isBatchEditing = false
  /// 批量编辑草稿。
  @State private var batchDraft = ""

  @FocusState private var focusedField: Field?

  private enum Field: Hashable { case term, alias, batch }

  private var motion: Animation { reduceMotion ? .easeInOut(duration: 0.2) : ContentMotion.content }

  var body: some View {
    List {
      domainSection
      customSection
    }
    .themedList()
    .navigationTitle("术语表")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button(isBatchEditing ? "完成" : "批量编辑") {
          isBatchEditing ? commitBatch() : beginBatch()
        }
        .fontWeight(isBatchEditing ? .semibold : .regular)
      }
    }
    .onDisappear {
      if isBatchEditing { commitBatch() }
    }
  }

  // MARK: 内置领域

  private var domainSection: some View {
    Section {
      ForEach(HotwordLibrary.domains) { domain in
        domainRow(domain)
        if expandedDomainID == domain.id {
          domainPreview(domain)
            .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
        }
      }
    } header: {
      HStack {
        Text("内置领域")
        Spacer()
        InfoPopoverButton("内置领域说明", message: "常驻的领域每场会议都会启用；其余领域按会议标题与内容自动匹配。")
      }
    }
  }

  private func domainRow(_ domain: HotwordDomain) -> some View {
    let isExpanded = expandedDomainID == domain.id
    return HStack(spacing: 12) {
      Button {
        withAnimation(motion) {
          expandedDomainID = isExpanded ? nil : domain.id
        }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.tertiary)
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
          Text(domain.label)
            .foregroundStyle(.primary)
          Text("\(domain.terms.count)")
            .font(.subheadline.monospacedDigit())
            .foregroundStyle(.secondary)
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("\(domain.label)，\(domain.terms.count) 个术语")
      .accessibilityHint(isExpanded ? "收起词表" : "展开词表")

      Toggle("常驻\(domain.label)", isOn: pinBinding(domain.id))
        .labelsHidden()
    }
  }

  private func domainPreview(_ domain: HotwordDomain) -> some View {
    FlowLayout(spacing: 6, lineSpacing: 6) {
      ForEach(domain.terms, id: \.term) { entry in
        HStack(spacing: 4) {
          Text(entry.term)
            .font(.footnote.weight(.medium))
          if !entry.aliases.isEmpty {
            Text("← \(entry.aliases.prefix(2).joined(separator: " / "))")
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(MeetingTheme.primarySoft, in: Capsule())
        .accessibilityElement(children: .combine)
      }
    }
    .padding(.vertical, 4)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(domain.label)内置词表")
  }

  private func pinBinding(_ id: String) -> Binding<Bool> {
    Binding(
      get: { preferences.hotwordDomains.contains(id) },
      set: { pinned in
        if pinned {
          if !preferences.hotwordDomains.contains(id) { preferences.hotwordDomains.append(id) }
        } else {
          preferences.hotwordDomains.removeAll { $0 == id }
        }
      }
    )
  }

  // MARK: 自定义术语

  /// 列表行：以原始条目文本作标识（合并与批量编辑都会按术语去重），删除时行不会错位。
  private var entries: [(raw: String, entry: GlossaryEntry)] {
    preferences.glossary.map { raw in
      (raw, GlossaryEntry.parse(raw) ?? GlossaryEntry(term: raw, aliases: []))
    }
  }

  private var isOverBudget: Bool { preferences.glossary.count > GlossaryEditor.recommendedBudget }

  private var customSection: some View {
    Section {
      if isBatchEditing {
        batchEditor
          .transition(.opacity)
      } else {
        composer
        ForEach(entries, id: \.raw) { item in
          entryRow(item.entry)
            .transition(ContentMotion.insertion(reduceMotion: reduceMotion))
        }
        .onDelete { offsets in
          withAnimation(motion) { preferences.glossary.remove(atOffsets: offsets) }
        }
      }
    } header: {
      HStack(spacing: 6) {
        Text("自定义术语")
        Spacer()
        Text("\(preferences.glossary.count) / \(GlossaryEditor.recommendedBudget)")
          .font(.footnote.monospacedDigit())
          .foregroundStyle(isOverBudget ? MeetingTheme.warning : .secondary)
          .contentTransition(.numericText())
          .accessibilityLabel("已添加 \(preferences.glossary.count) 条，建议不超过 \(GlossaryEditor.recommendedBudget) 条")
        InfoPopoverButton("自定义术语说明") {
          VStack(alignment: .leading, spacing: 6) {
            Text("前 \(GlossaryEditor.recommendedBudget) 条优先用于语音识别，全部条目都会用于 AI 校对。")
            Text("误听写法：MinuteFlow = 密尼特弗洛、迷你福")
              .foregroundStyle(.secondary)
          }
        }
      }
    } footer: {
      if isOverBudget && !isBatchEditing {
        Text("已超过建议的 \(GlossaryEditor.recommendedBudget) 条，靠前的条目优先用于识别。")
          .transition(.opacity)
      }
    }
    .animation(motion, value: isOverBudget)
  }

  private var composer: some View {
    VStack(spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        TextField("标准术语", text: $termInput, axis: .vertical)
          .lineLimit(1...4)
          .focused($focusedField, equals: .term)
          .submitLabel(.done)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .onChange(of: termInput) { _, newValue in
            // 多行输入框里的回车视为「添加」；中间的换行来自粘贴，保留待拆分。
            if newValue.hasSuffix("\n") {
              termInput = String(newValue.dropLast())
              addEntries()
            }
          }
        Button {
          addEntries()
        } label: {
          Image(systemName: "plus.circle.fill")
            .font(.title3)
            .symbolRenderingMode(.hierarchical)
        }
        .buttonStyle(.borderless)
        .disabled(termInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        .accessibilityLabel("添加术语")
      }
      Divider()
      TextField("常见误听（选填）", text: $aliasInput)
        .focused($focusedField, equals: .alias)
        .submitLabel(.done)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .font(.subheadline)
        .onSubmit { addEntries() }
    }
    .padding(.vertical, 2)
  }

  private func entryRow(_ entry: GlossaryEntry) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(entry.term)
      if !entry.aliases.isEmpty {
        Text("← \(entry.aliases.joined(separator: " / "))")
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    }
    .accessibilityElement(children: .combine)
  }

  private var batchEditor: some View {
    TextEditor(text: $batchDraft)
      .focused($focusedField, equals: .batch)
      .font(.body.monospaced())
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .frame(minHeight: 220)
      .scrollContentBackground(.hidden)
      .overlay(alignment: .topLeading) {
        if batchDraft.isEmpty {
          Text("每行一条\nMinuteFlow = 密尼特弗洛\nQ3 复盘")
            .font(.body.monospaced())
            .foregroundStyle(.tertiary)
            .padding(.top, 8)
            .padding(.leading, 5)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
      }
      .accessibilityLabel("批量编辑自定义术语，每行一条")
  }

  // MARK: 动作

  /// 把输入框内容并入术语表并清空输入。
  private func addEntries() {
    let incoming = GlossaryEditor.incomingEntries(term: termInput, aliases: aliasInput)
    guard !incoming.isEmpty else { return }
    withAnimation(motion) {
      preferences.glossary = GlossaryEditor.merge(preferences.glossary, adding: incoming)
    }
    termInput = ""
    aliasInput = ""
    focusedField = .term
  }

  private func beginBatch() {
    batchDraft = preferences.glossary.joined(separator: "\n")
    withAnimation(motion) { isBatchEditing = true }
    focusedField = .batch
  }

  private func commitBatch() {
    let normalized = GlossaryEditor.normalizeBatch(batchDraft)
    focusedField = nil
    withAnimation(motion) {
      preferences.glossary = normalized
      isBatchEditing = false
    }
  }
}
