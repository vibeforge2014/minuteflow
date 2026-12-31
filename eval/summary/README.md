# 纪要评测

用应用自己的纪要流水线跑一组带标准答案的会议，判断提示词、分章阈值、模型的改动让纪要变好还是变坏。

```bash
export MF_EVAL_LLM_BASE_URL=https://…/v1 MF_EVAL_LLM_API_KEY=… MF_EVAL_LLM_MODEL=…
npm run eval:summary                                        # 8 场冒烟会议，standard 档
npm run eval:summary -- --set long                          # 3 场会改口、会更正的几十句会议
npm run eval:summary -- --set series                        # 上次遗留：3 组连续会议
npm run eval:summary -- --quality high                      # 加事实核验
npm run eval:summary -- --save-baseline eval/summary/baseline.json
npm run eval:summary -- --baseline eval/summary/baseline.json   # 变差时退出码为 1
npm run eval:summary -- --set private --context-tokens 8000 # 强制分章，与整篇一次生成对比
```

| 指标 | 含义 |
|---|---|
| 决定召回 | 会上拍板的事写进了纪要（决定、行动项或后续安排） |
| 误记为决定 | 只是建议或设想，却出现在「决定」里 |
| 行动项召回 / 负责人正确 / 期限正确 | 原文没说期限时，应填「待确认」 |
| 编造的负责人 | 行动项的负责人在原文里没出现过 |
| 数字召回 | 金额、比例、日期出现在纪要里 |
| 过时信息残留 | 撤回的任务、当场答复的问题、更正前的数字、听错的人名还留在纪要里 |
| 证据覆盖 | 决定和行动项带有能跳回原文的证据段落 |

**smoke**：转写取自 `eval/asr/smoke/cases.json`，标准答案在 `gold.json`。会议都很短，只能看决定/建议区分和数字保真，
测不出长会议的分章效果。

**long**：`long.json`，3 场各近 50 句的虚构会议，专门放了改口、撤回、更正数字、当场答复和听错的人名。
会议仍远小于模型窗口，测的是能否写出最终版本，不测分章。

**series**：`series.json`，3 组连续会议。给出上一场留下的事项和这一场的转写，逐条判断「已完成 / 仍在进行 / 这次没提到」。
里面放了容易误报的说法：做完一半、「月底前肯定能出来」、做完的是另一件相似的事。误报「已完成」的目标是 0，出现一条退出码就是 1。
这一项只跑「上次遗留」的请求，不生成纪要，也不参与基线对比。

**private**：真实会议，不入库。`eval/summary/private/<id>/case.json`：

```json
{
  "title": "项目周会",
  "lines": [["张伟", "……"], ["李娜", "……"]],
  "gold": {
    "decisions": [{ "all": [["小红书"], ["50万"]] }],
    "notDecisions": [{ "all": [["自建"]] }],
    "actionItems": [{ "all": [["ROI"]], "owners": ["李娜"], "due": ["下周五"] }],
    "numbers": [["320万"], ["45%"]]
  }
}
```

每一项是一组必须同时出现的关键词，内层数组是等价写法；中文数字与阿拉伯数字视为相同。

每一项可以再加 `none`，列出「出现了就不算」的说法，例如用它区分「采用分库分表」和「不做分库分表」。
过时信息用 `notActions`、`resolvedQuestions`（写法同上）、`staleNumbers`（写法同 `numbers`）和 `names`（`{ "wrong": "周民", "right": "周敏" }`）标注。
