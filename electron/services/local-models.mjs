/**
 * 本地转写模型的发现、下载与运行时装配（Electron 主进程 / 服务层）。
 * 实现"零路径配置"体验：自动扫描常见目录发现 .pt/GGML/GGUF 及目录式模型
 * （faster-whisper / MLX / SenseVoice / Parakeet / Qwen3-ASR bundle），
 * 提供带摘要校验的应用内下载（单文件与多文件 bundle 两种形态），并探测应用托管的
 * whisper 运行时、Python 环境、torch 设备与 FFmpeg。
 * 下载源可在偏好中配置（官方 / hf-mirror.com 镜像 / 自定义 HF 兼容源或 {fileName} 模板），
 * 单源失败自动回退其余预设源；另支持自定义直链下载（无官方摘要，明确不校验）。
 * 主要导出：managedFfmpegPath、ensureManagedLocalRuntime、looksLikeWhisperModel、
 * discoverLocalModels、resolveLocalModelProfile、listDownloadableModels、downloadModel、
 * downloadFromUrl、buildModelDownloadUrl、MODEL_DOWNLOAD_SOURCES、describeLocalModel、
 * localAsrModelDirectory。
 * 被 main.mjs（models:scan-local / models:choose-local / models:catalog /
 * models:download / models:download-url）与 import-queue.mjs 调用。
 * 副作用：网络下载、子进程探测、写模型文件。
 */
import diarizationModels from "../../shared/diarization-models.json" with { type: "json" };
import localAsrModels from "../../shared/local-asr-models.json" with { type: "json" };
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import { loadWhisperModule } from "@fugood/whisper.node";
import { assertSafeHttpUrl } from "./model-profile-guard.mjs";
import { SHERPA_ASR_TRANSPORTS } from "./import-profiles.mjs";

/** 支持的单文件模型扩展名 → 格式与引擎（whisper.cpp 走 GGML/GGUF，Python 走 .pt）。 */
const supportedExtensions = new Map([
  [".pt", { format: "PyTorch PT", engine: "whisper-python" }],
  [".bin", { format: "GGML / GGUF", engine: "whisper-cpp" }],
  [".gguf", { format: "GGUF", engine: "whisper-cpp" }]
]);

/** 下载前需要托管 whisper 运行时的引擎；其余引擎（ONNX/PyTorch bundle）不依赖 whisper.node。 */
const WHISPER_CATALOG_ENGINES = new Set(["whisper-cpp", "whisper-python", "faster-whisper", "mlx-whisper"]);

/**
 * SenseVoice / Parakeet / Qwen3-ASR 等 bundle 模型的托管目录（userData/models/asr/<catalogId>/）。
 * 与 Whisper 单文件目录分开，避免多文件 bundle 与单文件模型互相污染扫描结果。
 */
export function localAsrModelDirectory(modelDirectory) {
  return path.join(path.dirname(modelDirectory), "asr");
}

/** 目录项是否是多文件 bundle（shared/local-asr-models.json 的 asr 模型）。 */
function isBundleModel(item) {
  return Array.isArray(item?.files) && item.files.length > 0;
}

/**
 * 下载源预设：Hugging Face 官方与 hf-mirror.com 国内镜像（路径完全兼容，
 * 仅域名不同）。用户在偏好中选择，或提供自定义源（见 buildModelDownloadUrl）。
 */
export const MODEL_DOWNLOAD_SOURCES = {
  official: { label: "Hugging Face 官方", base: "https://huggingface.co" },
  mirror: { label: "hf-mirror.com 国内镜像", base: "https://hf-mirror.com" }
};

/**
 * 应用内可下载的模型目录（HuggingFace ggerganov/whisper.cpp 仓库，按用途分三组：
 * multilingual 多语言推荐 / quantized 轻量量化 / english 英文专用）。
 * 完整性校验用 sha256，摘要逐一取自 HuggingFace LFS 元数据（与仓库内文件一一对应），
 * 防止下载损坏或被篡改的模型进入托管目录；换下载源不影响摘要校验。
 */
/**
 * 说话人分离/声纹模型（group "diarization"，与 Whisper 目录共用下载设施）。
 * 摘要来源：官方 release 的 checksum.txt（eres2netv2），以及与官方 tar 包逐字节
 * 比对过的维护者 HF 镜像（pyannote segmentation int8）。分离模型走 HF 官方+镜像双源；
 * 嵌入模型官方源是 GitHub Release（无同文件 HF 镜像），镜像由官网 dl/models/
 * 自有承接（sync-static-assets 工作流上传，sha256 与官方一致）。
 */

const catalog = [
  {
    id: "ggml-tiny",
    name: "Whisper Tiny（GGML）",
    description: "最快、占用最低，适合快速草稿和低配置设备。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 77_691_713,
    fileName: "ggml-tiny.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-base",
    name: "Whisper Base（GGML）",
    description: "轻量日常转写，速度和准确率优于 Tiny。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 147_951_465,
    fileName: "ggml-base.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-small",
    name: "Whisper Small（GGML）",
    description: "中英混合表现均衡，推荐大多数会议使用。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 487_601_967,
    fileName: "ggml-small.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-medium",
    name: "Whisper Medium（GGML）",
    description: "更重视中文和复杂音频准确率，推荐 16GB 内存。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 1_533_763_059,
    fileName: "ggml-medium.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-large-v3-turbo-q5_0",
    name: "Whisper Large v3 Turbo Q5（GGML）",
    description: "Turbo 的 5-bit 量化版，约 0.55GB，中低配设备的准确率优选。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 574_041_195,
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-large-v3-turbo",
    name: "Whisper Large v3 Turbo（GGML）",
    description: "高准确率与速度兼顾，适合性能较好的新款电脑。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 1_624_555_275,
    fileName: "ggml-large-v3-turbo.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-large-v3",
    name: "Whisper Large v3（GGML）",
    description: "最高准确率，下载和运行占用较高，推荐 24GB 以上内存。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "multilingual",
    sizeBytes: 3_095_033_483,
    fileName: "ggml-large-v3.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-medium-q5_0",
    name: "Whisper Medium Q5（GGML）",
    description: "Medium 的 5-bit 量化版，约 0.52GB，存储紧张时的中文优选。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "quantized",
    sizeBytes: 539_212_467,
    fileName: "ggml-medium-q5_0.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-medium-q8_0",
    name: "Whisper Medium Q8（GGML）",
    description: "Medium 的 8-bit 量化版，约 0.8GB，接近原版准确率。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "quantized",
    sizeBytes: 823_369_779,
    fileName: "ggml-medium-q8_0.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "42a1ffcbe4167d224232443396968db4d02d4e8e87e213d3ee2e03095dea6502",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-large-v3-q5_0",
    name: "Whisper Large v3 Q5（GGML）",
    description: "Large v3 的 5-bit 量化版，约 1GB，以更小体积获得旗舰准确率。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "quantized",
    sizeBytes: 1_081_140_203,
    fileName: "ggml-large-v3-q5_0.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-large-v3-turbo-q8_0",
    name: "Whisper Large v3 Turbo Q8（GGML）",
    description: "Turbo 的 8-bit 量化版，约 0.86GB，速度与准确率更均衡。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "quantized",
    sizeBytes: 874_188_075,
    fileName: "ggml-large-v3-turbo-q8_0.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-tiny.en",
    name: "Whisper Tiny.en（GGML）",
    description: "仅英文。占用最低的英文会议速记。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "english",
    sizeBytes: 77_704_715,
    fileName: "ggml-tiny.en.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-base.en",
    name: "Whisper Base.en（GGML）",
    description: "仅英文。轻量英文转写，速度和准确率优于 Tiny.en。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "english",
    sizeBytes: 147_964_211,
    fileName: "ggml-base.en.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-small.en",
    name: "Whisper Small.en（GGML）",
    description: "仅英文。英文会议的均衡之选。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "english",
    sizeBytes: 487_614_201,
    fileName: "ggml-small.en.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  {
    id: "ggml-medium.en",
    name: "Whisper Medium.en（GGML）",
    description: "仅英文。复杂英文音频的准确率优选。",
    engine: "whisper-cpp",
    format: "GGML",
    group: "english",
    sizeBytes: 1_533_774_781,
    fileName: "ggml-medium.en.bin",
    repo: "ggerganov/whisper.cpp",
    digestAlgorithm: "sha256",
    digest: "cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865fa8f6da4356",
    source: "ggerganov/whisper.cpp",
    license: "MIT"
  },
  ...localAsrModels,
  // 个别模型只有部分设备跑得了（platform），其他设备上不列出来。
  ...diarizationModels.filter((model) => !model.platform || model.platform === `${process.platform}-${process.arch}`)
];

/** 打包后可执行文件在 asar 内无法执行，需重定向到 app.asar.unpacked 下的真实文件。 */
function unpackedExecutablePath(filePath) {
  if (!filePath?.includes("app.asar")) return filePath;
  return filePath.replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
}

/**
 * 应用内置 FFmpeg 的可用路径（unpacked 后）。不从系统 PATH 发现 FFmpeg：
 * 音频工具是 MinuteFlow 的托管运行时，安装包缺失时应明确报错，不把配置责任转给用户。
 */
export async function managedFfmpegPath() {
  const candidate = unpackedExecutablePath(ffmpegInstaller.path);
  try {
    await access(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

/** 探测应用托管的 whisper 运行时（@fugood/whisper.node）能否加载。 */
async function managedWhisperReady() {
  try {
    const runtime = await loadWhisperModule();
    return Boolean(runtime?.WhisperContext);
  } catch {
    return false;
  }
}

/**
 * 探测本机可用的转写环境（副作用：拉起 python 子进程做包探测）。
 * 返回 paths（找到的 whisper-cli / python / ffmpeg 可执行文件）与
 * runtimes（托管 whisper、whisper.cpp、python、ffmpeg、faster-whisper、mlx-whisper 的就绪布尔值）。
 */
async function discoverLocalEnvironment() {
  const python = await findExecutable(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]);
  const [managedWhisper, bundledFfmpeg, whisperCpp] = await Promise.all([
    managedWhisperReady(),
    managedFfmpegPath(),
    findExecutable(["whisper-cli", "whisper-cpp"])
  ]);
  return {
    paths: {
      whisperCpp,
      python,
      ffmpeg: bundledFfmpeg
    },
    runtimes: {
      managedWhisper,
      whisperCpp: Boolean(whisperCpp),
      python: Boolean(python),
      ffmpeg: Boolean(bundledFfmpeg),
      fasterWhisper: await probePythonPackage(python, "faster_whisper"),
      mlxWhisper: process.platform === "darwin" ? await probePythonPackage(python, "mlx_whisper") : false,
      onnxAsr: await probeOnnxAsrRuntime(),
      pythonTorchDevice: await probePythonTorchDevice(python)
    }
  };
}

/**
 * 确保托管本地运行时（whisper.node + 内置 FFmpeg）可用，缺组件时抛出可读错误。
 * 下载模型前先调用，保证下载完成后模型立即可用。
 * @returns {Promise<object>} discoverLocalEnvironment 的探测结果
 */
export async function ensureManagedLocalRuntime() {
  const environment = await discoverLocalEnvironment();
  const missing = [];
  if (!environment.runtimes.managedWhisper) missing.push("本地转写组件");
  if (!environment.runtimes.ffmpeg) missing.push("音频处理组件");
  if (missing.length) {
    throw new Error(`${missing.join("和")}未能加载，请重新安装应用或稍后重试。`);
  }
  return environment;
}

/** access 探测文件是否存在（不抛错版本）。 */
async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** 按扩展名把模型文件描述为统一描述符（path/name/sizeBytes/format/engine），不认识返回 null。 */
function describeModel(filePath, sizeBytes = 0) {
  const extension = path.extname(filePath).toLowerCase();
  const descriptor = supportedExtensions.get(extension);
  if (!descriptor) return null;
  return {
    path: filePath,
    name: path.basename(filePath),
    sizeBytes,
    ...descriptor
  };
}

// Recognize directory-based Whisper models that are not single checkpoint files:
//   - CTranslate2 (faster-whisper): model.bin + config.json
//   - MLX (mlx-whisper): weights.npz + config.json
// config.json is parsed and must look like a Whisper model so unrelated
// config.json+weights directories (other HF models) are not misdetected.
// 识别目录式 Whisper 模型（faster-whisper 的 CTranslate2、MLX）：
// 必须带 config.json 且内容确属 Whisper，避免把其他 HuggingFace 模型目录误判。
async function describeModelDirectory(dirPath) {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  if (!names.has("config.json")) return null;
  let config;
  try {
    config = JSON.parse(await readFile(path.join(dirPath, "config.json"), "utf8"));
  } catch {
    return null;
  }
  const isWhisper = config?.model_type === "whisper"
    || (Array.isArray(config?.architectures) && config.architectures.some((item) => /whisper/i.test(String(item))))
    || /whisper/i.test(JSON.stringify(config));
  if (!isWhisper) return null;
  if (names.has("model.bin")) {
    return { path: dirPath, name: path.basename(dirPath), format: "CTranslate2", engine: "faster-whisper", sizeBytes: 0 };
  }
  if (names.has("weights.npz")) {
    return { path: dirPath, name: path.basename(dirPath), format: "MLX", engine: "mlx-whisper", sizeBytes: 0 };
  }
  return null;
}

/**
 * 识别目录式 ASR bundle（SenseVoice / Parakeet / Qwen3-ASR），返回目录型描述符：
 *   - tokens.txt + model(.int8)?.onnx                → sense-voice（SenseVoice 单模型）
 *   - tokens.txt + encoder/decoder/joiner *.onnx     → parakeet-tdt（NeMo TDT 转置器三件套）
 *   - config.json 声明 qwen3_asr / Qwen3ASR 架构      → qwen3-asr（PyTorch bundle）
 * 只认各族的 bundle 特征文件，普通 HuggingFace 模型目录不会被误判；sizeBytes 为目录内
 * 全部文件之和（目录式模型按内容体量给出，供 UI 展示与推荐估算）。
 */
async function describeAsrBundleDirectory(dirPath) {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const names = new Set(fileNames);
  if (!names.has("tokens.txt") && !names.has("config.json")) return null;
  const onnxFiles = fileNames.filter((name) => name.toLowerCase().endsWith(".onnx"));
  const engine = (() => {
    if (names.has("tokens.txt")) {
      const namedParaformer = onnxFiles.some((name) => /^paraformer(?:\.int8)?\.onnx$/i.test(name));
      const genericModel = names.has("model.int8.onnx") || names.has("model.onnx");
      // 两种单模型导出都可能使用 model.int8.onnx，保留官方目录名或使用专名区分。
      if (namedParaformer || (genericModel && /\bparaformer\b/i.test(path.basename(dirPath)))) return "paraformer";
      if (genericModel) return "sense-voice";
    }
    if (names.has("tokens.txt")
      && onnxFiles.some((name) => /^encoder\b/i.test(name))
      && onnxFiles.some((name) => /^decoder\b/i.test(name))
      && onnxFiles.some((name) => /^joiner\b/i.test(name))) return "parakeet-tdt";
    return null;
  })();
  if (!engine && names.has("config.json")) {
    try {
      const config = JSON.parse(await readFile(path.join(dirPath, "config.json"), "utf8"));
      const isQwen3Asr = config?.model_type === "qwen3_asr"
        || (Array.isArray(config?.architectures) && config.architectures.some((item) => /Qwen3ASR/i.test(String(item))));
      if (isQwen3Asr) return buildAsrBundleDescriptor(dirPath, "qwen3-asr", "PyTorch / Safetensors");
    } catch {
      return null;
    }
  }
  if (!engine) return null;
  return buildAsrBundleDescriptor(dirPath, engine, "ONNX");
}

/** 目录型 ASR 描述符：统计目录内文件总大小（有界， bundle 至多十来个文件）。 */
async function buildAsrBundleDescriptor(dirPath, engine, format) {
  let sizeBytes = 0;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries.filter((item) => item.isFile())) {
      const fileStat = await stat(path.join(dirPath, entry.name)).catch(() => null);
      sizeBytes += fileStat?.size ?? 0;
    }
  } catch {
    return null;
  }
  return { path: dirPath, name: path.basename(dirPath), format, engine, sizeBytes };
}

/** 用 import 探测 Python 包是否已安装（超时即视为未安装），失败/超时都返回 false。 */
function probePythonPackage(pythonPath, pkg, timeoutMs = 8_000) {
  return new Promise((resolve) => {
    if (!pythonPath) return resolve(false);
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    const child = spawn(pythonPath, ["-c", `import importlib; importlib.import_module(${JSON.stringify(pkg)})`], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"]
    });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(false); }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); finish(false); });
    child.on("close", (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

/** sherpa-onnx-node 运行时探测（进程内缓存）：SenseVoice / Parakeet 的执行依赖。 */
let onnxAsrRuntimeProbe = null;
function probeOnnxAsrRuntime() {
  if (!onnxAsrRuntimeProbe) {
    onnxAsrRuntimeProbe = (async () => {
      try {
        const require = createRequire(import.meta.url);
        return Boolean(require("sherpa-onnx-node")?.OfflineRecognizer);
      } catch {
        return false;
      }
    })();
  }
  return onnxAsrRuntimeProbe;
}

/**
 * torch 计算设备探测（进程内缓存）：cuda / mps / cpu；torch 不可用返回 undefined。
 * 仅 Qwen3-ASR 的就绪性判定使用——它只有 PyTorch 运行时，CPU 推理不可接受。
 */
let torchDeviceProbe = null;
function probePythonTorchDevice(pythonPath) {
  if (!torchDeviceProbe) {
    torchDeviceProbe = new Promise((resolve) => {
      if (!pythonPath) return resolve(undefined);
      let out = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(/^(cuda|mps|cpu)$/m.exec(out)?.[0]);
      };
      const child = spawn(pythonPath, ["-c", "import torch; print('cuda' if torch.cuda.is_available() else ('mps' if getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available() else 'cpu'))"], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish(); }, 15_000);
      child.stdout.on("data", (data) => { out += data.toString(); });
      child.on("error", finish);
      child.on("close", finish);
    });
  }
  return torchDeviceProbe;
}

/**
 * 探测指定 Python 是否具备声纹/说话人分离 GPU 推理环境（torch MPS/CUDA + numpy，按路径缓存）。
 * @param {string} [pythonOverride] 用户在高级设置里指定的 Python 解释器路径
 * @returns {Promise<{ pythonPath: string, device?: "cuda" | "mps" | "cpu", gpuReady: boolean }>}
 */
const diarizationGpuProbeCache = new Map();
export async function detectDiarizationGpuRuntime(pythonOverride = "") {
  const override = String(pythonOverride || "").trim();
  const pythonPath = override || await findExecutable(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]);
  if (!pythonPath) return { pythonPath: "", device: undefined, gpuReady: false };
  if (!diarizationGpuProbeCache.has(pythonPath)) {
    const probe = new Promise((resolve) => {
      let out = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const device = /^(cuda|mps|cpu)$/m.exec(out)?.[0];
        resolve({ pythonPath, device, gpuReady: device === "cuda" || device === "mps" });
      };
      const child = spawn(
        pythonPath,
        ["-c", "import numpy, torch; print('cuda' if torch.cuda.is_available() else ('mps' if getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available() else 'cpu'))"],
        { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish(); }, 15_000);
      child.stdout.on("data", (data) => { out += data.toString(); });
      child.on("error", finish);
      child.on("close", finish);
    });
    diarizationGpuProbeCache.set(pythonPath, probe);
  }
  return diarizationGpuProbeCache.get(pythonPath);
}

/** 先按大小（≥30MB）与文件名关键词粗筛，过滤同名但非 Whisper 的 .pt/.bin/.gguf 文件。 */
export function looksLikeWhisperModel(filePath, sizeBytes) {
  if (sizeBytes < 30_000_000) return false;
  const extension = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath, extension).toLowerCase();
  if (extension === ".pt") {
    return /(whisper|tiny|base|small|medium|large|turbo)/.test(name);
  }
  return /(whisper|ggml)/.test(name);
}

/**
 * 有界递归扫描目录收集模型：深度 ≤5、累计访问 ≤3000 项，防止误把超大目录
 * （如整个用户主目录）当扫描根导致长时间卡死。识别到的模型目录作为单条结果返回，不再深入。
 */
async function scanDirectory(root, output, state, depth = 0) {
  if (depth > 5 || state.visited >= 3_000 || !(await exists(root))) return;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.visited >= 3_000) return;
    state.visited += 1;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const dirDescriptor = await describeModelDirectory(target);
      if (dirDescriptor) {
        output.push(dirDescriptor);
        continue; // Present a model directory as a single model; do not scan inside.
      }
      const asrDescriptor = await describeAsrBundleDirectory(target);
      if (asrDescriptor) {
        output.push(asrDescriptor);
        continue;
      }
      if (!entry.name.startsWith(".") || [".cache"].includes(entry.name)) {
        await scanDirectory(target, output, state, depth + 1);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const descriptor = describeModel(target);
    if (!descriptor) continue;
    const fileStat = await stat(target).catch(() => null);
    const sizeBytes = fileStat?.size ?? 0;
    if (looksLikeWhisperModel(target, sizeBytes)) {
      output.push({ ...descriptor, sizeBytes });
    }
  }
}

/**
 * 在 PATH 与常见安装目录（Homebrew 等）中查找可执行文件；
 * Windows 上按 PATHEXT 逐个扩展名尝试。
 * @returns {Promise<string|undefined>} 找到的绝对路径
 */
async function findExecutable(names) {
  const directories = [
    ...(process.env.PATH ?? "").split(path.delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin"
  ].filter(Boolean);
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const directory of directories) {
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = path.join(directory, `${name}${extension}`);
        try {
          await access(candidate, constants.X_OK);
          return candidate;
        } catch {
          // Continue searching the bounded PATH list.
        }
      }
    }
  }
  return undefined;
}

/** 优先扫描应用托管目录，避免搜索外部目录耗尽扫描额度。结果按路径去重并按名称排序。 */
async function scanLocalModels({ roots, modelDirectory }) {
  const models = [];
  const state = { visited: 0 };
  for (const root of new Set([modelDirectory, localAsrModelDirectory(modelDirectory), ...roots])) {
    await scanDirectory(root, models, state);
  }
  return Array.from(new Map(models.map((item) => [item.path, item])).values())
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

/**
 * 发现本地模型与环境（models:scan-local 通道调用，设置页"发现本地模型"流程）。
 * 并行执行目录扫描与环境探测，返回 { models, runtimes }。
 */
export async function discoverLocalModels({ roots, modelDirectory }) {
  const [models, environment] = await Promise.all([
    scanLocalModels({ roots, modelDirectory }),
    discoverLocalEnvironment()
  ]);
  return {
    models,
    runtimes: environment.runtimes
  };
}

/**
 * 把用户保存的模型档案解析为可直接执行的形态（main.mjs 与导入队列转录前调用）。
 * 缺什么自动补什么：模型路径按引擎匹配首个扫描结果；whisper.cpp 优先托管运行时、
 * 托管不可用时才用 PATH 里的 whisper-cli；Python 系补解释器路径；FFmpeg 始终注入应用内置路径。
 * @returns {Promise<{profile, discovery, readiness}>} readiness.status 为
 *   ready / invalid_model / missing_components，供 UI 给出针对性提示。
 */
export async function resolveLocalModelProfile(profile, { roots, modelDirectory }) {
  const [models, environment] = await Promise.all([
    scanLocalModels({ roots, modelDirectory }),
    discoverLocalEnvironment()
  ]);
  const discovery = { models, runtimes: environment.runtimes };
  const matchingModel = discovery.models.find((model) => model.engine === profile.transport);
  const isPythonBased = ["whisper-python", "faster-whisper", "mlx-whisper", "qwen3-asr"].includes(profile.transport);
  const isSherpaAsr = SHERPA_ASR_TRANSPORTS.includes(profile.transport);
  const isQwen3Asr = profile.transport === "qwen3-asr";
  const options = {
    ...profile.options,
    ...(!profile.options?.modelPath && matchingModel ? { modelPath: matchingModel.path } : {}),
    ...(profile.transport === "whisper-cpp" && !environment.runtimes.managedWhisper && !profile.options?.executablePath && environment.paths.whisperCpp
      ? { executablePath: environment.paths.whisperCpp } : {}),
    ...(isPythonBased && !profile.options?.pythonExecutablePath && environment.paths.python
      ? { pythonExecutablePath: environment.paths.python } : {}),
    ...(environment.paths.ffmpeg ? { ffmpegPath: environment.paths.ffmpeg } : {})
  };
  const resolvedProfile = { ...profile, options };
  const modelStat = options.modelPath ? await stat(options.modelPath).catch(() => null) : null;
  const modelReady = profile.transport === "paraformer"
    ? Boolean(modelStat?.isDirectory() && (await describeAsrBundleDirectory(options.modelPath))?.engine === "paraformer")
    : Boolean(modelStat && (modelStat.isDirectory() || modelStat.size > 0));
  const runtimeReady = profile.transport === "whisper-cpp"
    ? Boolean(environment.runtimes.managedWhisper || options.executablePath)
    : isSherpaAsr
      ? Boolean(environment.runtimes.onnxAsr)
      : isQwen3Asr
        ? Boolean(options.pythonExecutablePath) && (environment.runtimes.pythonTorchDevice === "cuda" || environment.runtimes.pythonTorchDevice === "mps")
        : Boolean(options.pythonExecutablePath || options.executablePath);
  const missing = [
    !modelReady && "模型文件",
    !runtimeReady && (isQwen3Asr && environment.runtimes.pythonTorchDevice === "cpu"
      ? "GPU（Qwen3-ASR 需要 NVIDIA GPU 或 Apple Silicon，CPU 推理不可用）"
      : "本地转写组件"),
    !options.ffmpegPath && "音频处理组件"
  ].filter(Boolean);
  return {
    profile: resolvedProfile,
    discovery,
    readiness: {
      status: missing.length ? (options.modelPath && !modelReady ? "invalid_model" : "missing_components") : "ready",
      missing,
      message: missing.length ? `${missing.join("、")}尚未就绪。` : "本地转写已就绪。"
    }
  };
}

/** 声纹/分离模型的文件名识别模式：分离与声纹两个槽位各匹配一组常见命名。 */
const DIARIZATION_FILE_PATTERNS = {
  segmentation: /(?:pyannote|segmentation)[\w.-]*\.onnx$/i,
  embedding: /(?:3dspeaker|eres2net|campplus|wespeaker)[\w.-]*\.onnx$/i
};

/**
 * 扫描本机已有的说话人分离/声纹模型（models:scan-diarization 通道调用）。
 * 只认文件名模式、不做内容校验：用户此前从 sherpa-onnx 发布页或 HF 手动下载的
 * 文件可直接复用；两个槽位各自返回命中的文件（含托管目录内已下载的目录模型）。
 */
export async function scanDiarizationModels({ roots, modelDirectory }) {
  const found = { segmentation: [], embedding: [] };
  const seen = new Set();
  const walk = async (directory, depth) => {
    if (depth > 2 || seen.has(directory)) return;
    seen.add(directory);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }
      const slot = Object.keys(DIARIZATION_FILE_PATTERNS).find((key) => DIARIZATION_FILE_PATTERNS[key].test(entry.name));
      if (!slot) continue;
      const fileStat = await stat(fullPath).catch(() => null);
      if (!fileStat?.size) continue;
      found[slot].push({ path: fullPath, name: entry.name, sizeBytes: fileStat.size });
    }
  };
  for (const root of Array.from(new Set([...roots, modelDirectory]))) await walk(root, 0);
  for (const slot of Object.keys(found)) {
    found[slot].sort((left, right) => right.sizeBytes - left.sizeBytes);
  }
  return found;
}

/** 列出可下载模型目录并标注每项是否已安装在本机（models:catalog 通道调用）。 */
export async function listDownloadableModels(modelDirectory) {
  const asrDirectory = localAsrModelDirectory(modelDirectory);
  return Promise.all(catalog.map(async ({ repo: _repo, ...item }) => {
    // 多文件 bundle（SenseVoice / Parakeet / Qwen3-ASR）以目录为安装单位：
    // 全部文件就位才算已安装，localPath 指向 bundle 目录。
    if (isBundleModel(item)) {
      const bundleDirectory = path.join(asrDirectory, item.id);
      const filesPresent = await Promise.all(item.files.map(async (file) => {
        const fileStat = await stat(path.join(bundleDirectory, file.fileName)).catch(() => null);
        return Boolean(fileStat?.size);
      }));
      const installed = filesPresent.length > 0 && filesPresent.every(Boolean);
      return { ...item, installed, localPath: installed ? bundleDirectory : undefined };
    }
    const localPath = path.join(modelDirectory, item.fileName);
    const fileStat = await stat(localPath).catch(() => null);
    return {
      ...item,
      installed: Boolean(fileStat?.size),
      localPath: fileStat?.size ? localPath : undefined
    };
  }));
}

/** 管理应用下载的转录文件，范围独立于本机搜索结果及用户选取的外部路径。 */
export async function listDownloadedTranscriptionModels(modelDirectory) {
  const asrDirectory = localAsrModelDirectory(modelDirectory);
  const [entries, bundles] = await Promise.all([modelDirectory, asrDirectory].map((directory) => readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })));
  const whisper = await Promise.all(entries.filter((entry) => entry.isFile() && supportedExtensions.has(path.extname(entry.name).toLowerCase())).map(async (entry) => {
    const file = path.join(modelDirectory, entry.name);
    const fileStat = await stat(file).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!fileStat?.size) return null;
    const preset = catalog.find((item) => item.fileName === entry.name);
    return { ...describeModel(file, fileStat.size), name: preset?.name ?? entry.name };
  }));
  const asr = await Promise.all(localAsrModels.filter((model) => bundles.some((entry) => entry.isDirectory() && entry.name === model.id)).map(async (model) => {
    const descriptor = await buildAsrBundleDescriptor(path.join(asrDirectory, model.id), model.engine, model.format);
    return descriptor ? { ...descriptor, name: model.name } : null;
  }));
  return [...whisper, ...asr].filter(Boolean).sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

export function hasActiveModelDownloads() {
  return activeDownloads.size > 0;
}

/**
 * 依据下载源生成模型下载 URL。base 两种形态：
 *   - 含 {fileName} 占位符的链接模板（如 https://example.com/models/{fileName}），原样替换；
 *   - HuggingFace 兼容站点根地址（如 https://hf-mirror.com），按
 *     `${base}/${repo}/resolve/main/${fileName}?download=true` 拼接。
 * base 为空返回 null（调用方跳过该源）。
 */
export function buildModelDownloadUrl(item, base) {
  const trimmed = String(base ?? "").trim();
  if (!trimmed) return null;
  // 下载到本地的文件名与远端文件名可以不同（如 pyannote 镜像的 model.int8.onnx）。
  const remoteName = item.remoteFileName ?? item.fileName;
  if (trimmed.includes("{fileName}")) {
    return trimmed.replaceAll("{fileName}", remoteName);
  }
  const repo = item.repo ?? "ggerganov/whisper.cpp";
  return `${trimmed.replace(/\/+$/, "")}/${repo}/resolve/main/${remoteName}?download=true`;
}

/**
 * 解析一次下载尝试的实际 URL：目录项可声明 urlsBySource 直链（diarization 模型
 * 官方源在 GitHub Release，不适用 HuggingFace 拼接规则）；custom 源始终走
 * {fileName} 模板/HF 兼容规则，让用户自建镜像可服务任何模型。
 * 该源不提供此模型时返回 null（跳过而不是拼出错误地址）。
 */
function modelUrlForAttempt(item, attempt) {
  if (attempt.kind === "custom") return buildModelDownloadUrl(item, attempt.base);
  if (item.urlsBySource) return item.urlsBySource[attempt.kind] ?? null;
  return buildModelDownloadUrl(item, attempt.base);
}

/**
 * 解析下载尝试顺序：用户选定源优先，其后自动补齐官方与镜像作回退（去重、去无效源），
 * 单一源故障（常见为官方源直连失败）时下载仍能完成。
 */
function resolveSourceAttempts({ sourceKind, customBase } = {}) {
  const order = [];
  const add = (kind, base, label) => {
    const host = String(base ?? "").trim();
    if (!host || order.some((attempt) => attempt.base === host)) return;
    order.push({ kind, base: host, label });
  };
  if (sourceKind === "custom") add("custom", customBase, "自定义源");
  else if (sourceKind === "mirror") add("mirror", MODEL_DOWNLOAD_SOURCES.mirror.base, MODEL_DOWNLOAD_SOURCES.mirror.label);
  else add("official", MODEL_DOWNLOAD_SOURCES.official.base, MODEL_DOWNLOAD_SOURCES.official.label);
  add("official", MODEL_DOWNLOAD_SOURCES.official.base, MODEL_DOWNLOAD_SOURCES.official.label);
  add("mirror", MODEL_DOWNLOAD_SOURCES.mirror.base, MODEL_DOWNLOAD_SOURCES.mirror.label);
  return order;
}

// Dedupe concurrent downloads of the same model and throttle progress events so
// a large model download does not flood the renderer with one IPC per ~16KB chunk.
const activeDownloads = new Map();

/** 等待响应头的上限；被墙或失效的源常表现为迟迟不返回，超时即中止换源。 */
const DOWNLOAD_HEADER_TIMEOUT_MS = 45_000;
/** 数据流空闲上限：收到响应头后任一 60 秒窗口内无新数据即判定源不可用。 */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

/** 把底层网络错误翻译为可读的失败原因（用于多源回退时的汇总报错）。 */
function describeDownloadError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/aborted|TIMEOUT|ETIMEDOUT/i.test(message)) return "连接超时或中断";
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(message)) return "无法建立连接";
  return message;
}

/**
 * 下载指定目录模型（models:download 通道调用）。副作用：网络下载、写模型文件、子进程。
 * 同一模型的并发下载去重为同一 Promise；按"选定源 → 官方 → 镜像"顺序逐源尝试，
 * 单源失败（网络错误 / 非 2xx / 超时 / 摘要不符）清理临时文件后换下一个源；
 * 进度节流至 250ms 一次，经 onProgress 回调（main.mjs 转发为 models:download-progress 事件）上报。
 * @param {object} sourceOptions 偏好中的下载源配置（sourceKind / customBase）
 * @returns {Promise<object>} 下载完成后的模型描述符
 */
export async function downloadModel(modelId, modelDirectory, onProgress = () => {}, sourceOptions = {}) {
  if (activeDownloads.has(modelId)) return activeDownloads.get(modelId);
  const promise = doDownloadModel(modelId, modelDirectory, onProgress, sourceOptions);
  activeDownloads.set(modelId, promise);
  try {
    return await promise;
  } finally {
    activeDownloads.delete(modelId);
  }
}

/**
 * 目录模型的实际下载流程：先确保托管运行时可用 → 逐源流式写入 .download 临时文件
 * 并逐块更新摘要 → 校验 sha256（不符即删除重试下一源，防止半截或被篡改文件入库）→
 * 原子 rename 为正式文件名。
 */
async function doDownloadModel(modelId, modelDirectory, onProgress = () => {}, sourceOptions = {}) {
  const item = catalog.find((candidate) => candidate.id === modelId);
  if (!item) throw new Error("未找到可下载的模型。");
  if (isBundleModel(item)) return doDownloadBundleModel(item, modelDirectory, onProgress, sourceOptions);
  onProgress({ modelId, downloadedBytes: 0, totalBytes: item.sizeBytes, status: "preparing", message: "正在准备本地转写组件…" });
  // whisper 模型下载前确保托管转写运行时就绪；diarization 与 ASR bundle 的运行时
  // 是内置 sherpa-onnx / 用户 Python 环境，不依赖 whisper.node/FFmpeg 探测。
  if (WHISPER_CATALOG_ENGINES.has(item.engine)) await ensureManagedLocalRuntime();
  await mkdir(modelDirectory, { recursive: true });
  const attempts = resolveSourceAttempts(sourceOptions);
  const failures = [];
  const tried = new Set();
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    const url = modelUrlForAttempt(item, attempt);
    if (!url) {
      failures.push(`${attempt.label}：源地址无效`);
      continue;
    }
    // 有的模型两个源是同一个地址，失败了不用再试一遍。
    if (tried.has(url)) continue;
    tried.add(url);
    if (index > 0) {
      onProgress({ modelId, downloadedBytes: 0, totalBytes: item.sizeBytes, status: "preparing", message: `上一下载源不可用，正在尝试${attempt.label}…` });
    }
    try {
      const target = path.join(modelDirectory, item.fileName);
      const archive = item.archive?.source === attempt.kind ? item.archive : null;
      const options = { modelId, digestAlgorithm: item.digestAlgorithm, onProgress, downloadingMessage: `正在从${attempt.label}下载模型…` };
      const sizeBytes = archive
        ? await downloadArchiveEntry(url, target, item, archive, options)
        : await downloadToFile(url, target, { ...options, totalBytes: item.sizeBytes, digest: item.digest });
      onProgress({ modelId, downloadedBytes: sizeBytes, totalBytes: sizeBytes, status: "ready", message: "模型与转写组件已就绪。" });
      // describeModel 只认 Whisper 扩展名（.pt/.bin/.gguf，避免 .onnx 混入 Whisper 扫描），
      // diarization 目录项在这里直接构造 ONNX 描述符。
      return describeModel(path.join(modelDirectory, item.fileName), sizeBytes)
        ?? (item.engine === "diarization"
          ? { path: path.join(modelDirectory, item.fileName), name: item.fileName, format: item.format, engine: "diarization", sizeBytes }
          : null);
    } catch (error) {
      failures.push(`${attempt.label}：${describeDownloadError(error)}`);
    }
  }
  throw new Error(`模型下载失败，已尝试 ${failures.length} 个下载源。${failures.join("；")}`);
}

/**
 * 多文件 bundle（SenseVoice / Parakeet / Qwen3-ASR）的下载流程：
 * 整个 bundle 按"选定源 → 官方 → 镜像"逐源尝试，单源内逐文件流式下载并逐文件
 * 校验 sha256；任一文件失败即清空半截目录后换下一个源（缺失文件会让扫描与
 * 就绪性判定失败，不能留下残缺 bundle）。进度按 bundle 总字节累计上报，
 * modelId 与单文件目录模型共用同一条 models:download-progress 事件流。
 * @returns {Promise<object>} 下载完成后的目录型模型描述符
 */
async function doDownloadBundleModel(item, modelDirectory, onProgress = () => {}, sourceOptions = {}) {
  const bundleDirectory = path.join(localAsrModelDirectory(modelDirectory), item.id);
  onProgress({ modelId: item.id, downloadedBytes: 0, totalBytes: item.sizeBytes, status: "preparing", message: "正在准备下载目录…" });
  const attempts = resolveSourceAttempts(sourceOptions);
  const failures = [];
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    let completedBytes = 0;
    try {
      await mkdir(bundleDirectory, { recursive: true });
      for (let fileIndex = 0; fileIndex < item.files.length; fileIndex += 1) {
        const file = item.files[fileIndex];
        const url = buildModelDownloadUrl({ repo: item.repo, remoteFileName: file.remoteFileName }, attempt.base);
        if (!url) throw new Error("源地址无效");
        onProgress({
          modelId: item.id,
          downloadedBytes: completedBytes,
          totalBytes: item.sizeBytes,
          status: "preparing",
          message: `正在下载 ${file.remoteFileName}（${fileIndex + 1}/${item.files.length}）…`
        });
        const fileBytes = await downloadToFile(url, path.join(bundleDirectory, file.fileName), {
          modelId: item.id,
          totalBytes: file.sizeBytes,
          digestAlgorithm: item.digestAlgorithm,
          digest: file.digest,
          downloadingMessage: `正在从${attempt.label}下载 ${file.remoteFileName}…`,
          // 单文件进度平移到 bundle 总字节区间上，UI 只看到一条连续进度。
          onProgress: (progress) => onProgress({
            modelId: item.id,
            downloadedBytes: completedBytes + Math.min(progress.downloadedBytes, file.sizeBytes),
            totalBytes: item.sizeBytes,
            status: progress.status,
            message: progress.message
          })
        });
        completedBytes += fileBytes;
      }
      onProgress({ modelId: item.id, downloadedBytes: item.sizeBytes, totalBytes: item.sizeBytes, status: "ready", message: "模型已就绪。" });
      return { path: bundleDirectory, name: item.id, format: item.format, engine: item.engine, sizeBytes: item.sizeBytes };
    } catch (error) {
      failures.push(`${attempt.label}：${describeDownloadError(error)}`);
      // 半截 bundle 整体清除，防止扫描把它当成"已安装"。
      await rm(bundleDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new Error(`模型下载失败，已尝试 ${failures.length} 个下载源。${failures.join("；")}`);
}

/**
 * 从自定义直链下载模型（models:download-url 通道调用）。链接须为 http(s) 且直接指向
 * .pt/.bin/.gguf 文件；没有官方摘要可校验，进度消息明确提示不校验完整性。
 * 进度与去重键统一为 `custom:<fileName>`，与目录模型共用一条进度事件流。
 * @returns {Promise<object>} 下载完成后的模型描述符
 */
export async function downloadFromUrl(url, modelDirectory, onProgress = () => {}) {
  let parsed;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    throw new Error("下载链接无效，请输入完整的 http(s) 地址。");
  }
  // 自定义直链来自渲染层粘贴：拒绝非 http(s) 与云元数据/链路本地地址。
  assertSafeHttpUrl(parsed.toString(), "下载链接");
  // 文件名取 URL 末段；替换解码后可能混入的路径分隔符，防止写到目标目录之外。
  const fileName = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "")
    .replace(/[/\\]+/g, "-")
    .slice(0, 200)
    .trim();
  if (!supportedExtensions.has(path.extname(fileName).toLowerCase())) {
    throw new Error("链接需要直接指向 .pt、.bin 或 .gguf 模型文件。");
  }
  const modelId = `custom:${fileName}`;
  if (activeDownloads.has(modelId)) return activeDownloads.get(modelId);
  const promise = doDownloadFromUrl(parsed.toString(), fileName, modelId, modelDirectory, onProgress);
  activeDownloads.set(modelId, promise);
  try {
    return await promise;
  } finally {
    activeDownloads.delete(modelId);
  }
}

/** 自定义直链的实际下载流程：同一条流式管线，但不做摘要校验。 */
async function doDownloadFromUrl(url, fileName, modelId, modelDirectory, onProgress) {
  onProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "preparing", message: "正在准备本地转写组件…" });
  await ensureManagedLocalRuntime();
  await mkdir(modelDirectory, { recursive: true });
  let target = path.join(modelDirectory, fileName);
  if (await exists(target)) {
    const { name, ext } = path.parse(fileName);
    target = path.join(modelDirectory, `${name}-${randomUUID().slice(0, 8)}${ext}`);
  }
  const sizeBytes = await downloadToFile(url, target, {
    modelId,
    totalBytes: 0,
    onProgress,
    // 自定义来源本来就没有摘要校验，至少把重定向钉在用户填写的域名上，
    // 防止一个看似正常的链接 302 到内网/云元数据端点。
    pinnedHost: new URL(url).hostname,
    downloadingMessage: "正在下载模型（自定义来源，不校验完整性）…"
  });
  onProgress({ modelId, downloadedBytes: sizeBytes, totalBytes: sizeBytes, status: "ready", message: "模型已就绪（自定义来源，未做完整性校验）。" });
  return describeModel(target, sizeBytes);
}

/**
 * 流式下载到 .download 临时文件再原子改名的共享管线：
 * 响应头 45 秒 / 数据流空闲 60 秒即中止（避免不可达源无限挂起）；
 * 提供摘要时逐块更新并在落盘前校验，不符即删除临时文件；可选跳过校验（自定义直链）。
 * 进度节流至 250ms 一次。
 * @returns {Promise<number>} 实际下载的字节数
 */
async function downloadToFile(url, target, {
  modelId,
  totalBytes = 0,
  digestAlgorithm = null,
  digest = null,
  pinnedHost = null,
  onProgress = () => {},
  downloadingMessage = "正在下载模型…"
}) {
  const temporary = `${target}.download`;
  const controller = new AbortController();
  let idleTimer = null;
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("下载超时：源长时间无响应")), DOWNLOAD_IDLE_TIMEOUT_MS);
  };
  const headerTimer = setTimeout(() => controller.abort(new Error("连接超时：源未响应")), DOWNLOAD_HEADER_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url, { redirect: "follow", signal: controller.signal });
  } finally {
    clearTimeout(headerTimer);
  }
  if (pinnedHost && response.url) {
    const finalUrl = assertSafeHttpUrl(response.url, "下载重定向地址");
    if (finalUrl.hostname !== pinnedHost) {
      controller.abort();
      throw new Error("下载链接被重定向到其他域名，已取消（请改用直接指向模型文件的地址）。");
    }
  }
  if (!response.ok || !response.body) {
    controller.abort();
    throw new Error(`HTTP ${response.status}`);
  }
  const expectedTotal = Number(response.headers.get("content-length")) || totalBytes;
  const hash = digestAlgorithm && digest ? createHash(digestAlgorithm) : null;
  const file = await open(temporary, "w");
  let downloadedBytes = 0;
  let lastProgressAt = 0;
  armIdleTimer();
  try {
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      await file.write(buffer);
      hash?.update(buffer);
      downloadedBytes += buffer.byteLength;
      armIdleTimer();
      // Throttle progress to at most once per 250ms to avoid IPC flooding.
      const now = Date.now();
      if (now - lastProgressAt >= 250 || downloadedBytes >= expectedTotal) {
        lastProgressAt = now;
        onProgress({ modelId, downloadedBytes, totalBytes: expectedTotal, status: "downloading", message: downloadingMessage });
      }
    }
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }
  await file.close();
  if (hash && digest) {
    onProgress({ modelId, downloadedBytes, totalBytes: expectedTotal, status: "verifying", message: "正在校验模型完整性…" });
    if (hash.digest("hex") !== digest) {
      await unlink(temporary).catch(() => {});
      throw new Error("模型校验失败，下载文件已删除。");
    }
  }
  await rename(temporary, target);
  return downloadedBytes;
}

/**
 * 官方只提供 tar.bz2 的模型：下载压缩包，解出其中一个文件。压缩包和解出的文件都要校验。
 * 目前只有 Mac 上的模型用到，解压用系统自带的 tar。
 * @returns {Promise<number>} 解出的文件大小
 */
async function downloadArchiveEntry(url, target, item, archive, options) {
  const packed = `${target}.tar.bz2`;
  const unpacked = `${target}.unpacked`;
  try {
    await downloadToFile(url, packed, { ...options, totalBytes: archive.sizeBytes, digest: archive.digest });
    await rm(unpacked, { recursive: true, force: true });
    await mkdir(unpacked);
    await promisify(execFile)("/usr/bin/tar", ["-xjf", packed, "-C", unpacked, archive.entry]);
    const file = path.join(unpacked, archive.entry);
    const hash = createHash(item.digestAlgorithm);
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== item.digest) throw new Error("模型校验失败，下载文件已删除。");
    await rename(file, target);
    return (await stat(target)).size;
  } finally {
    await Promise.all([packed, unpacked].map((item) => rm(item, { recursive: true, force: true }).catch(() => {})));
  }
}

/** 描述用户手动选择的模型文件（models:choose-local 通道调用）。 */
export function describeLocalModel(filePath, sizeBytes = 0) {
  return describeModel(filePath, sizeBytes);
}
