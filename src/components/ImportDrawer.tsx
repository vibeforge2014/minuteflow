import {
  ArrowClockwise, ArrowDown, ArrowUpRight, CaretDown, FileArrowUp, FileAudio,
  GearSix, Microphone, Note, PencilSimple, Plus, UsersThree, X
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { useFileDrop } from "../app/hooks/useFileDrop";
import { useEnteringItemIds } from "../hooks/useContentMotion";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useExitPresence } from "../hooks/useExitPresence";
import { formatDuration } from "../lib/format";
import { isActiveImportJob } from "../lib/import-status";
import type { ImportCandidate, ImportJob, ModelProfile } from "../types";
import { ImportProcessingMeta } from "./ImportProcessingMeta";

interface Props {
  open: boolean;
  candidates: ImportCandidate[];
  jobs: ImportJob[];
  profiles: ModelProfile[];
  transcriptionLanguage?: string;
  onClose(): void;
  onPick(): Promise<void>;
  onDrop(files: File[]): Promise<void>;
  onChange(items: ImportCandidate[]): void;
  onEnqueue(items: ImportCandidate[], options: {
    language: string;
    sttProfileId?: string;
    llmProfileId?: string;
    transcriptionTerms?: string[];
    diarizationEnabled: boolean;
    autoSummarize: boolean;
  }): Promise<boolean>;
  onRetry(id: string): void;
  onCancel(id: string): void;
  onSkipDiarization(id: string): void;
  onOpenMeeting(id: string): void;
  onConfigure(kind: "transcription"): void;
}

const LANGUAGE_LABELS: Record<string, string> = {
  auto: "自动识别", zh: "中文", en: "English", ja: "日本語", ko: "한국어", yue: "粤语"
};

const statusText: Partial<Record<ImportJob["status"], string>> = {
  queued: "等待处理", copying: "正在复制", preparing: "准备音频", transcribing: "转录中",
  diarizing: "识别发言人", summarizing: "生成纪要", waiting_for_network: "等待网络，自动续跑"
};

function resolveProfile(profiles: ModelProfile[], id: string) {
  return profiles.find((profile) => profile.id === id)
    ?? profiles.find((profile) => profile.isDefault)
    ?? profiles[0];
}

export function ImportDrawer(props: Props) {
  const [language, setLanguage] = useState("");
  const [transcriptionTerms, setTranscriptionTerms] = useState("");
  const [sttSelection, setSttSelection] = useState("");
  const [llmSelection, setLlmSelection] = useState("");
  const [diarizationEnabled, setDiarizationEnabled] = useState(true);
  const [autoSummarize, setAutoSummarize] = useState(true);
  const [readingFiles, setReadingFiles] = useState(false);
  const [enqueuing, setEnqueuing] = useState(false);
  const busy = readingFiles || enqueuing;

  const sttProfiles = props.profiles.filter((profile) => profile.kind === "stt");
  const llmProfiles = props.profiles.filter((profile) => profile.kind === "llm");
  const selectedStt = resolveProfile(sttProfiles, sttSelection);
  const selectedLlm = resolveProfile(llmProfiles, llmSelection);
  const profileLanguage = selectedStt?.options?.transcriptionLanguage;
  const inheritedLanguage = profileLanguage || props.transcriptionLanguage || "zh";
  const inheritedLanguageLabel = LANGUAGE_LABELS[inheritedLanguage] ?? inheritedLanguage;
  const fileCount = props.candidates.length;
  const hasFiles = fileCount > 0;
  const { mounted, closing } = useExitPresence(props.open, 170);
  const drawerRef = useDialogFocus<HTMLElement>(props.open, { onEscape: props.onClose });

  const currentJobs = useMemo(() => props.jobs.filter(
    (job) => isActiveImportJob(job) || job.status === "waiting_for_network"
  ), [props.jobs]);
  const queuedOrder = useMemo(() => {
    const queued = currentJobs
      .filter((job) => job.status === "queued")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    return new Map(queued.map((job, index) => [job.id, index + 1]));
  }, [currentJobs]);
  const enteringCandidates = useEnteringItemIds("import-candidates", props.candidates.map((file) => file.sourcePath));
  const enteringJobs = useEnteringItemIds("import-jobs", currentJobs.map((job) => job.id));

  const readFiles = async (read: () => Promise<void>) => {
    setReadingFiles(true);
    try {
      await read();
    } finally {
      setReadingFiles(false);
    }
  };
  const fileDrop = useFileDrop({
    blocked: () => busy,
    onDrop: (files) => void readFiles(() => props.onDrop(files))
  });

  const submit = async () => {
    setEnqueuing(true);
    try {
      const imported = await props.onEnqueue(props.candidates, {
        language,
        sttProfileId: selectedStt?.id,
        llmProfileId: selectedLlm?.id,
        transcriptionTerms: transcriptionTerms.split(/[、，,；;\n]+/).map((word) => word.trim()).filter(Boolean),
        diarizationEnabled,
        autoSummarize
      });
      if (imported) {
        setLanguage("");
        setTranscriptionTerms("");
      }
    } finally {
      setEnqueuing(false);
    }
  };

  if (!mounted) return null;

  return (
    <div className={`import-overlay${closing ? " is-closing" : ""}`}>
      <div className="import-scrim" aria-hidden="true" onClick={props.onClose} />
      <section ref={drawerRef} className={`import-drawer${!hasFiles && !currentJobs.length ? " import-drawer--empty" : ""}`} role="dialog" aria-modal="true" aria-labelledby="import-drawer-title">
        <header className="import-drawer__header">
          <h2 id="import-drawer-title">导入录音</h2>
          <button className="icon-button import-close" aria-label="关闭导入录音" onClick={props.onClose}><X size={18} /></button>
        </header>

        <div className="import-drawer__body">
          <section className="import-source" aria-label="录音文件">
            <div
              className={`import-drop${hasFiles ? " import-drop--compact" : ""}${fileDrop.dragActive ? " is-dragging" : ""}`}
              {...fileDrop.rootProps}
              {...fileDrop.zoneProps}
            >
              <button
                type="button"
                className="import-drop__button"
                disabled={busy}
                onClick={() => void readFiles(props.onPick)}
              >
                <span className="import-drop__icon" aria-hidden="true">
                  {fileDrop.dragActive ? <ArrowDown size={hasFiles ? 20 : 34} weight="bold" />
                    : hasFiles ? <Plus size={19} weight="bold" /> : <FileAudio size={35} weight="duotone" />}
                </span>
                <span className="import-drop__label">
                  <strong>{readingFiles ? "读取录音…" : fileDrop.dragActive ? "松开以添加录音" : hasFiles ? "添加录音" : "选择录音文件"}</strong>
                  <span>{hasFiles ? "也可以拖到这里" : "或拖放 MP3、M4A、WAV、MP4 等文件"}</span>
                </span>
              </button>
            </div>

            {hasFiles && (
              <ul className="import-files">
                {props.candidates.map((file, index) => (
                  <li className={`import-file ${enteringCandidates.has(file.sourcePath) ? "content-motion-enter" : ""}`} key={`${file.sourcePath}-${index}`}>
                    <span className="import-file__icon" aria-hidden="true"><FileAudio size={21} weight="duotone" /></span>
                    <div className="import-file__body">
                      <label className="import-file__title">
                        <input
                          aria-label={`${file.name} 的会议标题`}
                          placeholder="会议标题"
                          value={file.title}
                          disabled={enqueuing}
                          onChange={(event) => props.onChange(props.candidates.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, title: event.target.value } : item
                          ))}
                        />
                        <PencilSimple size={13} aria-hidden="true" />
                      </label>
                      <p title={file.name}>{file.name}</p>
                    </div>
                    <span className="import-file__meta">{file.durationMs ? formatDuration(file.durationMs / 1000) : formatBytes(file.sizeBytes)}</span>
                    <button className="icon-button import-file__remove" disabled={enqueuing} aria-label={`移除 ${file.name}`} onClick={() => props.onChange(props.candidates.filter((_, itemIndex) => itemIndex !== index))}><X size={15} /></button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {hasFiles && (
            <section className="import-options content-motion-enter" aria-labelledby="import-options-title">
              <h3 id="import-options-title">处理选项</h3>
              <fieldset className="import-settings" disabled={enqueuing}>
                <label>
                  <span>转录模型</span>
                  <span className="import-select"><select value={selectedStt?.id ?? ""} onChange={(event) => setSttSelection(event.target.value)}>
                    {sttProfiles.length === 0 && <option value="">稍后配置</option>}
                    {sttProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
                  </select><CaretDown size={13} aria-hidden="true" /></span>
                </label>
                <label>
                  <span>总结模型</span>
                  <span className="import-select"><select value={selectedLlm?.id ?? ""} onChange={(event) => setLlmSelection(event.target.value)}>
                    {llmProfiles.length === 0 && <option value="">稍后配置</option>}
                    {llmProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
                  </select><CaretDown size={13} aria-hidden="true" /></span>
                </label>
                <label>
                  <span>转录语言</span>
                  <span className="import-select"><select value={language} onChange={(event) => setLanguage(event.target.value)}>
                    <option value="">沿用{profileLanguage ? "档案" : "默认设置"}（{inheritedLanguageLabel}）</option>
                    <option value="auto">自动识别</option><option value="zh">中文</option><option value="en">English</option>
                  </select><CaretDown size={13} aria-hidden="true" /></span>
                </label>
                <label>
                  <span>本次术语</span>
                  <input value={transcriptionTerms} maxLength={180} onChange={(event) => setTranscriptionTerms(event.target.value)} placeholder="例如 项目名、人名" />
                </label>
                <div className="import-toggles">
                  <label className="import-switch"><UsersThree size={18} aria-hidden="true" /><span>识别不同发言人</span><input type="checkbox" role="switch" checked={diarizationEnabled} onChange={(event) => setDiarizationEnabled(event.target.checked)} /></label>
                  <label className="import-switch"><Note size={18} aria-hidden="true" /><span>转录后自动生成纪要</span><input type="checkbox" role="switch" checked={autoSummarize} onChange={(event) => setAutoSummarize(event.target.checked)} /></label>
                </div>
              </fieldset>
              {!selectedStt && (
                <button className="import-model-hint" onClick={() => props.onConfigure("transcription")} disabled={enqueuing}>
                  <GearSix size={17} aria-hidden="true" />
                  <span><strong>配置转录模型</strong><small>也可先归档，配置后继续处理</small></span>
                  <ArrowUpRight size={14} aria-hidden="true" />
                </button>
              )}
            </section>
          )}

          {currentJobs.length > 0 && (
            <section className="import-queue" aria-labelledby="import-queue-title">
              <h3 id="import-queue-title">后台处理</h3>
              {currentJobs.map((job) => (
                <article className={`import-job ${enteringJobs.has(job.id) ? "content-motion-enter" : ""}`} key={job.id}>
                  <span className="import-job__state content-status-enter" key={job.status}><Microphone size={14} aria-hidden="true" />{statusText[job.status]}</span>
                  <h4>
                    {job.meetingId ? <button className="import-job__link" onClick={() => props.onOpenMeeting(job.meetingId)}><span>{job.title}</span><ArrowUpRight size={14} aria-hidden="true" /></button> : job.title}
                  </h4>
                  <ImportProcessingMeta job={job} compact showDetail={!job.error} queuePosition={queuedOrder.get(job.id)} />
                  {job.error && <p className="import-job__error">{job.error}</p>}
                  <div className="import-job__actions">
                    {job.status === "waiting_for_network" && <button onClick={() => props.onRetry(job.id)}><ArrowClockwise size={14} aria-hidden="true" />立即重试</button>}
                    {job.status === "diarizing" && <button onClick={() => props.onSkipDiarization(job.id)}>跳过识别</button>}
                    <button onClick={() => props.onCancel(job.id)}>暂停</button>
                  </div>
                </article>
              ))}
            </section>
          )}
        </div>

        {hasFiles && (
          <footer className="import-drawer__footer">
            <div className="import-footer__summary"><strong>{fileCount} 个录音文件</strong><span>{selectedStt ? "归档后在后台处理" : "先归档，等待配置转录"}</span></div>
            <button className="button button--primary import-submit" disabled={busy} onClick={() => void submit()}>
              <FileArrowUp size={18} aria-hidden="true" />{enqueuing ? "正在导入…" : "确认导入"}
            </button>
          </footer>
        )}
      </section>
    </div>
  );
}

function formatBytes(value: number) {
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
