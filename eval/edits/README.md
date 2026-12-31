# 改纪要评测

「改一下」按一句话修改纪要：没点名的条目有没有被动，要求做到了没有。

```bash
export MF_EVAL_LLM_BASE_URL=https://…/v1 MF_EVAL_LLM_API_KEY=… MF_EVAL_LLM_MODEL=…
npm run eval:edits
npm run eval:edits -- --edits bl-owner,sw-number    # 只跑几条
```

| 指标 | 目标 | 含义 |
|---|---|---|
| 没点名的条目一字不动 | 100% | 文字、标题、负责人、期限都没变；多加了条目另外计数，也算没达到 |
| 要求做到了 | ≥ 90% | 该有的内容有了，该删的删了，字数和条数对得上 |

没达到时退出码为 1。计分只看会随「接受 N 处」进纪要的改动，带「未核对」的不算做到。

`cases.json` 有 2 场会、20 条要求：改负责人和期限、压缩、合并、删除、按序号点名、从发言或画面里补数字、
用户口头给的新内容、锁定的条目，以及两条原文里没有依据、应当拒绝的要求。
`touch` 是允许改动的条目编号，`add` 是允许新增的部分，其余写法与纪要评测的标准答案相同（见 `eval/summary/README.md`）。
转写取自 `eval/summary/long.json` 和 `eval/screens/cases.json`。
改了用例后跑 `npx vitest run tests/screens-eval.test.ts`，不需要模型。
