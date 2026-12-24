import XCTest

@testable import MeetingAssistant

/// 请求参数按模型能力选择，以及被 400/422 拒绝后的逐项回退。
final class ChatModelCapabilitiesTests: XCTestCase {
  override func tearDown() {
    StubProtocol.reset()
    super.tearDown()
  }

  // MARK: - 推荐模型

  func testRecommendedModels() {
    let models = Dictionary(uniqueKeysWithValues: ModelServicePreset.summaryPresets.map { ($0.name, $0.model) })
    XCTAssertEqual(models["OpenAI"], "gpt-6.1-terra")
    XCTAssertEqual(models["Kimi"], "kimi-k3.1-pro")
  }

  @MainActor
  func testDefaultModelAppliesOnlyWhenNothingIsSaved() throws {
    let suite = "ChatModelCapabilitiesTests"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defaults.removePersistentDomain(forName: suite)
    defer { defaults.removePersistentDomain(forName: suite) }
    XCTAssertEqual(AppPreferences(defaults: defaults).summaryModel, "gpt-6.1-terra")

    defaults.set("gpt-5-mini", forKey: "model.summary.model")
    XCTAssertEqual(AppPreferences(defaults: defaults).summaryModel, "gpt-5-mini")
  }

  // MARK: - 模型能力

  func testTemperatureIsOmittedForModelsThatRejectIt() {
    let rejecting = [
      "gpt-5-mini", "gpt-5", "gpt-6.1-terra", "openai/gpt-6.1-terra", "~openai/gpt-latest", "chatgpt-5-latest",
      "o1", "o3-mini", "o4-mini-2025-04-16",
      "kimi-k2.6", "kimi-k3.1-pro", "moonshotai/Kimi-K2-Instruct",
      "minimax-m3", "MiniMaxAI/MiniMax-M2",
      "claude-opus-4-7", "claude-opus-4.8", "anthropic/claude-opus-4.7", "claude-opus-4-7-20260401",
      "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "us.anthropic.claude-fable-5-2",
    ]
    for model in rejecting {
      XCTAssertFalse(ChatModelCapabilities.resolve(model).acceptsTemperature, model)
      XCTAssertNil(ChatRequestOptions.make(model: model, temperature: 0.2).temperature, model)
    }
  }

  func testTemperatureIsKeptForOtherAndUnknownModels() {
    let accepting = [
      "gpt-4.1-mini", "gpt-4o", "chatgpt-4o-latest", "gpt-35-turbo", "gpt-oss-120b",
      "deepseek-flash", "qwen-plus", "glm-5.3", "Pro/zai-org/GLM-4.7", "gemini-3.6-flash", "moonshot-v1-128k",
      "claude-sonnet-4-6", "claude-opus-4-6", "claude-opus-4-20250514", "claude-3-5-sonnet-20241022",
      "my-internal-model", "foo1", "",
    ]
    for model in accepting {
      XCTAssertTrue(ChatModelCapabilities.resolve(model).acceptsTemperature, model)
      XCTAssertEqual(ChatRequestOptions.make(model: model, temperature: 0.2).temperature, 0.2, model)
    }
  }

  func testReasoningEffortForFinalSummary() {
    let expected: [String: String?] = [
      "gpt-5": "medium", "gpt-6.1-terra": "medium", "openai/gpt-6.1-terra": "medium",
      "kimi-k3.1-pro": "high", "glm-5.2": "high", "glm-5.3": "high", "zai-org/GLM-6": "high",
      "kimi-k2.6": nil, "glm-5": nil, "glm-5.1": nil, "glm-4-9b": nil, "GLM-4.7": nil,
      "o3": nil, "minimax-m3": nil, "claude-opus-5-6": nil, "gpt-4.1": nil, "my-internal-model": nil,
    ]
    for (model, effort) in expected {
      let final = ChatRequestOptions.make(model: model, temperature: 0.2, isFinalSummary: true)
      XCTAssertEqual(final.reasoningEffort, effort, model)
      XCTAssertNil(ChatRequestOptions.make(model: model, temperature: 0.2).reasoningEffort, model)
    }
  }

  func testRequestBodyOmitsDisabledParameters() throws {
    func keys(_ options: ChatRequestOptions) throws -> Set<String> {
      let body = ChatCompletionRequestBody(
        model: "m", messages: [ChatCompletionMessage(role: "user", content: "hi")], options: options)
      let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body))
      return Set(try XCTUnwrap(json as? [String: Any]).keys)
    }
    XCTAssertEqual(try keys(ChatRequestOptions()), ["model", "messages"])
    XCTAssertEqual(
      try keys(fullOptions), ["model", "messages", "temperature", "reasoning_effort", "response_format", "stream"])
  }

  // MARK: - 回退规则

  private let fullOptions = ChatRequestOptions(
    temperature: 0.2, reasoningEffort: "medium", jsonObject: true, stream: true)

  func testFallbackRemovesOnlyNamedParameters() {
    let cases: [(body: String, removed: Set<ChatRequestOptions.Parameter>)] = [
      ("Unsupported value: 'temperature' does not support 0.2 with reasoning models", [.temperature]),
      ("Unknown parameter: reasoning_effort", [.reasoningEffort]),
      ("response_format is not supported", [.responseFormat]),
      ("Streaming is disabled, set stream=false", [.stream]),
      ("temperature and response_format are not allowed", [.temperature, .responseFormat]),
    ]
    for (body, removed) in cases {
      for status in [400, 422] {
        XCTAssertEqual(fullOptions.fallback(status: status, body: body), fullOptions.removing(removed), body)
      }
    }
  }

  func testStructuredParamWinsOverMessageText() {
    let body = #"{"error":{"message":"Cannot combine with stream","param":"reasoning_effort"}}"#
    XCTAssertEqual(fullOptions.fallback(status: 400, body: body), fullOptions.removing([.reasoningEffort]))
  }

  func testFallbackUsesMinimalBodyWhenNothingSentIsNamed() {
    // upstream 不是 stream；点名了没发送的参数也等同于没点名。
    XCTAssertEqual(fullOptions.fallback(status: 400, body: "upstream error"), ChatRequestOptions())
    let withoutTemperature = fullOptions.removing([.temperature])
    XCTAssertEqual(withoutTemperature.fallback(status: 400, body: "bad temperature"), ChatRequestOptions())
  }

  func testFallbackIsRefusedForOtherStatusesAndMinimalBody() {
    for status in [401, 403, 404, 429, 500, 502] {
      XCTAssertNil(fullOptions.fallback(status: status, body: "temperature stream"), "\(status)")
    }
    XCTAssertNil(ChatRequestOptions().fallback(status: 400, body: "temperature"))
  }

  // MARK: - 端到端（桩网络）

  @MainActor
  private func requestSummary() async throws -> String {
    let service = SummaryService(sessionConfiguration: StubProtocol.configuration)
    return try await service.requestChatCompletion(
      endpoint: StubProtocol.url, apiKey: "test", model: "my-internal-model",
      systemPrompt: "s", userPrompt: "u", options: fullOptions, errorPrefix: "模型请求失败")
  }

  @MainActor
  func testSummaryRequestDropsNamedParametersOneByOneAndKeepsStreaming() async throws {
    StubProtocol.replies = [
      .init(status: 400, body: #"{"error":{"message":"bad","param":"temperature"}}"#),
      .init(status: 422, body: "reasoning_effort not supported"),
      .sse(["{\\\"ok\\\":", "true}"]),
    ]
    let content = try await requestSummary()
    XCTAssertEqual(content, #"{"ok":true}"#)
    XCTAssertEqual(
      StubProtocol.sentParameters,
      [
        ["temperature", "reasoning_effort", "response_format", "stream"],
        ["reasoning_effort", "response_format", "stream"],
        ["response_format", "stream"],
      ])
  }

  @MainActor
  func testSummaryRequestFallsBackToMinimalBodyOnce() async throws {
    StubProtocol.replies = [.init(status: 400, body: "bad request"), .init(status: 400, body: "bad request")]
    do {
      _ = try await requestSummary()
      XCTFail("应当抛出服务端错误")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("400"))
    }
    XCTAssertEqual(StubProtocol.sentParameters.count, 2)
    XCTAssertEqual(StubProtocol.sentParameters.last, [])
  }

  @MainActor
  func testSummaryRequestDoesNotRetryAuthOrRateLimitErrors() async {
    for status in [401, 403, 429] {
      StubProtocol.reset()
      StubProtocol.replies = [.init(status: status, body: "temperature response_format stream")]
      do {
        _ = try await requestSummary()
        XCTFail("应当抛出服务端错误")
      } catch {
        XCTAssertEqual(StubProtocol.sentParameters.count, 1, "\(status)")
      }
    }
  }

  // MARK: - 停用型号的请求错误

  private let kimiEndpoint = URL(string: "https://api.moonshot.cn/v1/chat/completions")!
  private let modelNotFound =
    #"{"error":{"message":"Not found the model or Permission denied","type":"resource_not_found_error"}}"#
  private let retiredAdvice = "Kimi 已停用 kimi-k2.6，请到「设置 → AI 总结」换成 kimi-k3.1-pro"

  func testRetiredModelFailureOnlyExplainsMissingModel() {
    func reason(_ status: Int, _ body: String, _ endpoint: URL, _ model: String) -> String? {
      ModelRetirement.requestFailure(status: status, body: body, endpoint: endpoint, model: model)
    }
    XCTAssertEqual(reason(404, modelNotFound, kimiEndpoint, "kimi-k2.6"), retiredAdvice)
    // 接口路径写错、其他状态码、在售型号与其他平台沿用原来的提示。
    XCTAssertNil(reason(404, #"{"code":5,"error":"url.not_found"}"#, kimiEndpoint, "kimi-k2.6"))
    XCTAssertNil(reason(401, modelNotFound, kimiEndpoint, "kimi-k2.6"))
    XCTAssertNil(reason(404, modelNotFound, kimiEndpoint, "kimi-k3.1-pro"))
    XCTAssertNil(reason(404, modelNotFound, StubProtocol.url, "kimi-k2.6"))
  }

  @MainActor
  func testSummaryAndChatExplainRetiredModel() async {
    StubProtocol.replies = [.init(status: 404, body: modelNotFound), .init(status: 404, body: modelNotFound)]
    do {
      _ = try await SummaryService(sessionConfiguration: StubProtocol.configuration).requestChatCompletion(
        endpoint: kimiEndpoint, apiKey: "test", model: "kimi-k2.6",
        systemPrompt: "s", userPrompt: "u", options: fullOptions, errorPrefix: "模型请求失败")
      XCTFail("应当抛出服务端错误")
    } catch {
      XCTAssertEqual(error.localizedDescription, "模型请求失败（404）：\(retiredAdvice)")
    }
    let session = URLSession(configuration: StubProtocol.configuration)
    defer { session.finishTasksAndInvalidate() }
    do {
      _ = try await MeetingChatStore.openAnswerStream(
        endpoint: kimiEndpoint, apiKey: "test", model: "kimi-k2.6",
        messages: [ChatCompletionMessage(role: "user", content: "hi")], session: session)
      XCTFail("应当抛出服务端错误")
    } catch {
      XCTAssertEqual(error.localizedDescription, "问答请求失败（404）：\(retiredAdvice)")
    }
  }

  @MainActor
  func testChatRequestFallsBackToWholeResponse() async throws {
    let session = URLSession(configuration: StubProtocol.configuration)
    defer { session.finishTasksAndInvalidate() }
    let whole = #"{"choices":[{"message":{"content":"回答"}}]}"#
    StubProtocol.replies = [
      .init(status: 400, body: "temperature is not supported"),
      .init(status: 400, body: "bad request"),
      .init(status: 200, body: whole),
    ]
    let bytes = try await MeetingChatStore.openAnswerStream(
      endpoint: StubProtocol.url, apiKey: "test", model: "my-internal-model",
      messages: [ChatCompletionMessage(role: "user", content: "hi")], session: session)
    var body = ""
    for try await line in bytes.lines { body += line }
    XCTAssertEqual(MeetingChatStore.wholeAnswer(from: body), "回答")
    XCTAssertNil(MeetingChatStore.wholeAnswer(from: "<html>"))
    XCTAssertEqual(StubProtocol.sentParameters, [["temperature", "stream"], ["stream"], []])
  }
}

// MARK: - 桩网络

/// 按顺序返回预置响应，并记录每次请求带了哪些可选参数。
private final class StubProtocol: URLProtocol {
  struct Reply {
    var status: Int
    var body: String
    var contentType = "application/json"

    static func sse(_ pieces: [String]) -> Reply {
      let lines = pieces.map { "data: {\"choices\":[{\"delta\":{\"content\":\"\($0)\"}}]}\n\n" }
      return Reply(status: 200, body: lines.joined() + "data: [DONE]\n\n", contentType: "text/event-stream")
    }
  }

  static let url = URL(string: "https://stub.test/v1/chat/completions")!
  nonisolated(unsafe) static var replies: [Reply] = []
  nonisolated(unsafe) static var sentParameters: [Set<String>] = []

  static var configuration: URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [StubProtocol.self]
    return config
  }

  static func reset() {
    replies = []
    sentParameters = []
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    let json = (try? JSONSerialization.jsonObject(with: Self.bodyData(of: request))) as? [String: Any] ?? [:]
    Self.sentParameters.append(Set(json.keys).subtracting(["model", "messages"]))
    guard !Self.replies.isEmpty else {
      client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
      return
    }
    let reply = Self.replies.removeFirst()
    let response = HTTPURLResponse(
      url: Self.url, statusCode: reply.status, httpVersion: nil,
      headerFields: ["Content-Type": reply.contentType])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  /// URLSession 会把 httpBody 转成流再交给协议。
  private static func bodyData(of request: URLRequest) -> Data {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4_096)
    while true {
      let count = stream.read(&buffer, maxLength: buffer.count)
      guard count > 0 else { return data }
      data.append(buffer, count: count)
    }
  }
}
