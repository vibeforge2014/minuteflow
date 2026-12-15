import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { DownloadedTranscriptionModel, MeetingPreferences, ModelDownloadProgress } from "../../types";

/** 会后精修使用的模型（与 electron/app/post-meeting-refine.mjs 的 REFINE_MODEL_ID 一致）。 */
const REFINE_MODEL_ID = "ggml-large-v3-turbo-q5_0";

function isRefineModel(model: DownloadedTranscriptionModel) {
  return model.engine === "whisper-cpp" && /large-v3-turbo/i.test(model.path.split(/[\\/]/).pop() ?? "");
}

/**
 * 「会后精修」设置行：已装 Whisper turbo 时是开关；未装时直接提供下载（574 MB）。
 * 下载走应用自己的模型下载器（sha256 校验），完成后行内原位变成开关。
 */
export function PostMeetingRefineRow({
  preferences,
  onChange
}: {
  preferences: MeetingPreferences;
  onChange: (preferences: MeetingPreferences) => void;
}) {
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [progress, setProgress] = useState<ModelDownloadProgress | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void api.models.downloaded()
      .then((models) => { if (active) setInstalled(models.some(isRefineModel)); })
      .catch(() => { if (active) setInstalled(false); });
    const unsubscribe = api.models.onDownloadProgress((next) => {
      if (next.modelId === REFINE_MODEL_ID) setProgress(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const download = async () => {
    setError("");
    setProgress({ modelId: REFINE_MODEL_ID, downloadedBytes: 0, totalBytes: 0, status: "preparing" });
    try {
      await api.models.download(REFINE_MODEL_ID);
      setInstalled(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "下载失败，请稍后重试。");
    } finally {
      setProgress(null);
    }
  };

  const percent = progress?.totalBytes ? Math.floor((progress.downloadedBytes / progress.totalBytes) * 100) : 0;
  const description = "录音结束后用本机 Whisper 重新转写整场，再生成纪要";

  if (installed) {
    return (
      <label>
        <span><strong>会后精修</strong><small>{description}</small></span>
        <select
          value={preferences.postMeetingRefine === false ? "off" : "on"}
          onChange={(event) => onChange({ ...preferences, postMeetingRefine: event.target.value === "on" })}
        >
          <option value="on">开启（推荐）</option>
          <option value="off">关闭</option>
        </select>
      </label>
    );
  }

  return (
    <div className="settings-card__action settings-refine-action" role="group" aria-label="会后精修">
      <span><strong>会后精修</strong><small className={error ? "is-error" : undefined}>{error || description}</small></span>
      <button
        type="button"
        className="button button--small"
        disabled={installed === null || Boolean(progress)}
        aria-label={progress ? `正在下载精修模型 ${percent}%` : "下载精修模型（574 MB）"}
        onClick={() => void download()}
      >
        {progress ? (progress.status === "downloading" ? `${percent}%` : "准备中…") : "下载模型 · 574 MB"}
      </button>
    </div>
  );
}
