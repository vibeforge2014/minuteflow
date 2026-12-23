//
//  RemoteAIConsentView.swift
//  MeetingAssistant
//
//  第三方 AI 授权：查看已同意接收会议内容的在线服务，并可撤回。
//

import SwiftUI

/// 导航位置：设置页「存储与隐私」内 NavigationLink push 进入。
struct RemoteAIConsentView: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private let consent = RemoteAIConsent.shared
  private static let dateStyle = Date.FormatStyle(locale: Locale(identifier: "zh_CN")).year().month().day()

  var body: some View {
    List {
      if consent.grants.isEmpty {
        ContentUnavailableView(
          "没有已授权的服务",
          systemImage: "hand.raised",
          description: Text("首次向在线服务发送会议内容前会询问你")
        )
      } else {
        Section {
          ForEach(consent.grants) { grant in
            HStack {
              VStack(alignment: .leading, spacing: 4) {
                Text(grant.serviceName)
                Text("\(grant.kind.title) · \(grant.grantedAt.formatted(Self.dateStyle))同意")
                  .font(.caption)
                  .foregroundStyle(.secondary)
              }
              Spacer()
              Button("撤回") {
                withAnimation(reduceMotion ? nil : ContentMotion.content) { consent.revoke(grant) }
              }
              .buttonStyle(.bordered)
              .accessibilityLabel("撤回对 \(grant.serviceName) 的\(grant.kind.title)授权")
            }
          }
        } footer: {
          Text("撤回后不再发送新的内容；已经发送的内容由对应服务处理。")
        }
      }
      Section {
        Link(destination: URL(string: "https://zensoft.top/minuteflow/privacy/")!) {
          Label("隐私政策", systemImage: "arrow.up.right.square")
        }
      }
    }
    .themedList()
    .navigationTitle("第三方 AI 授权")
    .navigationBarTitleDisplayMode(.inline)
  }
}
