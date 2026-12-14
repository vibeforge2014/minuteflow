import UIKit
import XCTest

final class MeetingAssistantUITests: XCTestCase {
  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  /// 会议卡片是一个按钮，读屏标签以标题开头。
  private func card(_ title: String, in app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
  }

  func testMeetingCardOpensMeetingSpace() {
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    XCTAssertTrue(app.buttons["record-orb"].waitForExistence(timeout: 5))
    let meeting = card("产品团队周会", in: app)
    XCTAssertTrue(meeting.waitForExistence(timeout: 5))
    meeting.tap()

    // 会议空间：标题可编辑，纪要 / 转写 / 问答三个镜头，右下角录音球继续录音。
    let title = app.textFields["meeting-title-field"]
    XCTAssertTrue(title.waitForExistence(timeout: 5))
    XCTAssertEqual(title.value as? String, "产品团队周会")
    XCTAssertTrue(app.buttons["lens-summary"].exists)
    XCTAssertTrue(app.buttons["lens-transcript"].exists)
    XCTAssertTrue(app.buttons["lens-chat"].exists)
    XCTAssertTrue(app.buttons["record-orb"].exists)

    app.buttons["lens-transcript"].tap()
    // 转写段可就地编辑：文字可能在静态文本的 label 里，也可能在输入框的 value 里。
    let line = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "开始今天的周会", "开始今天的周会"))
      .firstMatch
    XCTAssertTrue(line.waitForExistence(timeout: 5))
  }

  func testLibraryToolbarReachesActionsAndSettings() {
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    // 没有标签栏：行动项与设置都在会议库右上角。
    XCTAssertTrue(app.buttons["all-actions-button"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.tabBars.firstMatch.exists)
    app.buttons["all-actions-button"].tap()
    XCTAssertTrue(app.navigationBars["行动项"].waitForExistence(timeout: 3))
    app.navigationBars.buttons.firstMatch.tap()

    XCTAssertTrue(app.buttons["settings-button"].waitForExistence(timeout: 3))
    app.buttons["settings-button"].tap()
    XCTAssertTrue(app.navigationBars["设置"].waitForExistence(timeout: 3))
  }

  func testRecordingStageCollapsesIntoPillAndFinishes() throws {
    guard UIDevice.current.userInterfaceIdiom == .phone else {
      throw XCTSkip("录音舞台的胶囊交互在 iPhone 上验证")
    }
    let app = XCUIApplication()
    // 模拟麦克风：模拟器 / CI 没有可用的音频输入。
    app.launchArguments = ["UI_TESTING", "UI_TESTING_SIMULATED_MIC"]
    app.launch()

    XCTAssertTrue(app.buttons["record-orb"].waitForExistence(timeout: 5))
    app.buttons["record-orb"].tap()

    // 录音球长成舞台：完成键出现，实时转写逐句出现。
    let stop = app.buttons["stop-recording-button"]
    XCTAssertTrue(stop.waitForExistence(timeout: 5))
    let lyric = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "上线")).firstMatch
    XCTAssertTrue(lyric.waitForExistence(timeout: 8))

    // 收起成顶部胶囊，下面是这场会议的会议空间。
    app.buttons["collapse-stage"].tap()
    let pill = app.buttons["live-pill"]
    XCTAssertTrue(pill.waitForExistence(timeout: 3))
    XCTAssertTrue(app.textFields["meeting-title-field"].waitForExistence(timeout: 3))
    XCTAssertFalse(stop.isHittable)

    // 轻点胶囊回到舞台，点「完成」结束录音。
    pill.tap()
    XCTAssertTrue(stop.waitForExistence(timeout: 3))
    let hittable = NSPredicate(format: "isHittable == true")
    expectation(for: hittable, evaluatedWith: stop)
    waitForExpectations(timeout: 3)
    stop.tap()

    XCTAssertTrue(app.staticTexts["录音已结束，内容已保存。"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["live-pill"].exists)
    XCTAssertTrue(app.textFields["meeting-title-field"].exists)
  }

  func testFirstLaunchGuidesTranscriptionAndSummaryConfiguration() {
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING", "UI_TESTING_ONBOARDING"]
    app.launch()

    XCTAssertTrue(app.buttons["onboarding-start"].waitForExistence(timeout: 5))
    app.buttons["onboarding-start"].tap()

    let skipPermission = app.buttons["稍后允许，继续配置"]
    XCTAssertTrue(skipPermission.waitForExistence(timeout: 5))
    skipPermission.tap()

    XCTAssertTrue(app.segmentedControls["onboarding-transcription-provider"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["onboarding-transcription-next"].exists)
    app.buttons["onboarding-transcription-next"].tap()

    // AI 总结只提供在线服务（不再有本机/在线切换）；未填写服务地址与模型时「完成」不可用，
    // 此时用「稍后配置」离开引导。
    let finish = app.buttons["onboarding-summary-finish"]
    XCTAssertTrue(finish.waitForExistence(timeout: 5))
    if finish.isEnabled {
      finish.tap()
    } else {
      XCTAssertTrue(app.buttons["onboarding-skip"].exists)
      app.buttons["onboarding-skip"].tap()
    }

    if UIDevice.current.userInterfaceIdiom == .pad {
      XCTAssertTrue(app.textFields["meeting-title-field"].waitForExistence(timeout: 5))
    } else {
      XCTAssertTrue(app.navigationBars["MinuteFlow"].waitForExistence(timeout: 5))
    }
  }

  func testCompletedMeetingShowsVisualSummaryFromMinutesEntry() {
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    let meeting = card("项目复盘：移动端体验优化", in: app)
    XCTAssertTrue(meeting.waitForExistence(timeout: 5))
    meeting.tap()

    // 会后整理的会议默认落在「纪要」镜头。
    XCTAssertEqual(app.textFields["meeting-title-field"].value as? String, "项目复盘：移动端体验优化")
    XCTAssertTrue(app.staticTexts["关键结论"].waitForExistence(timeout: 5))

    // 视觉纪要入口卡：点开全屏海报，再关闭回到纪要文档。
    let visualEntry = app.buttons["show-visual-summary-button"]
    XCTAssertTrue(visualEntry.waitForExistence(timeout: 5))
    visualEntry.tap()
    XCTAssertTrue(app.staticTexts["移动端体验优化复盘"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["会议定调"].waitForExistence(timeout: 5))
    app.buttons["完成"].tap()

    XCTAssertTrue(app.staticTexts["关键结论"].waitForExistence(timeout: 5))
  }

  func testChatLensShowsAssistantOrSetupGuidance() throws {
    guard UIDevice.current.userInterfaceIdiom == .phone else {
      throw XCTSkip("iPad 宽屏的问答在检查器里")
    }
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    let meeting = card("产品团队周会", in: app)
    XCTAssertTrue(meeting.waitForExistence(timeout: 5))
    meeting.tap()
    XCTAssertTrue(app.buttons["lens-chat"].waitForExistence(timeout: 5))
    app.buttons["lens-chat"].tap()
    // 演示环境未配置在线模型时显示设置引导。
    XCTAssertTrue(
      app.staticTexts["AI 问答"].waitForExistence(timeout: 5)
        || app.buttons["去设置"].waitForExistence(timeout: 2)
    )
  }

  func testTabletWorkspaceShowsDocumentAndTranscriptTogether() throws {
    guard UIDevice.current.userInterfaceIdiom == .pad else {
      throw XCTSkip("仅在 iPad 模拟器验证多栏工作区")
    }

    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    // iPad：会议流 + 会议空间分栏，默认选中最近一场会议。
    XCTAssertTrue(app.textFields["meeting-title-field"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["record-orb"].firstMatch.exists)
  }
}
