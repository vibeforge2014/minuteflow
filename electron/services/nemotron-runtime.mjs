/**
 * 在本机跑 Nemotron 3 Diarization（逻辑见 nemotron-diarization.mjs）。
 *
 * sherpa-onnx 的 Node 接口还没有这个模型，所以直接用 onnxruntime 官方 Node 包里的原生绑定
 * （electron/native/，266 KB），推理库用 sherpa-onnx 已经带着的那一份，不多装一套。
 * 绑定和推理库的版本必须一致：升级 sherpa-onnx 时要一起换，见 eval/speakers/README.md。
 * 目前只有 Apple 芯片的 Mac 备齐了这一对，其他平台沿用原来的分法。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const asarSegment = `${path.sep}app.asar${path.sep}`;
const bindingPath = fileURLToPath(new URL(`../native/${process.platform}-${process.arch}/onnxruntime_binding.node`, import.meta.url))
  .replace(asarSegment, `${path.sep}app.asar.unpacked${path.sep}`);

/** 这台设备能不能跑。 */
export function nemotronSupported() {
  return existsSync(bindingPath);
}

/** 原生绑定要的最小张量。 */
class Tensor {
  constructor(type, data, dims) {
    Object.assign(this, { type, data, cpuData: data, dims, location: "cpu" });
  }
}

let binding;

/** 载入模型，返回喂给 NemotronStream 的单步推理函数。模型损坏或运行时缺失时抛错。 */
export function openNemotron(modelPath, { threads = 2 } = {}) {
  if (!binding) {
    const loaded = require(bindingPath);
    loaded.initOrtOnce(3, Tensor, true);
    binding = loaded;
  }
  const session = new binding.InferenceSession();
  session.loadModel(modelPath, { intraOpNumThreads: threads, interOpNumThreads: 1, graphOptimizationLevel: "all" });
  const wanted = Object.fromEntries(session.outputMetadata.map((item) => [item.name, null]));
  if (!["logits", "embeds", "silence"].every((name) => name in wanted)) throw new Error("这不是可用的 Nemotron 说话人模型。");
  const scalar = (value) => new Tensor("int64", BigInt64Array.from([BigInt(value)]), []);
  return async ({ samples, validFrames, context, contextFrames }) => {
    const result = session.run({
      "frontend/preemphasized": new Tensor("float32", samples, [1, samples.length]),
      chunk_mel_length: scalar(validFrames),
      context_embeds: new Tensor("float32", context, [1, contextFrames, 512]),
      context_length: scalar(contextFrames)
    }, wanted, {});
    return { logits: result.logits.data, embeds: result.embeds.data, silence: result.silence.data };
  };
}
