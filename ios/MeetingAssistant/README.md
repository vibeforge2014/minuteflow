# MinuteFlow iOS

SwiftUI 编写的 iPhone 与 iPad 通用版本，目标系统为 iOS/iPadOS 18 及以上。

## 主要能力

- SwiftData 本地会议库：会议主题书架（颜色、改名、拖入归类、删除不丢会议）、
  按收藏/今天/本周/更早分组，跨标题/纪要/笔记/转录的多词搜索与命中片段高亮
- 新建会议模板（团队周会、项目复盘、用户访谈、一对一沟通），可直接「创建并开始录音」
- 录音舞台：轻点录音球，球体原地展开成全屏舞台（实时声纹、逐句浮现的转写、标记、
  暂停与完成）；下拉收成顶部胶囊继续录音，轻点或上拉胶囊回到舞台。
  支持继续录音续接原音频、静音麦克风提醒与 Apple Speech 实时转录
- 会议流：每张卡片带由转写密度生成的「声纹」，一眼看出会议的发言节奏；
  卡片以缩放转场展开成会议空间
- 会议空间：可拖动的声纹时间轴（拖到哪播到哪），纪要 / 转写 / 问答三个镜头左右滑动切换
- 转录：搜索与替换、单段编辑/拆分/合并、低置信度标记、说话人管理、
  AI 校对转写（可撤销，带安全阈值）
- 专业术语表与行业热词库（与桌面端同源 `shared/hotword-domains.mjs`），
  录音、导入与远程 Whisper 都会带上热词
- 纪要：四种纪要模板、快速/标准/高质量三档处理；长会议分章节并行提炼再汇总，
  高质量档追加事实核验；自动识别会议类型；转写或标题改动后提示纪要已过期；
  「AI 深度提炼关键结论」
- 会议回放（±15 秒、0.75–3× 倍速、片段跟随高亮）与带出处引用的 AI 问答
- 导入：选择文件后确认标题、语言、主题、本次术语与是否自动生成纪要，后台转录不阻塞
- 导出：Markdown、TXT、SRT、VTT、Word、PDF、JSON、原始音频与完整备份包（ZIP）
- 设置：外观、按服务商分组的模型预设与 `/models` 拉取、术语表、录音保留期限、
  更新日志；启动时自动恢复异常中断的录音并按保留期限清理旧录音
- 底部 Toast：可下滑甩走、可撤销删除
- iPad 分栏：宽屏时纪要与转写并排，问答在检查器中打开；窄栏自动退回镜头翻页

## 与桌面端的功能对齐

iOS 1.1 已对齐桌面端的会议库、主题、模板、热词、纪要流水线、转录编辑、导出与设置。
以下能力仍属桌面端独有：

- 本地 Whisper / FunASR 引擎与模型下载——iOS 为 Apple Speech + 远程 Whisper
- 本地声纹说话人识别——iOS 只做手动改名与重新分配
- 系统音频双轨录音——平台限制，iOS 仅录制麦克风
- 按片段用 ffmpeg 重新转录、迷你窗口、原生菜单与快捷键、打开所在文件夹
- 付费授权与自动更新——iOS 版当前免费，由 App Store 负责更新

热词库与更新日志由脚本从桌面端共享源生成，`npm test` 会检查是否同步：

```bash
node scripts/design/generate-ios-resources.mjs          # 修改热词库或 CHANGELOG.md 后重新生成
node scripts/design/generate-ios-resources.mjs --check
```

## 工程

工程由 XcodeGen 生成，已提交可直接打开的 `MeetingAssistant.xcodeproj`。

```bash
xcodegen generate
xcodebuild test \
  -project MeetingAssistant.xcodeproj \
  -scheme MeetingAssistant \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

## 设计令牌与动效

颜色与弹簧参数不在 Swift 里手写：`Views/DesignSystem/DesignTokens.generated.swift` 与
`AccentColor` / `LaunchBackground` 资产颜色由桌面端 `src/styles/tokens.css` 生成，
桌面、官网与 iOS 共用同一套暖色色板（含深色模式）和弹簧（response / dampingFraction）。

```bash
node scripts/design/generate-ios-tokens.mjs          # 修改 tokens.css 后重新生成
node scripts/design/generate-ios-tokens.mjs --check  # 检查两端是否一致（npm test 也会检查）
```

视图按功能分目录：`DesignSystem`、`Settings`、`Sheets`、`Onboarding`、`Transcript`、`Summary`。
新增文件后运行 `xcodegen generate` 更新工程。

## 平台限制

- iOS 版本录制麦克风输入，不捕获其他 App 的受保护系统音频。
- Apple Speech 是否完全在设备端运行取决于语言、设备和系统资源。
- 当前说话人标签支持手动改名与重新分配，不建立跨会议声纹或推断真实身份。
- 提交 App Store 前仍需发布方配置开发团队、真机权限测试和 TestFlight 验证。

## 验证截图

| iPhone | iPad |
| --- | --- |
| ![iPhone 会议库](Documentation/iphone.png) | ![iPad 会议工作区](Documentation/ipad.png) |
