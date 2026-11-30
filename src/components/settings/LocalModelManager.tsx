/** 本地 Whisper 模型：推荐模型、下载/导入/删除与当前配置卡片。 */
import {
  transcriptionComputeMode,
  transcriptionGpuBackend,
  type TranscriptionComputeMode
} from "../../../shared/transcription-options.mjs";
import { useEffect, useState } from "react";
import { CaretDown, CloudArrowDown, Cpu, FolderOpen, MagnifyingGlass } from "@phosphor-icons/react";
import { api } from "../../lib/api";
import { LOCAL_ASR_SETUP_MODELS } from "../../lib/local-asr-setup";
import { switchTranscriptionModel } from "../../lib/transcription-presets";
import { useMeetingStore } from "../../store/meetingStore";
import {
  describeRuntimeMemory,
  formatHardwareLine,
  recommendWhisperModelId,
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
import { isLocalWhisperTransport, whisperModelLabel, localProfileName } from "./profile-catalog";
import { MODEL_GROUP_LABELS, formatBytes } from "./local-model-shared";

/** 默认只呈现三个可理解的性能档位；完整官方目录仍保留在高级展开区。 */
export type RecommendedLocalModel = { id: string; badge: string };

export const RECOMMENDED_LOCAL_MODELS: readonly RecommendedLocalModel[] = [
  { id: "ggml-base", badge: "轻量入门" },
  { id: "ggml-small", badge: "日常推荐" },
  { id: "ggml-large-v3-turbo-q5_0", badge: "准确优先" }
];

export function LocalModelConfiguration({
  profile,
  hardware,
  disabled,
  testing,
  onTest,
  onManage,
  onUse,
  onComputeModeChange
}: {
  profile: ModelProfile;
  hardware: HardwareInfo | null;
  disabled: boolean;
  testing: boolean;
  onTest(): void;
  onManage(): void;
  onUse?(): void;
  onComputeModeChange(mode: TranscriptionComputeMode): void;
}) {
  const whisper = isLocalWhisperTransport(profile.transport);
  const modelName = whisper
    ? whisperModelLabel(profile.model)
    : LOCAL_ASR_SETUP_MODELS.find((model) => model.id === profile.model)?.name ?? profile.model;
  const gpuBackend = transcriptionGpuBackend(profile, hardware?.platform ?? api.system.platform, hardware?.arch);
  const gpuLabels = {
    metal: "GPU（Metal）",
    vulkan: "GPU（Vulkan）",
    cuda: "GPU（NVIDIA CUDA）",
    external: "GPU（外部 Whisper）"
  };
  const gpuHints = {
    vulkan: "需要支持 Vulkan 的显卡驱动。自动模式使用 CPU。",
    cuda: "需要 NVIDIA 显卡和支持 CUDA 的 Python 环境。",
    external: "需要支持 GPU 的 whisper.cpp 构建。"
  };
  return (
    <section className="local-model-config" aria-label="模型配置">
      <div className="local-model-config__current">
        <div>
          <span>当前模型</span>
          <strong>{modelName || profile.name}</strong>
        </div>
        <div className="local-model-config__actions">
          <button type="button" className="button button--small" disabled={disabled} onClick={onTest}>{testing ? "正在检查…" : "检查模型"}</button>
          <button type="button" className="button button--small local-model-config__manage" disabled={disabled} onClick={onManage}>管理模型</button>
          {onUse && <button type="button" className="button button--small button--primary" disabled={disabled} onClick={onUse}>使用此模型</button>}
        </div>
      </div>
      {whisper ? (
        <label className="transcription-option">
          <span>推理设备{gpuBackend && gpuBackend !== "metal" && <small>{gpuHints[gpuBackend]}</small>}</span>
          <select
            aria-label="推理设备"
            value={transcriptionComputeMode(profile.options.computeMode)}
            disabled={disabled}
            onChange={(event) => onComputeModeChange(transcriptionComputeMode(event.target.value))}
          >
            <option value="auto">自动（引擎默认）</option>
            <option value="cpu">CPU</option>
            <option value="gpu" disabled={!gpuBackend}>{gpuBackend ? gpuLabels[gpuBackend] : "GPU（当前引擎或设备不支持）"}</option>
          </select>
        </label>
      ) : (
        <div className="transcription-option local-model-config__device">
          <span>推理设备</span>
          <span>{profile.transport === "qwen3-asr" ? "GPU（CUDA / Apple Silicon MPS）" : "CPU"}</span>
        </div>
      )}
    </section>
  );
}

/** Whisper 模型目录。浏览和下载不切换已经配置的模型。 */
export function LocalModelManager({
  profile,
  onChange,
  useAsDefault = false,
  onBusyChange
}: {
  profile: ModelProfile;
  onChange(profile: ModelProfile): void;
  useAsDefault?: boolean;
  onBusyChange?(busy: boolean): void;
}) {
  /** 可下载模型目录（主进程 catalog 通道）。 */
  const [catalog, setCatalog] = useState<DownloadableModel[]>([]);
  /** 本机扫描结果（发现的模型 + 可用运行时）。 */
  const [scan, setScan] = useState<LocalModelScanResult | null>(null);
  /** 订阅到的下载进度事件。 */
  const [progress, setProgress] = useState<ModelDownloadProgress | null>(null);
  /** 自定义直链输入框内容。 */
  const [customUrl, setCustomUrl] = useState("");
  const [downloadedFromLink, setDownloadedFromLink] = useState<LocalModelFile | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const loadProfiles = useMeetingStore((state) => state.loadProfiles);
  const preferences = useMeetingStore((state) => state.preferences);
  const updatePreferences = useMeetingStore((state) => state.updatePreferences);
  /** 本机芯片/内存：目录里的推荐徽标与「内存不足」提示都按它计算。 */
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const discoveredWhisper = scan?.models.filter((model) => isLocalWhisperTransport(model.engine)) ?? [];
  const whisperCatalog = catalog.filter((model) => isLocalWhisperTransport(model.engine));

  // 挂载时拉取目录并订阅主进程的下载进度推送。
  useEffect(() => {
    let active = true;
    api.models.catalog().then((items) => active && setCatalog(items)).catch(() => {});
    api.system.hardware().then((info) => active && setHardware(info)).catch(() => {});
    const unsubscribe = api.models.onDownloadProgress((next) => setProgress(next));
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  /** 把一个本地模型文件启用为 stt 档案：按文件类型自动切换 transport（whisper-cpp/python 等）。 */
  const applyModel = async (model: LocalModelFile) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const selectedModelName = model.name.replace(/\.(?:pt|bin|gguf)$/i, "");
      const selected = switchTranscriptionModel(profile, { transport: model.engine, model: selectedModelName }, model.path);
      const nextProfile: ModelProfile = {
        ...selected,
        name: localProfileName(selected),
        enabled: true,
        isDefault: useAsDefault || selected.isDefault
      };
      if (profile.options.computeMode === "gpu" && hardware
        && !transcriptionGpuBackend(nextProfile, hardware.platform, hardware.arch)) {
        nextProfile.options.computeMode = "auto";
      }
      const saved = await api.models.save(nextProfile);
      await loadProfiles();
      onChange(saved);
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : "无法启用本地模型");
    } finally {
      setBusy(false);
    }
  };

  /** 搜索只列结果；选中某个文件后才替换当前模型。 */
  const scanModels = async () => {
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

  /** 手动选择模型文件（高级兜底，仍是文件选择器而非手填路径）。 */
  const chooseModel = async () => {
    setBusy(true);
    setError(null);
    try {
      const model = await api.models.chooseLocal();
      if (model) await applyModel(model);
    } catch (chooseError) {
      setError(chooseError instanceof Error ? chooseError.message : "无法打开模型文件");
    } finally {
      setBusy(false);
    }
  };

  /** 首次下载后直接完成配置；已有模型时，安装与切换是两个操作。 */
  const downloadModel = async (modelId: string) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    setProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "preparing", message: "正在准备转写组件…" });
    try {
      const model = await api.models.download(modelId);
      if (!profile.options.modelPath) {
        await applyModel(model);
        return;
      }
      setCatalog(await api.models.catalog());
      setSuccess("下载完成。");
    } catch (downloadError) {
      const message = downloadError instanceof Error ? downloadError.message : "模型下载失败";
      setProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "error", message: "准备失败，可重试。" });
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 从自定义直链下载模型（目录之外的兜底入口）：主进程校验扩展名后下载，
   * 无官方摘要故不做完整性校验；已有模型时提供单独的启用动作。
   */
  const downloadFromLink = async () => {
    const url = customUrl.trim();
    if (!url) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    setProgress(null);
    try {
      const model = await api.models.downloadFromUrl(url);
      if (!profile.options.modelPath) {
        await applyModel(model);
        return;
      }
      setDownloadedFromLink(model);
      setCustomUrl("");
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : "模型下载失败");
    } finally {
      setBusy(false);
    }
  };

  // 运行时就绪徽标文案（托管 whisper / 兼容 whisper.cpp / Python / CT2 / MLX / FFmpeg）。
  const runtimeLabels: string[] = scan
    ? [
        scan.runtimes.managedWhisper && "本地转写组件已就绪",
        !scan.runtimes.managedWhisper && scan.runtimes.whisperCpp && "兼容转写组件已就绪",
        scan.runtimes.python && "兼容模型运行环境已就绪",
        scan.runtimes.fasterWhisper && "faster-whisper 已就绪",
        scan.runtimes.mlxWhisper && "mlx-whisper 已就绪",
        scan.runtimes.ffmpeg && "音频处理组件已就绪"
      ].filter((label): label is string => typeof label === "string")
    : [];

  const renderDownloadModelCard = (model: DownloadableModel, recommendation?: typeof RECOMMENDED_LOCAL_MODELS[number]) => {
    const currentProgress = progress?.modelId === model.id ? progress : null;
    const percent = currentProgress?.totalBytes
      ? Math.min(100, Math.round(currentProgress.downloadedBytes / currentProgress.totalBytes * 100))
      : 0;
    // 设备感知：与这台机器内存匹配的模型标「按你的设备推荐」，超出档位的提示内存不足。
    const memoryGB = hardware ? hardware.memoryBytes / 1024 ** 3 : 0;
    const fit = memoryGB > 0 ? whisperModelFit(model.id, memoryGB) : null;
    const deviceBest = fit === "best";
    const tooHeavy = fit === "heavy";
    const minRamGB = WHISPER_MODEL_MIN_RAM_GB[model.id];
    const badge = deviceBest ? "按你的设备推荐" : recommendation?.badge;
    const guidance = model.description;
    return (
      <div className={`download-model-card ${recommendation || deviceBest ? "download-model-card--recommended" : ""}`} key={model.id}>
        <div>
          {badge && <em className={deviceBest ? "is-device" : undefined}>{badge}</em>}
          {tooHeavy && <em className="is-heavy">内存不足</em>}
          <strong>{model.name}</strong>
          <small>{guidance}</small>
          <span>{model.format} · {formatBytes(model.sizeBytes)} · {model.license}{describeRuntimeMemory(model.sizeBytes) && ` · ${describeRuntimeMemory(model.sizeBytes)}`}{tooHeavy && minRamGB ? ` · 建议 ${minRamGB}GB 内存以上` : ""}</span>
        </div>
        {model.installed && model.localPath ? (
          <button className="button button--small" disabled={busy || profile.options.modelPath === model.localPath} onClick={() => void applyModel({
            path: model.localPath!, name: model.fileName ?? model.id, format: model.format,
            engine: model.engine as LocalModelFile["engine"], sizeBytes: model.sizeBytes
          })}>{profile.options.modelPath === model.localPath ? "使用中" : "使用此模型"}</button>
        ) : (
          <button className="button button--small" disabled={busy} onClick={() => downloadModel(model.id)}><CloudArrowDown size={15} />{currentProgress ? (currentProgress.status === "downloading" ? `${percent}%` : currentProgress.status === "verifying" ? "校验中" : currentProgress.status === "ready" ? "已就绪" : currentProgress.status === "error" ? "重试" : "准备中") : "下载"}</button>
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
        <div><strong>本机模型</strong></div>
        <div className="local-model-actions">
          <button className="button button--small" disabled={busy} onClick={scanModels}><MagnifyingGlass size={15} />搜索本机</button>
          <button className="button button--small" disabled={busy} onClick={chooseModel}><FolderOpen size={15} />选择文件</button>
        </div>
      </div>
      {error && <div className="connection-status is-error" role="alert">{error}</div>}
      {success && <div className="connection-status is-success" role="status">{success}</div>}
      {hardware && (
        <div className="device-info-line" role="note">
          <Cpu size={14} weight="duotone" />
          <span>检测到 {formatHardwareLine(hardware)}</span>
        </div>
      )}
      {runtimeLabels.length > 0 && <div className="runtime-chips">{runtimeLabels.map((label) => <span key={label}>{label}</span>)}</div>}
      {scan && (
        <div className="local-model-list local-model-list--actions">
          {discoveredWhisper.length ? discoveredWhisper.map((model) => (
            <button key={model.path} disabled={busy || profile.options.modelPath === model.path} className={profile.options.modelPath === model.path ? "is-selected" : ""} onClick={() => void applyModel(model)}>
              <Cpu size={18} weight="duotone" />
              <span><strong>{model.name}</strong><small>{model.format} · {formatBytes(model.sizeBytes)}</small></span>
              <small>{profile.options.modelPath === model.path ? "使用中" : "使用此模型"}</small>
            </button>
          )) : <p className="local-model-empty">本机暂未找到模型。</p>}
        </div>
      )}
      <div className="local-model-library-heading">
        <strong>推荐模型</strong>
      </div>
      <div className="recommended-model-list">
        {(() => {
          // 首屏三档随设备微调：本机内存的最优款不在固定三档时顶替「准确优先」位，
          // 保证「按你的设备推荐」在默认视图就可见，而不是藏在全部模型展开区里。
          const memoryGB = hardware ? hardware.memoryBytes / 1024 ** 3 : 0;
          const deviceBestId = memoryGB > 0 ? recommendWhisperModelId(memoryGB) : null;
          const featured = !deviceBestId || RECOMMENDED_LOCAL_MODELS.some((item) => item.id === deviceBestId)
            ? RECOMMENDED_LOCAL_MODELS
            : [
                RECOMMENDED_LOCAL_MODELS[0],
                RECOMMENDED_LOCAL_MODELS[1],
                { id: deviceBestId, badge: "按你的设备推荐" }
              ];
          return featured.map((recommendation) => {
            const model = whisperCatalog.find((item) => item.id === recommendation.id);
            return model ? renderDownloadModelCard(model, recommendation) : null;
          });
        })()}
      </div>
      <details className="local-model-catalog-details">
        <summary>
          <span><strong>浏览全部模型与下载选项</strong></span>
          <CaretDown size={16} />
        </summary>
        <div className="local-model-catalog-details__body">
          <div className="download-source-row">
            <label>
              <span><strong>下载源</strong></span>
              <select
                value={preferences.modelDownloadSourceKind}
                onChange={(event) => updatePreferences({ ...preferences, modelDownloadSourceKind: event.target.value as "official" | "mirror" | "custom" })}
              >
                <option value="official">Hugging Face 官方</option>
                <option value="mirror">hf-mirror.com（国内镜像）</option>
                <option value="custom">自定义源…</option>
              </select>
            </label>
            {preferences.modelDownloadSourceKind === "custom" && (
              <label>
                <span><strong>自定义源地址</strong><small>需与 HuggingFace 下载地址格式兼容，或提供含 {("{fileName}")} 占位符的链接模板</small></span>
                <input
                  value={preferences.modelDownloadCustomBase}
                  onChange={(event) => updatePreferences({ ...preferences, modelDownloadCustomBase: event.target.value })}
                  placeholder="https://hf.example.com 或 https://example.com/models/{fileName}"
                  spellCheck={false}
                />
              </label>
            )}
          </div>
          <div className="download-model-list">
            {(Object.keys(MODEL_GROUP_LABELS) as Array<DownloadableModel["group"]>).map((group) => {
              const models = whisperCatalog.filter((model) => model.group === group);
              return models.length > 0 && <div className="download-model-group" key={group}>
                <small className="download-model-group__label">{MODEL_GROUP_LABELS[group]}</small>
                {models.map((model) => renderDownloadModelCard(model))}
              </div>;
            })}
          </div>
          <div className="download-url-row">
            <div className="download-url-row__heading">
              <strong>从链接下载</strong>
              <small>支持 .bin / .gguf / .pt；直链不校验完整性，请只用信任来源。</small>
            </div>
            {downloadedFromLink && (
              <div className="download-url-row__controls">
                <strong>{downloadedFromLink.name}</strong>
                <button type="button" className="button button--small" disabled={busy || profile.options.modelPath === downloadedFromLink.path} onClick={() => void applyModel(downloadedFromLink)}>
                  {profile.options.modelPath === downloadedFromLink.path ? "使用中" : "使用此模型"}
                </button>
              </div>
            )}
            <div className="download-url-row__controls">
              <input
                value={customUrl}
                onChange={(event) => setCustomUrl(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !busy && customUrl.trim()) void downloadFromLink(); }}
                placeholder="https://example.com/ggml-base.bin"
                spellCheck={false}
                disabled={busy}
              />
              <button className="button button--small" disabled={busy || !customUrl.trim()} onClick={() => void downloadFromLink()}><CloudArrowDown size={15} />下载</button>
            </div>
            {(() => {
              const customProgress = progress?.modelId.startsWith("custom:") ? progress : null;
              if (!customProgress) return null;
              const percent = customProgress.totalBytes
                ? Math.min(100, Math.round(customProgress.downloadedBytes / customProgress.totalBytes * 100))
                : 0;
              return <>
                <progress max="100" value={customProgress.status === "ready" ? 100 : percent} aria-label="自定义链接下载进度" />
                {customProgress.message && <small>{customProgress.message}</small>}
              </>;
            })()}
          </div>
        </div>
      </details>
    </section>
  );
}
