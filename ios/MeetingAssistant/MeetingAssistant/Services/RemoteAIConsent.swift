//
//  RemoteAIConsent.swift
//  MeetingAssistant
//
//  第三方 AI 授权：把会议内容发给在线服务前，说明发什么、发给谁，并征得同意。
//  同意按「数据类型 + 服务地址」记录在本机，更换服务会重新询问，可在设置里撤回。
//  所有发送会议内容的入口（纪要、视觉纪要、问答、校对、远程转写）都必须先调用 require；
//  连接测试只发送内置示例，不在此列。
//  所属层：服务层。
//

import Observation
import UIKit

/// 会离开本机的数据类型；文字与音频分别征得同意。
enum RemoteAIDataKind: String, CaseIterable {
  case text
  case audio

  var title: String {
    switch self {
    case .text: "会议文字"
    case .audio: "录音文件"
    }
  }
}

/// 一项已同意的授权。
struct RemoteAIGrant: Identifiable, Equatable {
  let kind: RemoteAIDataKind
  /// 规范化后的服务地址（scheme://host[:port]）。
  let origin: String
  let grantedAt: Date

  var id: String { "\(kind.rawValue)|\(origin)" }
  var serviceName: String { RemoteAIConsent.serviceName(for: origin) }
}

/// 没有取得同意，内容未发送。
enum RemoteAIConsentError: LocalizedError, Equatable {
  /// 用户选择了「不允许」。
  case declined(service: String)
  /// 应用不在前台等原因，无法询问。
  case unavailable(service: String)

  var errorDescription: String? {
    switch self {
    case .declined(let service): "你没有允许把会议内容发送给 \(service)，内容未发送"
    case .unavailable(let service): "发送给 \(service) 前需要你的同意，请打开应用后重试"
    }
  }
}

@MainActor
@Observable
final class RemoteAIConsent {
  /// 可替换仅供测试注入。
  static var shared = RemoteAIConsent()

  enum Answer { case allowed, declined, unavailable }

  /// 询问界面；测试中替换为桩。
  typealias Prompter = @MainActor (_ kind: RemoteAIDataKind, _ origin: String) async -> Answer

  private static let storageKey = "privacy.remoteAIConsent"

  @ObservationIgnored private let defaults: UserDefaults
  @ObservationIgnored private let prompter: Prompter
  /// 进行中的询问：并发请求共用同一个弹窗。
  @ObservationIgnored private var pending: [String: Task<Answer, Never>] = [:]
  private var records: [String: Double]

  init(defaults: UserDefaults = .standard, prompter: @escaping Prompter = RemoteAIConsentPrompt.ask) {
    self.defaults = defaults
    self.prompter = prompter
    records = defaults.dictionary(forKey: Self.storageKey) as? [String: Double] ?? [:]
  }

  /// 已同意的授权，最近的在前。
  var grants: [RemoteAIGrant] {
    records.compactMap { key, time in
      let parts = key.split(separator: "|", maxSplits: 1).map(String.init)
      guard parts.count == 2, let kind = RemoteAIDataKind(rawValue: parts[0]) else { return nil }
      return RemoteAIGrant(kind: kind, origin: parts[1], grantedAt: Date(timeIntervalSince1970: time))
    }
    .sorted { ($0.grantedAt, $0.id) > ($1.grantedAt, $1.id) }
  }

  func isGranted(_ kind: RemoteAIDataKind, baseURL: String) -> Bool {
    guard let origin = Self.origin(of: baseURL) else { return false }
    return records[Self.key(kind, origin)] != nil
  }

  /// 确认已取得同意；没有则询问，未同意时抛出 RemoteAIConsentError。
  func require(_ kind: RemoteAIDataKind, baseURL: String) async throws {
    guard let origin = Self.origin(of: baseURL) else {
      throw RemoteAIConsentError.unavailable(service: baseURL)
    }
    let key = Self.key(kind, origin)
    if records[key] != nil { return }

    let task = pending[key] ?? Task { await prompter(kind, origin) }
    pending[key] = task
    let answer = await task.value
    pending[key] = nil
    switch answer {
    case .allowed:
      if records[key] == nil {
        records[key] = Date.now.timeIntervalSince1970
        persist()
      }
      try Task.checkCancellation()
    case .declined:
      throw RemoteAIConsentError.declined(service: Self.serviceName(for: origin))
    case .unavailable:
      throw RemoteAIConsentError.unavailable(service: Self.serviceName(for: origin))
    }
  }

  func revoke(_ grant: RemoteAIGrant) {
    records[grant.id] = nil
    persist()
  }

  private func persist() {
    defaults.set(records, forKey: Self.storageKey)
  }

  private static func key(_ kind: RemoteAIDataKind, _ origin: String) -> String {
    "\(kind.rawValue)|\(origin)"
  }

  /// 取地址的 scheme://host[:port]；同一服务改路径不需要重新同意。
  nonisolated static func origin(of baseURL: String) -> String? {
    guard
      let components = URLComponents(string: baseURL.trimmingCharacters(in: .whitespacesAndNewlines)),
      let scheme = components.scheme?.lowercased(),
      let host = components.host?.lowercased(), !host.isEmpty
    else { return nil }
    let defaultPort = scheme == "https" ? 443 : 80
    guard let port = components.port, port != defaultPort else { return "\(scheme)://\(host)" }
    return "\(scheme)://\(host):\(port)"
  }

  /// 已知厂商显示「名称（域名）」，其余只显示域名。
  nonisolated static func serviceName(for origin: String) -> String {
    let address = origin.components(separatedBy: "://").last ?? origin
    let presets = ModelServicePreset.summaryPresets + ModelServicePreset.transcriptionPresets
    guard let preset = presets.first(where: { Self.origin(of: $0.baseURL) == origin }) else { return address }
    return "\(preset.name)（\(address)）"
  }
}

// MARK: - 询问弹窗

/// 系统弹窗：可能从设置、引导等任意弹层上发起，因此直接展示在最上层控制器。
@MainActor
enum RemoteAIConsentPrompt {
  static func title(for origin: String) -> String {
    "允许把会议内容发送给 \(RemoteAIConsent.serviceName(for: origin))？"
  }

  static func message(for kind: RemoteAIDataKind) -> String {
    let content =
      switch kind {
      case .text:
        "生成纪要、AI 问答和 AI 校对时，会发送会议信息（标题、参与者、目标、议程）、笔记、转写、已有纪要和术语。录音不会发送。"
      case .audio:
        "转写导入的音频或重新转录时，会发送录音文件，以及包含参与者姓名的术语。"
      }
    return "\(content)\n\n这是你配置的第三方服务，将按它自己的隐私政策处理这些内容。可随时在「设置 → 第三方 AI 授权」撤回。"
  }

  static func ask(_ kind: RemoteAIDataKind, _ origin: String) async -> RemoteAIConsent.Answer {
    guard let presenter = await topController() else { return .unavailable }
    var answer: RemoteAIConsent.Answer?
    let alert = UIAlertController(title: title(for: origin), message: message(for: kind), preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "不允许", style: .cancel) { _ in answer = .declined })
    let allow = UIAlertAction(title: "同意", style: .default) { _ in answer = .allowed }
    alert.addAction(allow)
    alert.preferredAction = allow
    await withCheckedContinuation { continuation in
      presenter.present(alert, animated: true) { continuation.resume() }
    }
    // 弹窗也可能随下层页面一起被关闭而没有回答；此时按未询问处理，不会一直等待。
    while answer == nil, alert.presentingViewController != nil {
      try? await Task.sleep(for: .milliseconds(100))
    }
    if answer == nil { try? await Task.sleep(for: .milliseconds(300)) }
    return answer ?? .unavailable
  }

  /// 前台窗口最上层的控制器；等转场和其他弹窗结束。应用不在前台时返回 nil。
  private static func topController() async -> UIViewController? {
    while true {
      let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      guard
        let scene = scenes.first(where: { $0.activationState == .foregroundActive })
          ?? scenes.first(where: { $0.activationState == .foregroundInactive }),
        let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first,
        var top = window.rootViewController
      else { return nil }
      while let next = top.presentedViewController { top = next }
      let isSettled = !top.isBeingPresented && !top.isBeingDismissed && !(top is UIAlertController)
      if isSettled { return top }
      try? await Task.sleep(for: .milliseconds(100))
    }
  }
}
