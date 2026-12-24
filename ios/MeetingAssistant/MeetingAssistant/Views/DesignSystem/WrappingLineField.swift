//
//  WrappingLineField.swift
//  MeetingAssistant
//
//  单行内容的可编辑文本：平时完整换行显示，点按后用单行输入框编辑。
//  不用 `TextField(axis: .vertical)`：拼音键盘下还没选词就按回车时，
//  它会丢掉正在输入的字母（iOS 27.3 实测），单行输入框会保留。
//  所属层：设计系统。
//

import SwiftUI

/// 平时换行显示全文、聚焦时单行编辑的文本框。
struct WrappingLineField: View {
  /// 占位文案，同时是读屏名称。
  let prompt: String
  @Binding var text: String
  @FocusState private var isFocused: Bool

  init(_ prompt: String, text: Binding<String>) {
    self.prompt = prompt
    _text = text
  }

  /// 是否盖上换行显示的全文；编辑中或没有内容时只留输入框。
  private var showsWrappedText: Bool { !isFocused && !text.isEmpty }

  var body: some View {
    ZStack(alignment: .topLeading) {
      // 输入框始终保留，读屏与聚焦都落在它上面；被全文盖住时只隐去文字。
      TextField(prompt, text: $text)
        .textFieldStyle(.plain)
        .foregroundStyle(showsWrappedText ? AnyShapeStyle(.clear) : AnyShapeStyle(.foreground))
        .focused($isFocused)
      if showsWrappedText {
        Text(text)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
          .onTapGesture { isFocused = true }
          .accessibilityHidden(true)
      }
    }
  }
}
