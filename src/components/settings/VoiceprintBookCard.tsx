/** 声纹簿卡片：列出已学习的发言人，支持改名与忘记。 */
import { useEffect, useState } from "react";
import { FingerprintSimple } from "@phosphor-icons/react";
import { api } from "../../lib/api";
import { ConfirmDialog, useConfirmDialog } from "../ConfirmDialog";
import type { VoiceprintPerson } from "../../types";

/**
 * 声纹簿管理（本地说话人识别名单）：列出已记住的发言人，支持簿内改名与忘记。
 * 声纹向量只存在主进程数据库，这里只展示姓名与样本份数；
 * 在会议转写里给「发言人N」改名会自动从本场音频学习并加入这里。
 * 改名/忘记都只影响后续会议的自动命名，历史转写保持原样。
 */
export function VoiceprintBookCard() {
  const [people, setPeople] = useState<VoiceprintPerson[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const voiceprintConfirm = useConfirmDialog();

  const refresh = () => api.voiceprints.list()
    .then(setPeople)
    .catch(() => setPeople([]));

  useEffect(() => { void refresh(); }, []);

  const renamePerson = async (from: string, to: string) => {
    const target = to.trim();
    if (!target || target === from) { setRenaming(null); return; }
    try {
      const result = await api.voiceprints.rename(from, target);
      setMessage(`已改名为“${target}”（${result.sampleCount} 份声纹），之后会议将按新名字自动识别。`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "改名失败。");
    } finally {
      setRenaming(null);
    }
  };

  const forgetPerson = async (name: string) => {
    if (!(await voiceprintConfirm.confirm({
      title: `忘记“${name}”的声纹？`,
      body: "只删除本机保存的声纹样本，历史会议中的姓名不会改变。",
      confirmLabel: "忘记声纹"
    }))) return;
    try {
      await api.voiceprints.forget(name);
      setMessage(`已忘记“${name}”的声纹。`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "删除失败。");
    }
  };

  return (
    <section className="settings-card settings-card--stacked">
      <div className="settings-card__title">
        <FingerprintSimple size={19} />
        <div>
          <strong>声纹簿</strong>
        </div>
      </div>
      {message && <p className="settings-hint" role="status">{message}</p>}
      {people.length ? people.map((person) => (
        <div className="settings-card__action" key={person.name}>
          {renaming === person.name ? (
            <FingerprintSimple size={15} weight="fill" />
          ) : (
            <FingerprintSimple size={15} />
          )}
          {renaming === person.name ? (
            <input
              autoFocus
              className="voiceprint-rename-input"
              defaultValue={person.name}
              aria-label={`为 ${person.name} 输入新名字`}
              onKeyDown={(event) => {
                if (event.key === "Enter") void renamePerson(person.name, event.currentTarget.value);
                if (event.key === "Escape") setRenaming(null);
              }}
              onBlur={(event) => void renamePerson(person.name, event.target.value)}
            />
          ) : (
            <span className="voiceprint-person">
              <strong>{person.name}</strong>
              <small>{person.sampleCount} 份声纹样本</small>
            </span>
          )}
          <span className="voiceprint-person-actions">
            <button className="text-button" onClick={() => { setRenaming(person.name); setMessage(""); }}>改名</button>
            <button className="text-button" onClick={() => void forgetPerson(person.name)}>忘记</button>
          </span>
        </div>
      )) : (
        <p className="settings-hint">
          还没有记住任何人。在转写里给「发言人N」改名即可记住，声纹只保存在本机。
        </p>
      )}
      <ConfirmDialog open={voiceprintConfirm.open} request={voiceprintConfirm.request} onSettle={voiceprintConfirm.settle} />
    </section>
  );
}
