import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { DownloadedTranscriptionModel, MeetingPreferences, ModelDownloadProgress } from "../../types";

/** 依赖某个本机模型的开关：各自需要哪个模型、多大、写哪个偏好项。 */
const FEATURES = {
  livePreview: {
    title: "边说边出字",
    description: "录音时用本机 Paraformer 先显示正在说的话，约 1 秒出字；定稿仍由转写模型给出",
    // 与 electron/services/live-preview.mjs 的 PREVIEW_MODEL_ID 一致。
    modelId: "paraformer-zh-2023-09-14-int8",
    modelLabel: "预览模型",
    size: "243 MB",
    matches: (model: DownloadedTranscriptionModel) => model.engine === "paraformer"
  },
  postMeetingRefine: {
    title: "会后精修",
    description: "录音结束后用本机 Whisper 重新转写整场，再生成纪要",
    // 与 electron/app/post-meeting-refine.mjs 的 REFINE_MODEL_ID 一致。
    modelId: "ggml-large-v3-turbo-q5_0",
    modelLabel: "精修模型",
    size: "574 MB",
    matches: (model: DownloadedTranscriptionModel) =>
      model.engine === "whisper-cpp" && /large-v3-turbo/i.test(model.path.split(/[\\/]/).pop() ?? "")
  }
};

/**
 * 已装所需模型时是开关；未装时直接提供下载。
 * 下载走应用自己的模型下载器（sha256 校验），完成后行内原位变成开关。
 */
export function ModelToggleRow({ feature, preferences, onChange }: {
  feature: keyof typeof FEATURES;
  preferences: MeetingPreferences;
  onChange: (preferences: MeetingPreferences) => void;
}) {
  const { title, description, modelId, modelLabel, size, matches } = FEATURES[feature];
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [progress, setProgress] = useState<ModelDownloadProgress | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void api.models.downloaded()
      .then((models) => { if (active) setInstalled(models.some(matches)); })
      .catch(() => { if (active) setInstalled(false); });
    const unsubscribe = api.models.onDownloadProgress((next) => {
      if (next.modelId === modelId) setProgress(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [matches, modelId]);

  const download = async () => {
    setError("");
    setProgress({ modelId, downloadedBytes: 0, totalBytes: 0, status: "preparing" });
    try {
      await api.models.download(modelId);
      setInstalled(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "下载失败，请稍后重试。");
    } finally {
      setProgress(null);
    }
  };

  const percent = progress?.totalBytes ? Math.floor((progress.downloadedBytes / progress.totalBytes) * 100) : 0;

  if (installed) {
    return (
      <label>
        <span><strong>{title}</strong><small>{description}</small></span>
        <select
          value={preferences[feature] === false ? "off" : "on"}
          onChange={(event) => onChange({ ...preferences, [feature]: event.target.value === "on" })}
        >
          <option value="on">开启（推荐）</option>
          <option value="off">关闭</option>
        </select>
      </label>
    );
  }

  return (
    <div className="settings-card__action settings-refine-action" role="group" aria-label={title}>
      <span><strong>{title}</strong><small className={error ? "is-error" : undefined}>{error || description}</small></span>
      <button
        type="button"
        className="button button--small"
        disabled={installed === null || Boolean(progress)}
        aria-label={progress ? `正在下载${modelLabel} ${percent}%` : `下载${modelLabel}（${size}）`}
        onClick={() => void download()}
      >
        {progress ? (progress.status === "downloading" ? `${percent}%` : "准备中…") : `下载模型 · ${size}`}
      </button>
    </div>
  );
}
