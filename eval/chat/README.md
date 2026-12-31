# 问答评测

用应用自己的问答请求跑一组带标准答案的提问，判断提示词、选段、工具和模型的改动让回答变好还是变坏。

```bash
export MF_EVAL_LLM_BASE_URL=https://…/v1 MF_EVAL_LLM_API_KEY=… MF_EVAL_LLM_MODEL=…
npm run eval:chat                                # 单场 + 跨会议
npm run eval:chat -- --set single                # 只跑单场问答
npm run eval:chat -- --set library               # 只跑跨会议问答
npm run eval:chat -- --set single --context-tokens 8000   # 装不下整场时，选段还答不答得对
npm run eval:chat -- --save-baseline eval/chat/baseline.json
npm run eval:chat -- --baseline eval/chat/baseline.json   # 变差时退出码为 1
```

原生 Claude / Gemini 接口另设 `MF_EVAL_LLM_TRANSPORT`（取值与应用里的模型档案相同）。

| 指标 | 含义 |
|---|---|
| 答案正确 | 回答里出现了标准答案的关键词；没提到的事则要明说没有提到 |
| 引用到对的会议 | 跨会议问答：引用里包含答案所在的那一场 |
| 引用到对的段落 | 至少一处引用落在支持答案的那几句上 |
| 误报「没有提到」 | 会上说过，回答却说没有 |
| 不存在的编号 | 回答里写了没有发给模型的编号 |

答案和引用分开计分：答对了但出处不对，和出处对了但答错，要改的地方不一样。

**single**：`single.json`，转写取自 `eval/summary/long.json` 的三场会，另有一场由三场首尾相接而成。
提问分四类：`early` 答案在开头，`changed` 中途改过口，`detail` 普通细节，`absent` 会上从没提到。不附纪要，只考转写。

**library**：`library.json`，同一主题 5 场会加另一主题 1 场，都是虚构内容。预算改过两次，方案改过一次，
早先会议的纪要不会自动更新，要靠后面的会议判断现状。

标准答案的写法与纪要评测相同（见 `eval/summary/README.md`）。改了用例后跑 `npx vitest run tests/chat-eval.test.ts`，
它会核对证据句与答案是否对得上，以及小窗口选段和本机检索有没有把证据句送到模型面前。这部分不需要模型。
