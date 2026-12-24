import XCTest

@testable import MeetingAssistant

/// 设置页纯逻辑：术语表粘贴拆分与合并、预设 URL 识别、/models 响应解析。
final class SettingsLogicTests: XCTestCase {
  // MARK: - 术语表

  func testSplitPastedHandlesAllSeparators() {
    XCTAssertEqual(
      GlossaryEditor.splitPasted("MinuteFlow、Q3 复盘，SKU,OKR；北极星;GMV\nDAU\r\n  留存  "),
      ["MinuteFlow", "Q3 复盘", "SKU", "OKR", "北极星", "GMV", "DAU", "留存"]
    )
  }

  func testSplitPastedKeepsMappingLinesWhole() {
    XCTAssertEqual(
      GlossaryEditor.splitPasted("MinuteFlow = 密尼特弗洛、迷你福\n迷你 -> Mini\nSKU、OKR"),
      ["MinuteFlow = 密尼特弗洛、迷你福", "迷你 -> Mini", "SKU", "OKR"]
    )
  }

  func testIncomingEntriesWithAliasFormsSingleEntry() {
    XCTAssertEqual(
      GlossaryEditor.incomingEntries(term: " MinuteFlow ", aliases: "密尼特弗洛，迷你福"),
      ["MinuteFlow = 密尼特弗洛、迷你福"]
    )
    XCTAssertEqual(GlossaryEditor.incomingEntries(term: "  ", aliases: "x"), [])
    XCTAssertEqual(GlossaryEditor.incomingEntries(term: "A、B", aliases: ""), ["A", "B"])
  }

  func testMergeDeduplicatesCaseInsensitivelyAndUnionsAliases() {
    let merged = GlossaryEditor.merge(
      ["SKU", "MinuteFlow = 密尼特"],
      adding: ["minuteflow = 迷你福", "OKR", "sku"]
    )
    XCTAssertEqual(merged, ["sku", "minuteflow = 密尼特、迷你福", "OKR"])
  }

  func testNormalizeBatchDropsBlankAndDuplicateLines() {
    XCTAssertEqual(
      GlossaryEditor.normalizeBatch("SKU\n\n  OKR = 欧科尔 \nsku = 斯库\n"),
      ["SKU", "OKR = 欧科尔"]
    )
  }

  // MARK: - 预设 URL 识别

  private let presets = ModelServicePreset.summaryPresets

  func testExactMatchToleratesTrailingSlashAndCase() {
    XCTAssertEqual(ModelServicePreset.exactMatch(for: "https://api.deepseek.com/v1/", in: presets)?.name, "DeepSeek")
    XCTAssertEqual(ModelServicePreset.exactMatch(for: " HTTPS://api.openai.com/v1 ", in: presets)?.name, "OpenAI")
    XCTAssertNil(ModelServicePreset.exactMatch(for: "", in: presets))
  }

  func testSuggestionWhenHostMatchesButEndpointDiffers() {
    XCTAssertEqual(ModelServicePreset.suggestion(for: "https://api.deepseek.com", in: presets)?.name, "DeepSeek")
    XCTAssertEqual(ModelServicePreset.suggestion(for: "api.moonshot.cn", in: presets)?.name, "Kimi")
    XCTAssertEqual(
      ModelServicePreset.suggestion(for: "https://ark.cn-beijing.volces.com/api/v3/chat/completions", in: presets)?.name,
      "豆包"
    )
    // 已是预设端点、未知域名或尚未成型的地址都不提示。
    XCTAssertNil(ModelServicePreset.suggestion(for: "https://api.deepseek.com/v1", in: presets))
    XCTAssertNil(ModelServicePreset.suggestion(for: "https://my-gateway.example.com/v1", in: presets))
    XCTAssertNil(ModelServicePreset.suggestion(for: "https://", in: presets))
  }

  func testPresetsAreGroupedInDesktopOrder() {
    let groups = ModelServicePreset.grouped(presets).map(\.group)
    XCTAssertEqual(groups, [.domestic, .international, .compatible])
    XCTAssertEqual(ModelServicePreset.grouped(ModelServicePreset.transcriptionPresets).map(\.group), [.international, .compatible])
  }

  // MARK: - 停用型号

  func testKimiK2OnOfficialHostsGetsReplacement() {
    for model in ["kimi-k2.6", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", " Kimi-K2.6 "] {
      let retirement = ModelRetirement.find(baseURL: "https://api.moonshot.cn/v1", model: model)
      XCTAssertEqual(retirement?.replacement, "kimi-k3.1-pro", model)
      XCTAssertEqual(retirement?.isRetired, false, model)
    }
    for model in ["kimi-k2.5", "kimi-k2-0905-preview", "kimi-k2-thinking-turbo", "kimi-k2"] {
      let retirement = ModelRetirement.find(baseURL: "https://api.moonshot.ai/v1/", model: model)
      XCTAssertEqual(retirement?.replacement, "kimi-k3.1-pro", model)
      XCTAssertEqual(retirement?.isRetired, true, model)
    }
    XCTAssertEqual(
      ModelRetirement.find(baseURL: "https://api.moonshot.cn/v1", model: "kimi-k2.6")?.notice,
      "kimi-k2.6 计划 2026 年 12 月底停用，新型号单价更高")
    XCTAssertEqual(
      ModelRetirement.find(baseURL: "https://api.moonshot.cn/v1", model: "kimi-k2.5")?.notice, "kimi-k2.5 已停用")
  }

  func testCurrentModelsAndOtherHostsAreNotRetired() {
    for model in ["kimi-k3.1-pro", "kimi-k3", "kimi-k20", "moonshotai/kimi-k2.6", ""] {
      XCTAssertNil(ModelRetirement.find(baseURL: "https://api.moonshot.cn/v1", model: model), model)
    }
    for baseURL in [
      "https://gateway.example.com/v1", "https://api.siliconflow.cn/v1", "https://openrouter.ai/api/v1",
      "https://api.moonshot.cn.example.com/v1", "https://example.com/api.moonshot.cn/v1", "",
    ] {
      XCTAssertNil(ModelRetirement.find(baseURL: baseURL, model: "kimi-k2.6"), baseURL)
    }
  }

  func testRetirementReplacementMatchesKimiPreset() {
    let preset = presets.first { $0.name == "Kimi" }
    XCTAssertEqual(ModelRetirement.find(baseURL: preset?.baseURL ?? "", model: "kimi-k2.6")?.replacement, preset?.model)
    // 预设本身不能是停用型号。
    for preset in presets {
      XCTAssertNil(ModelRetirement.find(baseURL: preset.baseURL, model: preset.model), preset.name)
    }
  }

  @MainActor
  func testReplacingModelInvalidatesVisualVerificationOnly() throws {
    let suite = "retired-model-tests"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let preferences = AppPreferences(defaults: defaults)
    preferences.summaryProvider = .openAICompatible
    preferences.summaryBaseURL = "https://api.moonshot.cn/v1"
    preferences.summaryModel = "kimi-k2.6"
    preferences.visualSummaryEnabled = true
    preferences.markVisualSummaryVerified()
    XCTAssertTrue(preferences.visualSummaryIsVerified)

    preferences.summaryModel = "kimi-k3.1-pro"
    XCTAssertFalse(preferences.visualSummaryIsVerified)
    XCTAssertTrue(preferences.visualSummaryEnabled)
    XCTAssertEqual(preferences.summaryBaseURL, "https://api.moonshot.cn/v1")
    XCTAssertEqual(preferences.summaryProvider, .openAICompatible)
  }

  // MARK: - /models

  func testModelsEndpointNormalization() {
    XCTAssertEqual(
      ModelCatalogService.modelsEndpoint(baseURL: "https://api.deepseek.com/v1/")?.absoluteString,
      "https://api.deepseek.com/v1/models"
    )
    XCTAssertEqual(
      ModelCatalogService.modelsEndpoint(baseURL: "https://gw.example.com/v1/chat/completions")?.absoluteString,
      "https://gw.example.com/v1/models"
    )
    XCTAssertEqual(
      ModelCatalogService.modelsEndpoint(baseURL: "https://gw.example.com/v1/models")?.absoluteString,
      "https://gw.example.com/v1/models"
    )
    XCTAssertNil(ModelCatalogService.modelsEndpoint(baseURL: "not a url"))
    XCTAssertNil(ModelCatalogService.modelsEndpoint(baseURL: "ftp://example.com/v1"))
  }

  func testParseOpenAIStyleModelList() throws {
    let json = #"{"object":"list","data":[{"id":"gpt-5-mini"},{"id":"deepseek-chat"},{"id":"gpt-5-mini"},{"id":"  "}]}"#
    XCTAssertEqual(try ModelCatalogService.parseModelList(Data(json.utf8)), ["deepseek-chat", "gpt-5-mini"])
  }

  func testParseAlternateShapes() throws {
    let models = #"{"models":[{"name":"models/gemini-3.6-flash"},{"name":"models/gemini-3.6-pro"}]}"#
    XCTAssertEqual(
      try ModelCatalogService.parseModelList(Data(models.utf8)),
      ["gemini-3.6-flash", "gemini-3.6-pro"]
    )
    let array = #"["qwen-plus", {"id": "qwen-max"}, 42]"#
    XCTAssertEqual(try ModelCatalogService.parseModelList(Data(array.utf8)), ["qwen-max", "qwen-plus"])
  }

  func testParseRejectsUnexpectedPayload() {
    XCTAssertThrowsError(try ModelCatalogService.parseModelList(Data("<html>".utf8)))
    XCTAssertThrowsError(try ModelCatalogService.parseModelList(Data(#"{"error":"nope"}"#.utf8)))
    XCTAssertEqual(try ModelCatalogService.parseModelList(Data(#"{"data":[]}"#.utf8)), [])
  }
}
