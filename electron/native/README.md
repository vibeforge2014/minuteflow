# 原生绑定

`darwin-arm64/onnxruntime_binding.node` 来自 npm 包 `onnxruntime-node@1.27.0`（MIT，Microsoft）的
`bin/napi-v6/darwin/arm64/`，用来跑 Nemotron 3 说话人模型（`electron/services/nemotron-runtime.mjs`）。

它只是一层接口，推理库共用 `sherpa-onnx-darwin-arm64` 自带的 `libonnxruntime.1.27.0.dylib`，因此改过一处引用路径并重新做了本地签名：

```bash
install_name_tool -change @rpath/libonnxruntime.1.dylib \
  @loader_path/../../../node_modules/sherpa-onnx-darwin-arm64/libonnxruntime.1.27.0.dylib onnxruntime_binding.node
codesign -f -s - onnxruntime_binding.node
```

升级 sherpa-onnx 时先看它带的 onnxruntime 版本：版本变了，就要换成同一版本的绑定并重做上面两步，
否则模型载入失败，应用会退回原来的分法（`tests/nemotron-runtime.test.ts` 会报错）。
