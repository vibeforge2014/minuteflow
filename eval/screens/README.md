# 画面评测

会上展示的画面要不要进纪要和问答，发文字够不够，值不值得让模型看图：用同一个模型比三种做法。

```bash
npm run eval:screens:make        # 生成合成画面并用本机认字读一遍（仅 macOS，首次运行或改了画面后）
export MF_EVAL_LLM_BASE_URL=https://…/v1 MF_EVAL_LLM_API_KEY=… MF_EVAL_LLM_MODEL=…
npm run eval:screens                              # 只有转写 / 加画面文字 / 再加读图
npm run eval:screens -- --modes speech,text       # 模型不能看图时
npm run eval:screens -- --suggested-only          # 只读应用默认勾选的页
npm run eval:screens -- --save-baseline eval/screens/baseline.json
```

原生 Claude / Gemini 接口另设 `MF_EVAL_LLM_TRANSPORT`。只有合成画面和虚构会议会发给模型。

`cases.json` 有 3 场虚构会议，每场 3 页画面、11 个问题，一半的事实只有画面上有：

| 类型 | 答案在哪里 |
|---|---|
| speech 说过的 | 发言里，用来确认加了画面没有拖累原来答得对的题 |
| text 画面文字 | 画面上写着，本机认字能认出来 |
| visual 只能看图 | 靠颜色、箭头、柱子归属、时间条的位置、划线或圈注，认出来的字里没有 |
| absent 没提到 | 发言和画面都没有，要明说没有 |

可以发布的条件（运行结束时逐条给出结论）：

- 编造的数字为 0：回答和纪要里的数字，要么有人说过，要么写在画面上。自己算出来的差值也会列出，逐条看一眼再下结论。
- 答对的画面题里，页面引用正确不低于 95%。
- 读图要让「只能看图」的题多答对至少 20 个百分点，其他题不变差；**做不到就只发文字**，把「让模型看图」的入口去掉。

前两条没达到时退出码为 1。

`pages.json` 是本机认字的结果，保留了真实的误差（P0 认成 PO，划掉的「苹果」认成「革果」），改画面后随图片重新生成。
`cases.json` 里的 `asr` 是转写评测 `screens` 档用的画面，见 `eval/asr/README.md`。
改了用例后跑 `npx vitest run tests/screens-eval.test.ts`，它会核对标准答案和证据，不需要模型。

合成画面比真实投屏干净：没有压缩模糊、滚动和遮挡。这里只看三种做法的相对差别，收录本身要用真实投屏另外试。
