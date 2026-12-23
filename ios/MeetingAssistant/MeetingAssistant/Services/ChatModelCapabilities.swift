//
//  ChatModelCapabilities.swift
//  MeetingAssistant
//
//  OpenAI 兼容 chat/completions 的可选参数：按模型名决定发哪些，被拒后决定去掉哪些。
//  AI 总结、AI 问答与 AI 校对共用同一套规则（规则与桌面端 llm-capabilities.mjs 对齐）：
//  - 新推理模型收到自定义 temperature 会返回 400，因此不发送；
//  - 思考档位只在会后终稿发送，且只发给已知支持的模型；
//  - 认不出的模型照旧发送 temperature、不发送思考档位。
//  所属层：服务层（纯函数，无网络）。
//

import Foundation

// MARK: - 模型能力

/// 从模型名推断的请求参数限制。
struct ChatModelCapabilities: Equatable {
  /// 是否接受自定义 temperature。
  var acceptsTemperature = true
  /// 会后终稿使用的 reasoning_effort；nil 表示不发送。
  var finalReasoningEffort: String?

  /// 解析模型名；容忍网关前缀（openai/…、Pro/zai-org/…、us.anthropic.…）与日期后缀。
  static func resolve(_ model: String) -> ChatModelCapabilities {
    let id = model.lowercased()
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: "/").last.map(String.init) ?? ""

    // gpt-35 是 Azure 对 GPT-3.5 的写法；gpt-latest 是聚合网关指向最新 GPT 的别名。
    if let version = version(in: id, pattern: "(?:chat)?gpt-?([0-9]{1,2})(?![0-9])"), version.major != 35 {
      return version.major >= 5 ? .init(acceptsTemperature: false, finalReasoningEffort: "medium") : .init()
    }
    if matches(id, "gpt-latest") {
      return .init(acceptsTemperature: false, finalReasoningEffort: "medium")
    }
    if matches(id, "o[0-9](?![a-z0-9])") {
      return .init(acceptsTemperature: false)
    }
    if let version = version(in: id, pattern: "kimi-?k([0-9]{1,2})(?![0-9])"), version.major >= 2 {
      return .init(acceptsTemperature: false, finalReasoningEffort: version.major >= 3 ? "high" : nil)
    }
    if matches(id, "minimax") {
      return .init(acceptsTemperature: false)
    }
    // 次版本只认一两位数字，避免把 claude-opus-4-20250514 的日期当成次版本。
    if let version = version(
      in: id, pattern: "claude-(?:[a-z]+-)?([0-9]{1,2})(?![0-9])(?:[-.]([0-9]{1,2})(?![0-9]))?")
    {
      let isOpus47 = id.contains("opus") && version.major == 4 && version.minor >= 7
      return .init(acceptsTemperature: !(version.major >= 5 || isOpus47))
    }
    // GLM 的次版本只用点号分隔；glm-4-9b 里的 9b 是参数量。
    if let version = version(in: id, pattern: "glm-?([0-9]{1,2})(?![0-9])(?:\\.([0-9]{1,2}))?"),
      version.major > 5 || (version.major == 5 && version.minor >= 2)
    {
      return .init(finalReasoningEffort: "high")
    }
    return .init()
  }

  /// 模型族名必须从词首开始，避免命中名字中间的片段。
  private static let wordStart = "(?<![a-z0-9])"

  private static func matches(_ id: String, _ pattern: String) -> Bool {
    id.range(of: wordStart + pattern, options: .regularExpression) != nil
  }

  /// 取第一处匹配的主、次版本号；没有次版本按 0。
  private static func version(in id: String, pattern: String) -> (major: Int, minor: Int)? {
    guard
      let regex = try? NSRegularExpression(pattern: wordStart + pattern),
      let match = regex.firstMatch(in: id, range: NSRange(id.startIndex..., in: id))
    else { return nil }
    func number(_ group: Int) -> Int? {
      guard group < match.numberOfRanges, let range = Range(match.range(at: group), in: id) else { return nil }
      return Int(id[range])
    }
    guard let major = number(1) else { return nil }
    return (major, number(2) ?? 0)
  }
}

// MARK: - 可选参数与回退

/// 一次请求里可以去掉的参数（model 与 messages 之外的全部）。
struct ChatRequestOptions: Equatable {
  enum Parameter: String, CaseIterable {
    case temperature
    case reasoningEffort = "reasoning_effort"
    case responseFormat = "response_format"
    case stream

    /// 服务端报错里指代该参数的写法。
    fileprivate var aliases: String {
      switch self {
      case .temperature: "temperature"
      case .reasoningEffort: "reasoning[_. ]?effort"
      case .responseFormat: "response[_ ]?format|json_object"
      case .stream: "stream|streaming"
      }
    }
  }

  var temperature: Double?
  var reasoningEffort: String?
  var jsonObject = false
  var stream = false

  /// 按模型能力组装参数：不支持的 temperature 与思考档位直接不发送。
  static func make(
    model: String,
    temperature: Double,
    isFinalSummary: Bool = false,
    jsonObject: Bool = false,
    stream: Bool = false
  ) -> ChatRequestOptions {
    let capabilities = ChatModelCapabilities.resolve(model)
    return ChatRequestOptions(
      temperature: capabilities.acceptsTemperature ? temperature : nil,
      reasoningEffort: isFinalSummary ? capabilities.finalReasoningEffort : nil,
      jsonObject: jsonObject,
      stream: stream
    )
  }

  /// 当前会发送的可选参数。
  var sent: Set<Parameter> {
    var result: Set<Parameter> = []
    if temperature != nil { result.insert(.temperature) }
    if reasoningEffort != nil { result.insert(.reasoningEffort) }
    if jsonObject { result.insert(.responseFormat) }
    if stream { result.insert(.stream) }
    return result
  }

  func removing(_ parameters: Set<Parameter>) -> ChatRequestOptions {
    var next = self
    if parameters.contains(.temperature) { next.temperature = nil }
    if parameters.contains(.reasoningEffort) { next.reasoningEffort = nil }
    if parameters.contains(.responseFormat) { next.jsonObject = false }
    if parameters.contains(.stream) { next.stream = false }
    return next
  }

  /// 请求被拒后的下一次参数；nil 表示不该重试。
  /// 只处理 400/422：点名了已发送的参数就只去掉它们，没点名则退到最小请求体。
  /// 每次至少少一个参数，因此重试必然收敛。
  func fallback(status: Int, body: String) -> ChatRequestOptions? {
    guard status == 400 || status == 422, !sent.isEmpty else { return nil }
    let named = Self.namedParameters(in: body).intersection(sent)
    return removing(named.isEmpty ? sent : named)
  }

  /// 报错点名的参数：优先采信结构化的 error.param，否则在正文里按整词查找
  /// （整词匹配避免把 upstream 当成 stream）。
  static func namedParameters(in body: String) -> Set<Parameter> {
    if let param = errorParam(in: body) {
      let named = parameters(mentionedIn: param)
      if !named.isEmpty { return named }
    }
    return parameters(mentionedIn: body)
  }

  private static func parameters(mentionedIn text: String) -> Set<Parameter> {
    Set(Parameter.allCases.filter { parameter in
      text.range(
        of: "(?<![a-z0-9_])(?:\(parameter.aliases))(?![a-z0-9_])",
        options: [.regularExpression, .caseInsensitive]
      ) != nil
    })
  }

  private static func errorParam(in body: String) -> String? {
    guard
      let root = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
      let error = root["error"] as? [String: Any]
    else { return nil }
    return error["param"] as? String
  }
}

// MARK: - 请求体

/// chat 消息载荷。
struct ChatCompletionMessage: Encodable {
  let role: String
  let content: String
}

/// chat/completions 请求体；未启用的可选参数不出现在 JSON 里。
/// 不发送 max_tokens：推理模型会把思维链计入其中，导致正文被截断。
struct ChatCompletionRequestBody: Encodable {
  let model: String
  let messages: [ChatCompletionMessage]
  let options: ChatRequestOptions

  private enum CodingKeys: String, CodingKey {
    case model, messages, temperature, stream
    case reasoningEffort = "reasoning_effort"
    case responseFormat = "response_format"
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(model, forKey: .model)
    try container.encode(messages, forKey: .messages)
    try container.encodeIfPresent(options.temperature, forKey: .temperature)
    try container.encodeIfPresent(options.reasoningEffort, forKey: .reasoningEffort)
    if options.jsonObject { try container.encode(["type": "json_object"], forKey: .responseFormat) }
    if options.stream { try container.encode(true, forKey: .stream) }
  }
}
