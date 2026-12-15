/**
 * 本机 sherpa 识别器配置（纯函数）。asr-worker.mjs 与 scripts/asr-eval 共用，
 * 保证评测加载模型的方式与应用内完全一致。
 */

/** 按引擎构造 sherpa 的 OfflineModelConfig。 */
function buildModelConfig(request) {
  const { paths } = request;
  const base = {
    tokens: paths.tokens,
    numThreads: request.numThreads ?? 2,
    debug: 0,
    provider: "cpu"
  };
  if (request.engine === "sense-voice") {
    return {
      ...base,
      senseVoice: {
        model: paths.model,
        // 语言为空 = 自动检测；由调用方按应用的「自动/中文/英文」偏好映射。
        language: request.language ?? "",
        useInverseTextNormalization: request.useItn === false ? 0 : 1
      }
    };
  }
  if (request.engine === "paraformer") {
    return { ...base, paraformer: { model: paths.model } };
  }
  return {
    ...base,
    transducer: {
      encoder: paths.encoder,
      decoder: paths.decoder,
      joiner: paths.joiner
    }
  };
}

/** 完整的 OfflineRecognizer 配置（16 kHz、80 维特征）。 */
export function buildSherpaRecognizerConfig(request) {
  return {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: buildModelConfig(request)
  };
}
