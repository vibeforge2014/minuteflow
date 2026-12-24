//
//  VisualSummaryPoster.swift
//  MeetingAssistant
//
//  视觉纪要海报：对比表、状态卡片与定调高亮。
//

import SwiftData
import SwiftUI

/// iPhone/iPad 共用的原生视觉纪要画布；导出 PNG 时复用同一视图。
struct VisualSummaryPoster: View {
  let meeting: MeetingRecord
  let visual: VisualSummary

  var body: some View {
    VStack(alignment: .leading, spacing: 22) {
      VStack(alignment: .leading, spacing: 9) {
        Label("MINUTEFLOW 视觉纪要", systemImage: "sparkles")
          .font(.caption2.weight(.bold))
          .tracking(1.2)
          .foregroundStyle(MeetingTheme.primary)
        Text(visual.title)
          .font(.title2.weight(.bold))
          .tracking(-0.6)
        Text(visual.subtitle)
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 12) {
          Text(MeetingFormatters.dateTime(meeting.startedAt))
          if !meeting.participants.isEmpty { Text(meeting.participants.joined(separator: "、")) }
        }
        .font(.caption2)
        .foregroundStyle(.tertiary)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.bottom, 16)
      .overlay(alignment: .bottom) { Divider() }

      ForEach(visual.sections) { section in
        VisualSummarySectionView(section: section)
      }

      Text("内容由模型整理，版式由 MinuteFlow 在本机生成")
        .font(.caption2)
        .foregroundStyle(.tertiary)
        .frame(maxWidth: .infinity)
    }
    .padding(22)
    .background(MeetingTheme.surface, in: RoundedRectangle(cornerRadius: 18))
    .overlay { RoundedRectangle(cornerRadius: 18).stroke(MeetingTheme.divider) }
  }
}

private struct VisualSummarySectionView: View {
  let section: VisualSummarySection

  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 9) {
        Text(String(format: "%02d", section.number))
          .font(.caption.weight(.bold).monospacedDigit())
          .foregroundStyle(.white)
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .background(tone, in: RoundedRectangle(cornerRadius: 6))
        Text(section.title)
          .font(.headline)
        Rectangle()
          .fill(tone.opacity(0.25))
          .frame(height: 1)
      }

      switch section.layout {
      case .table:
        if let table = section.table { VisualSummaryTableView(table: table, tone: tone) }
      case .cards:
        if let cards = section.cards {
          // 一行放得下就平分宽度，放不下再折行，宽屏右侧不留空列。
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 10) {
              ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
                VisualSummaryCardView(card: card, tone: tone)
                  .frame(minWidth: 190, idealWidth: 190, maxWidth: .infinity)
              }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 190), spacing: 10)], spacing: 10) {
              ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
                VisualSummaryCardView(card: card, tone: tone)
              }
            }
          }
          .padding(10)
          .background(tone.opacity(0.07), in: RoundedRectangle(cornerRadius: 13))
        }
      case .callout:
        if let callout = section.callout {
          Label(callout, systemImage: "checkmark.seal.fill")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tone.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).stroke(tone.opacity(0.25)) }
        }
      }
    }
  }

  private var tone: Color {
    switch section.tone {
    case .coral: MeetingTheme.primary
    case .amber: MeetingTheme.warning
    case .violet: MeetingTheme.speakerViolet
    case .green: MeetingTheme.success
    }
  }
}

private struct VisualSummaryTableView: View {
  let table: VisualSummaryTable
  let tone: Color

  var body: some View {
    // 放得下就铺满宽度，放不下再横向滚动。
    ViewThatFits(in: .horizontal) {
      grid(maxColumnWidth: .infinity)
      ScrollView(.horizontal, showsIndicators: false) {
        grid(maxColumnWidth: 190)
      }
    }
    .padding(10)
    .background(tone.opacity(0.07), in: RoundedRectangle(cornerRadius: 13))
  }

  private func grid(maxColumnWidth: CGFloat) -> some View {
    Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
      GridRow {
        ForEach(Array(table.columns.enumerated()), id: \.offset) { _, column in
          Text(column)
            .font(.caption.weight(.semibold))
            .frame(minWidth: 118, maxWidth: maxColumnWidth, alignment: .leading)
            .padding(10)
            .background(tone.opacity(0.1))
        }
      }
      ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
        Divider()
        GridRow {
          ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
            Text(cell)
              .font(.caption)
              .fixedSize(horizontal: false, vertical: true)
              .frame(minWidth: 118, maxWidth: maxColumnWidth, alignment: .topLeading)
              .padding(10)
          }
        }
      }
    }
    .background(MeetingTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: 12))
  }
}

private struct VisualSummaryCardView: View {
  let card: VisualSummaryCard
  let tone: Color

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(alignment: .top) {
        Text(card.title).font(.subheadline.weight(.semibold))
        Spacer(minLength: 6)
        if let status = card.status {
          Text(status)
            .font(.caption2.weight(.medium))
            .foregroundStyle(tone)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .overlay { Capsule().stroke(tone.opacity(0.7)) }
        }
      }
      ForEach(Array(card.bullets.enumerated()), id: \.offset) { _, bullet in
        Label(bullet, systemImage: "circle.fill")
          .font(.caption)
          .symbolRenderingMode(.monochrome)
          .foregroundStyle(.secondary)
      }
      if let takeaway = card.takeaway {
        Text(takeaway)
          .font(.caption)
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(tone.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
      }
    }
    .padding(12)
    .background(MeetingTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: 11))
    .overlay { RoundedRectangle(cornerRadius: 11).stroke(tone.opacity(0.18)) }
  }
}
