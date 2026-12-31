# 转写准确度评测

用应用自己的导入转写流水线（静音吸附切块、重叠去重、音频增强、热词提示）跑一组带参考稿的音频，
给出可对比的数字，判断每一项改动到底让识别变好还是变坏。

## 快速开始

```bash
npm run eval:asr:smoke                                   # 生成合成冒烟集音频（macOS 系统语音）
npm run eval:asr:model -- paraformer-zh-2023-09-14-int8  # 下载评测用模型（与应用内同一份，sha256 校验）
npm run eval:asr:model -- ggml-large-v3-turbo-q5_0       # 会后精修用的 Whisper turbo（574 MB）
npm run eval:asr -- --engine whisper=eval/asr/.cache/models/whisper/ggml-large-v3-turbo-q5_0.bin
npm run eval:asr -- --engine paraformer                  # 跑评测
```

常用参数：

- `--engine`：可重复。`paraformer`、`sense-voice`（可加 `=<模型目录>`）、`whisper=<ggml 模型文件>`、`remote`（读 `MF_EVAL_STT_BASE_URL` / `MF_EVAL_STT_API_KEY` / `MF_EVAL_STT_MODEL`）。
- `--stages base,enhanced,full,corrected`：逐层打开音频增强、术语表、AI 校对。术语表对所有引擎生效：Whisper 系把最靠前的几个术语写进提示词，所有引擎在结果出口做热词归位（AI 校对读 `MF_EVAL_LLM_BASE_URL` / `MF_EVAL_LLM_API_KEY` / `MF_EVAL_LLM_MODEL`）。
- `--stages enhanced,screens`：画面专名评测，默认不跑。`screens` 在 `enhanced` 上加会上画面里的专名（`eval/screens/pages.json`，每场一页，由本机认字得到），只在结果出口归位，不进提示词。2026-12-23 在 smoke 上：Whisper turbo 混合错误率 11.9% → 11.4%、专名 F1 62% → 67%，Paraformer 21.0% → 20.9%、50% → 51%，删除错误都不变；followup 上两个引擎各降约 0.2 个百分点。
- `--variants clean,noisy,quiet,phone,real`、`--cases weekly,budget`、`--set smoke|private|all`：缩小范围。
- `--set followup`：词汇记忆评测。每个主题有第二场会议（`cases.json` 的 `followups`，同一批术语、不同的话）；先用同一个引擎转写第一场，模拟用户把认错的术语逐处改对（走应用里同一套学习规则，`scripts/asr-eval/simulate-corrections.mjs`），再比较第二场的三档：`plain` 术语表是空的，`learned` 只有学到的词，`full` 手填了完整术语表。输出里会列出每个主题学到了哪些词。
- `npm run eval:preview -- --variant clean|noisy|quiet|phone`：模拟边说边出字，给出等待时间、出来后又变的字和处理器开销，只需要 Paraformer 模型。
- `--save-baseline eval/asr/baseline.json` 保存基线；`--baseline eval/asr/baseline.json --fail-on-regression 0.5` 与基线对比，混合错误率上升超过 0.5 个百分点时退出码为 1。

## 指标

| 指标 | 含义 |
|---|---|
| 混合错误率 | 中文按字、英文按词、数字整体计，(替换 + 删除 + 插入) / 参考单元数，越低越好 |
| 专名 F1 | 用例术语（人名、产品名、缩写）在识别结果里认对的比例 |
| 数字召回 | 金额、比例、日期等数值是否保真 |
| 实时率 | 处理耗时 / 音频时长 |

比较前统一简繁、全半角、大小写和标点，中文数字转阿拉伯数字（「百分之三十」=「30%」），写法差异不算错。
报告末尾列出最常见的误听片段和漏认术语，可直接作为热词别名和校对规则的来源。

## 评测集

**smoke**：`smoke/cases.json` 中 8 场虚构会议，用系统中文语音朗读，派生 4 种声学条件：
`clean` 原声、`noisy` 10 dB 粉红噪声、`quiet` 约 -38 dBFS 低音量、`phone` 电话带宽。
合成语音比真人清晰，绝对数值偏乐观，适合看相对变化和回归。

**private**：真实会议，不入库。每场一个目录：

```
eval/asr/private/<id>/
  audio.wav        任意格式，评测时转 16 kHz 单声道
  reference.txt    逐字核对过的参考稿（不需要说话人和时间戳）
  case.json        {"title": "项目周会", "terms": ["张伟", "WebRTC"], "language": "zh"}
```

参考稿必须逐字核对，没核对过的 AI 转写不能当参考稿。
