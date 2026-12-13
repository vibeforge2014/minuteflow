/** 本地 ASR（SenseVoice / Paraformer / Parakeet 等 sherpa-onnx 家族）模型管理。 */
import { useEffect, useState } from "react";
import { CloudArrowDown, Cpu, Info, MagnifyingGlass } from "@phosphor-icons/react";
import { api } from "../../lib/api";
import { switchTranscriptionModel } from "../../lib/transcription-presets";
import { useMeetingStore } from "../../store/meetingStore";
import {
  describeRuntimeMemory,
  formatHardwareLine,
  WHISPER_MODEL_MIN_RAM_GB,
  whisperModelFit
} from "../../lib/model-recommendation";
import type {
  DownloadableModel,
  HardwareInfo,
  LocalModelFile,
  LocalModelScanResult,
  ModelDownloadProgress,
  ModelProfile
} from "../../types";
import { localProfileName } from "./profile-catalog";
import { MODEL_GROUP_LABELS, formatBytes } from "./local-model-shared";

/** 新 ASR 家族（SenseVoice / Parakeet / Qwen3-ASR）的呈现配置：blurb、目录分组与推荐条目。 */
export const LOCAL_ASR_FAMILY_CONFIG: Record<string, {
  heading: string;
  blurb: string;
  groups: Array<DownloadableModel["group"]>;
  recommendedId: string;
  requireGpu?: boolean;
}> = {
  "sense-voice": {
    heading: "SenseVoice",
    blurb: "阿里 FunAudioLLM 的离线识别，中文与中英混合表现强、速度极快；识别完全在本机进行。",
    groups: ["sense-voice"],
    recommendedId: "sense-voice-2024-07-17-int8"
  },
  paraformer: {
    heading: "FunASR",
    blurb: "Paraformer 在本机 CPU 上识别中文和中英混合音频。",
    groups: ["paraformer"],
    recommendedId: "paraformer-zh-2023-09-14-int8"
  },
  "parakeet-tdt": {
    heading: "Parakeet",
    blurb: "NVIDIA NeMo 的离线识别，英文长会议吞吐极高；v3 覆盖 25 种欧洲语言。识别完全在本机进行。",
    groups: ["parakeet"],
    recommendedId: "parakeet-tdt-v2-en-int8"
  },
  "qwen3-asr": {
    heading: "Qwen3-ASR（实验性）",
    blurb: "通义 Qwen3-ASR 覆盖 30 种语言与 22 种中文方言，嘈杂与歌词场景表现强；实验性引擎，首次识别需加载模型（数十秒）。",
    groups: ["qwen3"],
    recommendedId: "qwen3-asr-0.6b",
    requireGpu: true
  }
};

/**
 * SenseVoice / Parakeet / Qwen3-ASR 的单例本机服务管理器（与 Whisper 的
 * LocalModelManager 平级）：目录下载（多文件 bundle，逐文件 sha256）、本机
 * bundle 扫描启用、运行时/GPU 就绪提示。模型路径与引擎写入档案即生效，
 * 没有保存底栏（本机服务即时生效语义）。
 */
export function LocalAsrModelManager({
  profile,
  onChange
}: {
  profile: ModelProfile;
  onChange(profile: ModelProfile, notice?: string): void;
}) {
  const family = LOCAL_ASR_FAMILY_CONFIG[profile.transport] ?? null;
  const [catalog, setCatalog] = useState<DownloadableModel[]>([]);
  const [scan, setScan] = useState<LocalModelScanResult | null>(null);
  const [progress, setProgress] = useState<ModelDownloadProgress | null>(null);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const loadProfiles = useMeetingStore((state) => state.loadProfiles);

  useEffect(() => {
    let active = true;
    api.models.catalog().then((items) => active && setCatalog(items)).catch(() => {});
    api.system.hardware().then((info) => active && setHardware(info)).catch(() => {});
    api.models.scanLocal().then((result) => active && setScan(result)).catch(() => {});
    const unsubscribe = api.models.onDownloadProgress((next) => setProgress(next));
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  /** 把一个本机 bundle 启用为该族的 stt 档案（模型路径指向 bundle 目录，即存即生效）。 */
  const applyBundle = async (bundle: LocalModelFile, runtimes = scan?.runtimes) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const selected = switchTranscriptionModel(profile, { transport: bundle.engine, model: bundle.name }, bundle.path);
      const nextProfile: ModelProfile = {
        ...selected,
        name: localProfileName(selected),
        enabled: true
      };
      const saved = await api.models.save(nextProfile);
      const missingRuntime = runtimes && (bundle.engine === "qwen3-asr"
        ? runtimes.pythonTorchDevice !== "cuda" && runtimes.pythonTorchDevice !== "mps"
        : runtimes.onnxAsr === false);
      const notice = missingRuntime ? bundle.engine === "qwen3-asr"
        ? "运行此模型需要支持 CUDA 或 MPS 的 Python 环境。"
        : "内置识别引擎未就绪，请重新安装应用。" : undefined;
      onChange(saved, notice);
      await loadProfiles();
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : "无法启用本地模型");
    } finally {
      setBusy(false);
    }
  };

  const scanBundles = async () => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      setScan(await api.models.scanLocal());
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : "本地模型搜索失败");
    } finally {
      setBusy(false);
    }
  };

  const downloadModel = async (modelId: string) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    setProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "preparing", message: "正在准备下载…" });
    try {
      const model = await api.models.download(modelId);
      const [discovery, updatedCatalog] = await Promise.all([api.models.scanLocal(), api.models.catalog()]);
      setScan(discovery);
      setCatalog(updatedCatalog);
      if (profile.options.modelPath) setSuccess("下载完成。");
      else await applyBundle(model, discovery.runtimes);
    } catch (downloadError) {
      const message = downloadError instanceof Error ? downloadError.message : "模型下载失败";
      setProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "error", message: "准备失败，可重试。" });
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  if (!family) {
    return <section className="local-model-manager"><div className="settings-info-note"><Info size={18} /><p>该引擎暂不支持本机模型管理。</p></div></section>;
  }

  const engineBundles = (scan?.models ?? []).filter((model) => model.engine === profile.transport);
  const familyModels = catalog.filter((model) => family && family.groups.includes(model.group));
  const gpuDevice = scan?.runtimes.pythonTorchDevice;
  const gpuLine = gpuDevice === "cuda" ? "检测到 NVIDIA GPU（CUDA）"
    : gpuDevice === "mps" ? "检测到 Apple Silicon（MPS）"
    : gpuDevice === "cpu" ? "未检测到可用 GPU（当前仅 CPU，无法运行）"
    : "未检测到 Python torch 环境（安装 qwen-asr 与 torch 后可用）";
  const runtimeLabels = profile.transport === "qwen3-asr"
    ? [gpuLine]
    : [scan?.runtimes.onnxAsr === false ? "内置识别引擎未就绪（请重新安装应用）" : "内置识别引擎已就绪", scan?.runtimes.ffmpeg && "音频处理组件已就绪"].filter((label): label is string => typeof label === "string");

  const renderAsrCard = (model: DownloadableModel, recommended?: boolean) => {
    const currentProgress = progress?.modelId === model.id ? progress : null;
    const percent = currentProgress?.totalBytes
      ? Math.min(100, Math.round(currentProgress.downloadedBytes / currentProgress.totalBytes * 100))
      : 0;
    const memoryGB = hardware ? hardware.memoryBytes / 1024 ** 3 : 0;
    const fit = memoryGB > 0 ? whisperModelFit(model.id, memoryGB) : null;
    const tooHeavy = fit === "heavy";
    const minRamGB = WHISPER_MODEL_MIN_RAM_GB[model.id];
    return (
      <div className={`download-model-card ${recommended ? "download-model-card--recommended" : ""}`} key={model.id}>
        <div>
          {recommended && <em>推荐</em>}
          {tooHeavy && <em className="is-heavy">内存不足</em>}
          <strong>{model.name}</strong>
          <small>{model.description}</small>
          <span>{model.format} · {formatBytes(model.sizeBytes)} · {model.license}{model.files ? ` · ${model.files.length} 个文件` : ""}{describeRuntimeMemory(model.sizeBytes) && ` · ${describeRuntimeMemory(model.sizeBytes)}`}{tooHeavy && minRamGB ? ` · 建议 ${minRamGB}GB 内存以上` : ""}</span>
        </div>
        {model.installed && model.localPath ? (
          <button className="button button--small" disabled={busy || profile.options.modelPath === model.localPath} onClick={() => void applyBundle({ path: model.localPath!, name: model.id, format: model.format, engine: model.engine as LocalModelFile["engine"], sizeBytes: model.sizeBytes })}>
            {profile.options.modelPath === model.localPath ? "使用中" : "使用此模型"}
          </button>
        ) : (
          <button className="button button--small" disabled={busy} onClick={() => void downloadModel(model.id)}><CloudArrowDown size={15} />{currentProgress ? (currentProgress.status === "downloading" ? `${percent}%` : currentProgress.status === "verifying" ? "校验中" : currentProgress.status === "ready" ? "已就绪" : currentProgress.status === "error" ? "重试" : "准备中") : "下载"}</button>
        )}
        {currentProgress && <>
          <progress max="100" value={currentProgress.status === "ready" ? 100 : percent} aria-label={`${model.name} 下载进度`} />
          {currentProgress.message && <small>{currentProgress.message}</small>}
        </>}
      </div>
    );
  };

  return (
    <section className="local-model-manager">
      <div className="local-model-manager__heading">
        <div><strong>{family.heading}</strong></div>
        <div className="local-model-actions">
          <button className="button button--small" disabled={busy} onClick={scanBundles}><MagnifyingGlass size={15} />搜索本机</button>
        </div>
      </div>
      {error && <div className="connection-status is-error" role="alert">{error}</div>}
      {success && <div className="connection-status is-success" role="status">{success}</div>}
      <div className="settings-info-note"><Info size={18} /><p>{family.blurb}</p></div>
      {hardware && (
        <div className="device-info-line" role="note">
          <Cpu size={14} weight="duotone" />
          <span>检测到 {formatHardwareLine(hardware)}</span>
        </div>
      )}
      {runtimeLabels.length > 0 && <div className="runtime-chips">{runtimeLabels.map((label) => <span key={label}>{label}</span>)}</div>}
      {scan && (
        <div className="local-model-list local-model-list--actions">
          {engineBundles.length ? engineBundles.map((bundle) => (
            <button key={bundle.path} disabled={busy || profile.options.modelPath === bundle.path} className={profile.options.modelPath === bundle.path ? "is-selected" : ""} onClick={() => void applyBundle(bundle, scan.runtimes)}>
              <Cpu size={18} weight="duotone" />
              <span><strong>{bundle.name}</strong><small>{bundle.format} · {formatBytes(bundle.sizeBytes)}</small></span>
              <small>{profile.options.modelPath === bundle.path ? "使用中" : "使用此模型"}</small>
            </button>
          )) : <p className="local-model-empty">本机暂未找到 {family.heading} 模型；可从下方目录下载。</p>}
        </div>
      )}
      <div className="local-model-library-heading">
        <strong>推荐模型</strong>
      </div>
      {familyModels.filter((model) => model.id === family.recommendedId).map((model) => renderAsrCard(model, true))}
      {familyModels.filter((model) => model.id !== family.recommendedId).length > 0 && (
        <details className="local-model-catalog-details">
          <summary>浏览全部 {family.heading} 模型</summary>
          <div className="local-model-catalog-details__body">
            {family.groups.map((group) => (
              <div className="download-model-group" key={group}>
                <small className="download-model-group__label">{MODEL_GROUP_LABELS[group]}</small>
                {familyModels.filter((model) => model.group === group && model.id !== family.recommendedId).map((model) => renderAsrCard(model))}
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
