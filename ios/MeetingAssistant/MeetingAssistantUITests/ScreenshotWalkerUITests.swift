import UIKit
import XCTest

/// 截图漫步：仅当 SCREENSHOT_WALK=1（iPhone）或 ipad 时执行（`npm`/shell 端到端对比用），
/// 正常测试运行不会触发。逐屏导航并把 PNG 写到宿主 SHOT_DIR（默认 /tmp/shots）。
final class ScreenshotWalkerUITests: XCTestCase {
  private var outDir: String {
    ProcessInfo.processInfo.environment["SHOT_DIR"] ?? "/tmp/shots"
  }

  private func snap(_ app: XCUIApplication, _ name: String) {
    // 等待界面稳定后再截图（系统转场动画）。
    Thread.sleep(forTimeInterval: 1.2)
    let shot = XCUIScreen.main.screenshot()
    try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
    try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(outDir)/\(name).png"))
  }

  func testWalkScreens() throws {
    guard ProcessInfo.processInfo.environment["SCREENSHOT_WALK"] == "1" else {
      throw XCTSkip("仅截图漫步模式运行")
    }
    continueAfterFailure = true
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    // 1. 会议流（声纹卡片 + 底部录音球）
    XCTAssertTrue(app.buttons["record-orb"].waitForExistence(timeout: 8))
    snap(app, "ios-library")

    // 2. 会议空间：纪要 → 转写 → 问答三个镜头
    let live = card("产品团队周会", in: app)
    if live.waitForExistence(timeout: 5) { live.tap() }
    snap(app, "ios-minutes")
    for (lens, name) in [("lens-transcript", "ios-transcript"), ("lens-chat", "ios-chat")] {
      let button = app.buttons[lens].firstMatch
      if button.waitForExistence(timeout: 3) {
        button.tap()
        snap(app, name)
      }
    }

    // 3. 回会议流 → 打开已完成会议（项目复盘）与视觉纪要
    app.navigationBars.buttons.firstMatch.tap()
    Thread.sleep(forTimeInterval: 0.8)
    let done = card("项目复盘：移动端体验优化", in: app)
    if done.waitForExistence(timeout: 5) { done.tap() }
    snap(app, "ios-minutes-completed")
    let visual = app.buttons["show-visual-summary-button"].firstMatch
    if visual.waitForExistence(timeout: 3) {
      visual.tap()
      snap(app, "ios-visual")
      app.buttons["完成"].firstMatch.tap()
      Thread.sleep(forTimeInterval: 0.8)
    }

    // 4. 行动项总览（会议流右上角入口）
    app.navigationBars.buttons.firstMatch.tap()
    Thread.sleep(forTimeInterval: 0.8)
    let allActions = app.buttons["all-actions-button"].firstMatch
    if allActions.waitForExistence(timeout: 3) {
      allActions.tap()
      snap(app, "ios-actions")
      app.navigationBars.buttons.firstMatch.tap()
      Thread.sleep(forTimeInterval: 0.6)
    }

    // 5. 设置 + AI 总结 + 语音转录子页
    let settings = app.buttons["settings-button"].firstMatch
    if settings.waitForExistence(timeout: 3) {
      settings.tap()
      Thread.sleep(forTimeInterval: 0.8)
      snap(app, "ios-settings")
      for (label, name) in [("AI 总结", "ios-settings-summary"), ("转录设置", "ios-settings-transcription")] {
        let link = app.staticTexts[label].firstMatch
        if link.waitForExistence(timeout: 3) {
          link.tap()
          snap(app, name)
          app.navigationBars.buttons.firstMatch.tap()
          Thread.sleep(forTimeInterval: 0.6)
        }
      }
    }

    // 6. 录音舞台与顶部胶囊（模拟麦克风，独立启动）
    let recording = XCUIApplication()
    recording.launchArguments = ["UI_TESTING", "UI_TESTING_SIMULATED_MIC"]
    recording.launch()
    if recording.buttons["record-orb"].waitForExistence(timeout: 8) {
      recording.buttons["record-orb"].tap()
      Thread.sleep(forTimeInterval: 4)
      snap(recording, "ios-recording-stage")
      let collapse = recording.buttons["collapse-stage"].firstMatch
      if collapse.waitForExistence(timeout: 3) {
        collapse.tap()
        snap(recording, "ios-recording-pill")
      }
    }

    // 9. 首次引导（独立启动；段选择会写入 UserDefaults，进入前先归位、
    //    结束后恢复，保证 walker 重复运行是幂等的）
    let onboard = XCUIApplication()
    onboard.launchArguments = ["UI_TESTING", "UI_TESTING_ONBOARDING"]
    onboard.launch()
    if onboard.buttons["onboarding-start"].waitForExistence(timeout: 8) {
      snap(onboard, "ios-onboarding1")
      onboard.buttons["onboarding-start"].tap()
      let skip = onboard.buttons["稍后允许，继续配置"]
      if skip.waitForExistence(timeout: 5) {
        skip.tap()
        // 语音转录页（第 3 步）：归位 Apple Speech，保证「继续」可用并截默认态。
        let apple = onboard.buttons["Apple Speech"].firstMatch
        if apple.waitForExistence(timeout: 3) { apple.tap() }
        snap(onboard, "ios-onboarding2")
      }
      let next = onboard.buttons["onboarding-transcription-next"]
      if next.waitForExistence(timeout: 5) {
        next.tap()
        // AI 总结页（第 4 步）：先归位本机基础截默认态，再截在线分支。
        let local = onboard.buttons["本地基础纪要"].firstMatch
        if local.waitForExistence(timeout: 3) { local.tap() }
        snap(onboard, "ios-onboarding3")
        let online = onboard.buttons["OpenAI 兼容接口"].firstMatch
        if online.waitForExistence(timeout: 3) {
          online.tap()
          snap(onboard, "ios-onboarding4-online")
          // 打开预设菜单并选择 DeepSeek，验证一键预填官方端点与推荐模型。
          let presetMenu = onboard.buttons["model-preset-menu"].firstMatch
          if presetMenu.waitForExistence(timeout: 3) {
            presetMenu.tap()
            Thread.sleep(forTimeInterval: 1.2)
            let deepseek = onboard.buttons["DeepSeek"].firstMatch
            if deepseek.waitForExistence(timeout: 3) {
              deepseek.tap()
              snap(onboard, "ios-onboarding4-online-preset")
            }
          }
          onboard.buttons["返回"].firstMatch.tap()
          // 语音转录页（第 3 步）：远程 Whisper 分支展示转写厂商预设。
          let remote = onboard.buttons["远程 Whisper"].firstMatch
          if remote.waitForExistence(timeout: 3) {
            remote.tap()
            snap(onboard, "ios-onboarding2-remote")
            // 恢复默认段，避免选中态残留影响下次运行。
            onboard.buttons["Apple Speech"].firstMatch.tap()
          }
        }
      }
    }
  }

  /// 会议卡片是一个按钮，读屏标签以标题开头。
  private func card(_ title: String, in app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
  }

  /// iPad 分栏工作区：横屏展示会议流 + 纪要/转写并排 + 问答检查器。
  /// 与 iPhone 流程分开，避免窄屏断言误伤。
  func testWalkScreensIPad() throws {
    guard ProcessInfo.processInfo.environment["SCREENSHOT_WALK"] == "ipad" else {
      throw XCTSkip("仅 iPad 截图漫步模式运行")
    }
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .landscapeLeft
    let app = XCUIApplication()
    app.launchArguments = ["UI_TESTING"]
    app.launch()

    let live = card("产品团队周会", in: app)
    XCTAssertTrue(live.waitForExistence(timeout: 10))
    snap(app, "ios-library")

    // 宽屏：纪要与转写并排；问答从工具栏打开检查器。
    live.tap()
    snap(app, "ios-minutes")
    let chat = app.buttons["chat-button"].firstMatch
    if chat.waitForExistence(timeout: 3) {
      chat.tap()
      snap(app, "ios-chat")
      chat.tap()
    }

    let done = card("项目复盘：移动端体验优化", in: app)
    if done.waitForExistence(timeout: 5) { done.tap() }
    snap(app, "ios-minutes-completed")

    let visual = app.buttons["show-visual-summary-button"].firstMatch
    if visual.waitForExistence(timeout: 5) {
      visual.tap()
      snap(app, "ios-visual")
      let close = app.buttons["完成"].firstMatch
      if close.waitForExistence(timeout: 3) { close.tap() }
    }
  }
}
