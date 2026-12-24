//
//  ModelCatalogService.swift
//  MeetingAssistant
//
//  模型服务目录（对齐桌面端 src/components/settings/profile-catalog.ts）：
//  - ModelServicePreset：常用 OpenAI 兼容厂商预设（按 国内 / 国际 / 兼容 分组）与
//    「粘贴的 Base URL → 已知厂商」识别；
//  - ModelRetirement：已停用或即将停用的型号与替代型号（对齐桌面端 shared/retired-models.mjs）；
//  - ModelCatalogService：GET {baseURL}/models 拉取可用模型 id 列表（对齐
//    electron/services/providers.mjs 的 listRemoteModels / parseModelListPayload）。
//  所属层：服务层（纯数据 + 无状态网络请求）。
//

import Foundation

// MARK: - 预设目录

/// 预设分组：与桌面端 llmProviderGroups 的展示顺序一致。
enum ModelPresetGroup: String, CaseIterable, Identifiable {
  case domestic = "国内厂商"
  case international = "国际厂商"
  case compatible = "兼容服务"

  var id: String { rawValue }
}

/// 常用 OpenAI 兼容供应商预设：一键预填官方端点与推荐模型。
/// iOS 端只走 OpenAI 兼容协议，Claude / Gemini 使用各自官方的 OpenAI 兼容端点。
struct ModelServicePreset: Identifiable, Hashable {
  /// 展示名。
  let name: String
  /// 官方 Base URL（New API 网关留空，由用户填自己的地址）。
  let baseURL: String
  /// 推荐模型名。
  let model: String
  /// 菜单分组。
  var group: ModelPresetGroup = .compatible

  var id: String { name }

  /// 预设端点的域名（空端点为 nil）。
  var host: String? { Self.host(of: baseURL) }

  /// 尚未配置过总结模型时的默认值，与 OpenAI 预设一致。
  static let defaultSummaryModel = "gpt-6.1-terra"

  /// AI 总结常用预设（模型 id 与桌面端 providerPresets 保持一致）。
  static let summaryPresets: [ModelServicePreset] = [
    .init(name: "DeepSeek", baseURL: "https://api.deepseek.com/v1", model: "deepseek-flash", group: .domestic),
    .init(name: "通义千问", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", group: .domestic),
    .init(name: "豆包", baseURL: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-2-0-lite-260215", group: .domestic),
    .init(name: "智谱 GLM", baseURL: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3", group: .domestic),
    .init(name: "Kimi", baseURL: "https://api.moonshot.cn/v1", model: "kimi-k3.1-pro", group: .domestic),
    .init(name: "MiniMax", baseURL: "https://api.minimaxi.com/v1", model: "minimax-m3", group: .domestic),
    .init(name: "SiliconFlow", baseURL: "https://api.siliconflow.cn/v1", model: "Pro/zai-org/GLM-4.7", group: .domestic),
    .init(name: "OpenAI", baseURL: "https://api.openai.com/v1", model: defaultSummaryModel, group: .international),
    .init(name: "Claude", baseURL: "https://api.anthropic.com/v1", model: "claude-sonnet-4-6", group: .international),
    .init(
      name: "Gemini",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-3.6-flash",
      group: .international
    ),
    .init(name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", model: "~openai/gpt-latest", group: .international),
    .init(name: "New API 网关", baseURL: "", model: "gpt-4.1-mini", group: .compatible),
  ]

  /// 转写常用预设。
  static let transcriptionPresets: [ModelServicePreset] = [
    .init(name: "OpenAI Whisper", baseURL: "https://api.openai.com/v1", model: "whisper-1", group: .international),
    .init(name: "New API 网关", baseURL: "", model: "whisper-1", group: .compatible),
  ]

  // MARK: - URL 识别（纯函数，便于单测）

  /// 解析地址的域名（小写）；未写协议时按 https 补全，地址尚未成型返回 nil。
  static func host(of rawURL: String) -> String? {
    let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
    guard
      let host = URLComponents(string: candidate)?.host?.lowercased(),
      host.contains(".") || host == "localhost"
    else { return nil }
    return host
  }

  /// 比较用的归一化地址：去空白、去末尾斜杠、小写。
  static func normalized(_ rawURL: String) -> String {
    var text = rawURL.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    while text.hasSuffix("/") { text.removeLast() }
    return text
  }

  /// 与当前地址完全一致的预设（空端点预设不参与匹配）。
  static func exactMatch(for baseURL: String, in presets: [ModelServicePreset]) -> ModelServicePreset? {
    let target = normalized(baseURL)
    guard !target.isEmpty else { return nil }
    return presets.first { !$0.baseURL.isEmpty && normalized($0.baseURL) == target }
  }

  /// 「套用预设」建议：地址域名命中已知厂商、但与预设端点不完全一致时返回该预设
  /// （不自动切换，避免覆盖用户输入；与桌面端 urlPresetSuggestion 一致）。
  static func suggestion(for baseURL: String, in presets: [ModelServicePreset]) -> ModelServicePreset? {
    guard exactMatch(for: baseURL, in: presets) == nil, let host = host(of: baseURL) else { return nil }
    return presets.first { $0.host == host }
  }

  /// 按分组整理（保持组内原顺序，省略空组）。
  static func grouped(_ presets: [ModelServicePreset]) -> [(group: ModelPresetGroup, presets: [ModelServicePreset])] {
    ModelPresetGroup.allCases.compactMap { group in
      let items = presets.filter { $0.group == group }
      return items.isEmpty ? nil : (group, items)
    }
  }
}

// MARK: - 停用型号

/// 已停用或即将停用的型号。只收录服务商官方公布的停用计划，且只在官方地址上匹配：
/// 企业网关和其他托管平台上的同名模型有各自的停用时间。
/// 这里只给出替代型号，不替用户更换，因为新旧型号价格不同。
/// 规则与查证来源见桌面端 shared/retired-models.mjs，两端同步修改。
struct ModelRetirement: Equatable {
  /// 服务商名称。
  let provider: String
  /// 用户当前填写的型号。
  let model: String
  /// 替代型号。
  let replacement: String
  /// 官方公布的停用时间（只到月份，不编造具体日期）。
  let date: String
  /// 官方已确认停用；false 表示仍是计划，到期后是否真的停用以服务商为准。
  let isRetired: Bool

  private static let kimiHosts: Set<String> = ["api.moonshot.cn", "api.moonshot.ai"]

  /// 自上而下取第一个匹配。
  private static let kimiModels: [(pattern: String, date: String, isRetired: Bool)] = [
    ("^kimi-k2\\.5(?![0-9])", "2026 年 8 月", true),
    ("^kimi-k2(?:-|$)", "2026 年 5 月", true),
    ("^kimi-k2\\.", "2026 年 12 月底", false),
  ]

  /// 查询某个地址上的型号是否停用；没有命中返回 nil。
  static func find(baseURL: String, model: String) -> ModelRetirement? {
    guard let host = ModelServicePreset.host(of: baseURL), kimiHosts.contains(host) else { return nil }
    let name = model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard
      let match = kimiModels.first(where: {
        name.range(of: $0.pattern, options: [.regularExpression, .caseInsensitive]) != nil
      })
    else { return nil }
    return ModelRetirement(
      provider: "Kimi", model: name, replacement: "kimi-k3.1-pro",
      date: match.date, isRetired: match.isRetired)
  }

  /// 设置页的一行说明。
  var notice: String {
    isRetired ? "\(model) 已停用" : "\(model) 计划 \(date)停用，新型号单价更高"
  }

  /// 请求返回 404 时的说明；不是停用造成的返回 nil，由调用方沿用原来的提示。
  /// Kimi 对写错的接口路径也返回 404（报文是 url.not_found），那不是型号的问题。
  static func requestFailure(status: Int, body: String, endpoint: URL, model: String) -> String? {
    guard status == 404, !body.contains("url.not_found"),
      let retirement = find(baseURL: endpoint.absoluteString, model: model)
    else { return nil }
    return "\(retirement.provider) 已停用 \(retirement.model)，请到「设置 → AI 总结」换成 \(retirement.replacement)"
  }
}

// MARK: - 模型列表

/// 拉取模型列表的错误（文案直接面向用户）。
enum ModelCatalogError: LocalizedError, Equatable {
  case invalidEndpoint
  case unauthorized
  case notSupported
  case rateLimited
  case server(Int)
  case timedOut
  case offline
  case network(String)
  case unreadable
  case empty

  var errorDescription: String? {
    switch self {
    case .invalidEndpoint: "Base URL 无效"
    case .unauthorized: "API Key 无效或无权访问"
    case .notSupported: "该服务不提供模型列表"
    case .rateLimited: "请求过于频繁，请稍后再试"
    case .server(let status): "服务返回错误（HTTP \(status)）"
    case .timedOut: "请求超时"
    case .offline: "网络不可用"
    case .network(let message): message
    case .unreadable: "无法解析服务返回的模型列表"
    case .empty: "服务没有返回任何模型"
    }
  }
}

/// OpenAI 兼容 /models 拉取：返回去重后的模型 id。
struct ModelCatalogService {
  /// 单次请求超时（秒）。
  static let timeout: TimeInterval = 15

  /// 由注入的会话发起请求（默认短超时的临时会话，便于测试替换）。
  var session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = ModelCatalogService.timeout
    configuration.timeoutIntervalForResource = ModelCatalogService.timeout
    return URLSession(configuration: configuration)
  }()

  /// 由 Base URL 推出 …/models 端点：容忍末尾斜杠、已带 /models，
  /// 以及误把完整的 /chat/completions 端点填进 Base URL 的情况。
  static func modelsEndpoint(baseURL: String) -> URL? {
    let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
    guard
      var components = URLComponents(string: trimmed),
      let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
      components.host?.isEmpty == false
    else { return nil }
    var path = components.path
    while path.hasSuffix("/") { path.removeLast() }
    for suffix in ["/chat/completions", "/audio/transcriptions"] where path.hasSuffix(suffix) {
      path.removeLast(suffix.count)
    }
    if !path.hasSuffix("/models") { path += "/models" }
    components.path = path
    components.query = nil
    return components.url
  }

  /// 解析 /models 响应：容忍 `{data:[…]}`、`{models:[…]}` 与顶层数组，条目可为字符串或
  /// 含 id / name 的对象；去掉 Gemini 的 `models/` 前缀，去重并按字母序排列。
  static func parseModelList(_ data: Data) throws -> [String] {
    guard let json = try? JSONSerialization.jsonObject(with: data) else {
      throw ModelCatalogError.unreadable
    }
    let items: [Any]
    if let object = json as? [String: Any] {
      if let list = object["data"] as? [Any] {
        items = list
      } else if let list = object["models"] as? [Any] {
        items = list
      } else {
        throw ModelCatalogError.unreadable
      }
    } else if let list = json as? [Any] {
      items = list
    } else {
      throw ModelCatalogError.unreadable
    }

    var seen = Set<String>()
    let ids = items.compactMap { item -> String? in
      let raw: String?
      if let text = item as? String {
        raw = text
      } else if let object = item as? [String: Any] {
        raw = (object["id"] as? String) ?? (object["name"] as? String)
      } else {
        raw = nil
      }
      guard var id = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return nil }
      if id.hasPrefix("models/") { id.removeFirst("models/".count) }
      return seen.insert(id).inserted ? id : nil
    }
    return ids.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
  }

  /// 拉取模型列表。
  /// - Parameters:
  ///   - baseURL: 服务 Base URL。
  ///   - apiKey: 密钥（为空时不带鉴权头，便于无鉴权的自建服务）。
  /// - Throws: ModelCatalogError（已映射为可读文案）。
  /// - 副作用：一次网络 GET。
  func fetchModels(baseURL: String, apiKey: String) async throws -> [String] {
    guard let endpoint = Self.modelsEndpoint(baseURL: baseURL) else {
      throw ModelCatalogError.invalidEndpoint
    }
    var request = URLRequest(url: endpoint, timeoutInterval: Self.timeout)
    request.httpMethod = "GET"
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    if !key.isEmpty {
      request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
      // Anthropic 的 /v1/models 走原生鉴权头；OpenAI 兼容的对话端点仍用 Bearer。
      if endpoint.host?.lowercased() == "api.anthropic.com" {
        request.setValue(key, forHTTPHeaderField: "x-api-key")
        request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
      }
    }

    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: request)
    } catch let error as URLError {
      switch error.code {
      case .timedOut: throw ModelCatalogError.timedOut
      case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: throw ModelCatalogError.offline
      case .cancelled: throw CancellationError()
      default: throw ModelCatalogError.network(error.localizedDescription)
      }
    }

    guard let http = response as? HTTPURLResponse else { throw ModelCatalogError.unreadable }
    switch http.statusCode {
    case 200..<300: break
    case 401, 403: throw ModelCatalogError.unauthorized
    case 404, 405, 501: throw ModelCatalogError.notSupported
    case 429: throw ModelCatalogError.rateLimited
    default: throw ModelCatalogError.server(http.statusCode)
    }

    let models = try Self.parseModelList(data)
    guard !models.isEmpty else { throw ModelCatalogError.empty }
    return models
  }
}
