/** 本地模型管理器共用的分组标签与体积格式化。 */
import type { DownloadableModel } from "../../types";

/** 在线模型库的分组标题：多语言推荐 / 轻量量化 / 英文专用。 */
// 只列 Whisper 目录分组；diarization 组在声纹设置页单独渲染，不进这份标签。
// ASR 家族组（sense-voice / parakeet / qwen3）由 LocalAsrModelManager 按族渲染。
export const MODEL_GROUP_LABELS: Partial<Record<DownloadableModel["group"], string>> = {
  multilingual: "多语言 · 推荐",
  quantized: "轻量量化",
  english: "英文专用",
  "sense-voice": "SenseVoice · 中英日韩粤",
  paraformer: "FunASR · Paraformer",
  parakeet: "Parakeet · 英文/欧洲语言",
  qwen3: "Qwen3-ASR · 实验性（需 GPU）"
};

/** 模型体积可读化（GB/MB）。 */
export function formatBytes(bytes: number) {
  if (!bytes) return "未知大小";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  return `${Math.round(bytes / 1_000_000)} MB`;
}
