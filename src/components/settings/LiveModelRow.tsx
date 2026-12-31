import { useState } from "react";
import { fasterLiveModel } from "../../lib/model-recommendation";
import { api } from "../../lib/api";
import { summaryProfileDisplayName } from "../../lib/profile-configuration";
import type { MeetingPreferences, ModelProfile } from "../../types";

const ADD_SUGGESTED = "add-suggested";

/**
 * 「会上用的模型」设置行：录音中的滚动纪要和问答可以用更快的型号，会后终稿不受影响。
 * 同一家有更快的型号时直接列在选项里，选中即按现有服务的地址和密钥新增一份配置。
 */
export function LiveModelRow({ profiles, preferences, onChange, onProfileAdded }: {
  profiles: ModelProfile[];
  preferences: MeetingPreferences;
  onChange(preferences: MeetingPreferences): Promise<void> | void;
  onProfileAdded(): Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const candidates = profiles.filter((profile) => profile.kind === "llm" && profile.transport !== "local-summary");
  const base = candidates.find((profile) => profile.isDefault) ?? candidates[0];
  const faster = fasterLiveModel(base);
  const suggestion = faster && !candidates.some((profile) => profile.baseUrl === base?.baseUrl && profile.model === faster.model) ? faster : null;
  if (!base || (candidates.length < 2 && !suggestion)) return null;
  const selected = candidates.some((profile) => profile.id === preferences.liveProfileId) ? preferences.liveProfileId : "";

  const select = async (value: string) => {
    setError("");
    if (value !== ADD_SUGGESTED) {
      await onChange({ ...preferences, liveProfileId: value });
      return;
    }
    if (!suggestion) return;
    setAdding(true);
    try {
      // 视觉纪要的验证只对原来的型号有效，不带过来。
      const { visualSummaryEnabled: _enabled, visualSummaryVerifiedAt: _at, visualSummaryVerifiedFingerprint: _fingerprint, ...options } = base.options ?? {};
      const saved = await api.models.save({ ...base, id: "", name: suggestion.label, model: suggestion.model, isDefault: false, options });
      await onProfileAdded();
      await onChange({ ...preferences, liveProfileId: saved.id });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "没能添加这个模型，请稍后重试。");
    } finally {
      setAdding(false);
    }
  };

  return (
    <label>
      <span><strong>会上用的模型</strong><small className={error ? "is-error" : undefined}>{error || "录音中的实时总结和问答；会后终稿仍用总结模型"}</small></span>
      <select aria-label="会上用的模型" value={selected} disabled={adding} onChange={(event) => void select(event.target.value)}>
        <option value="">与总结模型相同</option>
        {suggestion && <option value={ADD_SUGGESTED}>{suggestion.label}（更快更省）</option>}
        {candidates.map((profile) => <option key={profile.id} value={profile.id}>{summaryProfileDisplayName(profile)}</option>)}
      </select>
    </label>
  );
}
