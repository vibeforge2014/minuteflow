# Third-Party Notices

会议助手使用的开源依赖及其许可证以安装时生成的 `package-lock.json` 和各包内许可证文件为准。

桌面包包含音频处理、Silero 人声检测和 Whisper 运行时。转写模型由用户选择或下载。用或分发下列组件时，应同时查看对应许可证：

- Electron — MIT
- React — MIT
- TipTap — MIT
- Phosphor Icons — MIT
- OpenCC-JS — MIT AND Apache-2.0
- whisper.cpp / @fugood/whisper.node — MIT
- FFmpeg / @ffmpeg-installer — 许可条款取决于各平台二进制的实际构建选项；发布前必须审核构建配置并随包提供匹配的许可证、声明与源码获取方式
- [Silero VAD v5.1.2](https://github.com/snakers4/silero-vad/tree/v5.1.2) — MIT，见 Silero-VAD.txt。随包分发的 src/silero_vad/data/silero_vad.onnx SHA-256 为 2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f
- sherpa-onnx — Apache-2.0；模型许可证可能不同
- ONNX Runtime（随 sherpa-onnx 与 `electron/native/` 分发）— MIT，Copyright (c) Microsoft Corporation
- Nemotron 3 Diarization 模型权重（用户可选下载，不随包分发）— OpenMDW-1.1，Copyright (c) NVIDIA Corporation，全文见 https://openmdw.ai/license/1-1/
- OpenAI Whisper model weights — MIT

发布构建前，应使用锁定依赖重新生成完整的第三方许可证清单。
