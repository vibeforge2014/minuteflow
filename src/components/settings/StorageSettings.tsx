/**
 * 设置 → 存储空间：首页是容量条 + 类别列表，点类别下钻到明细（录音按会议、模型、最近删除）。
 * 统计全部在主进程异步完成；清理后先在本地抹掉对应占用（容量条随之收缩），再静默重新统计。
 * 录音、会议目录与模型都移到系统废纸篓；只有「永久删除会议」与 Ollama 模型不可恢复，确认框写明后果。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  Broom,
  CaretRight,
  CheckSquare,
  Cube,
  Presentation,
  Square,
  TextAlignLeft,
  Trash,
  Waveform
} from "@phosphor-icons/react";
import type { ConfirmRequest } from "../ConfirmDialog";
import { api } from "../../lib/api";
import { useListFlip } from "../../hooks/useLibraryMotion";
import { useMeetingStore } from "../../store/meetingStore";
import {
  applyCleanup,
  deletedMeetings,
  formatStorageBytes,
  meetingsWithAudio,
  storageBarSegments,
  storageCategories,
  type StorageCategoryKey
} from "../../lib/storage-usage";
import type { StorageModelUsage, StorageOllamaModel, StorageReport } from "../../types";
import "./storage-settings.css";

export type StorageView = "overview" | "recordings" | "models" | "deleted";

export const STORAGE_VIEW_TITLES: Record<Exclude<StorageView, "overview">, string> = {
  recordings: "录音",
  models: "模型",
  deleted: "最近删除"
};

const trashName = api.system.platform === "win32" ? "回收站" : "废纸篓";
const byteBase = api.system.platform === "win32" ? 1024 : 1000;
const bytes = (value: number) => formatStorageBytes(value, byteBase);
const dateLabel = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("zh-CN", { year: "numeric", month: "short", day: "numeric" });
};
const errorText = (reason: unknown, fallback: string) => (reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : fallback);

const CATEGORY_ICONS: Record<StorageCategoryKey, typeof Waveform> = {
  recordings: Waveform,
  screens: Presentation,
  models: Cube,
  deleted: Trash,
  text: TextAlignLeft,
  cache: Broom
};
const DRILLABLE: Partial<Record<StorageCategoryKey, Exclude<StorageView, "overview">>> = {
  recordings: "recordings",
  models: "models",
  deleted: "deleted"
};

type Notice = { tone: "success" | "error"; text: string };

export function StorageSettings({ view, direction, onNavigate, confirm }: {
  view: StorageView;
  /** 下钻 / 返回方向，驱动与其他设置页一致的空间过渡。 */
  direction: "push" | "pop" | "idle";
  onNavigate(view: StorageView): void;
  confirm(request: ConfirmRequest): Promise<boolean>;
}) {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const next = await api.storage.usage();
      if (request === requestRef.current) setReport(next);
    } catch (reason) {
      if (request === requestRef.current) setNotice({ tone: "error", text: errorText(reason, "无法读取存储空间。") });
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 换页即清掉上一页的结果提示，避免它出现在不相关的页面上。
  useEffect(() => { setNotice(null); }, [view]);

  /** 执行一次清理：确认 → 调用 → 本地抹掉 → 提示 → 静默重新统计。 */
  const run = async (request: ConfirmRequest, action: () => Promise<{ freedBytes: number }>, change: Parameters<typeof applyCleanup>[1], message: (freed: number) => string) => {
    if (pending || !(await confirm(request))) return false;
    setPending(true);
    setNotice(null);
    try {
      const result = await action();
      setReport((current) => (current ? applyCleanup(current, change) : current));
      setNotice({ tone: "success", text: message(result.freedBytes) });
      void load();
      return true;
    } catch (reason) {
      setNotice({ tone: "error", text: errorText(reason, "清理失败。") });
      void load();
      return false;
    } finally {
      setPending(false);
    }
  };
  const movedToTrash = (freed: number) => `已移到${trashName}（${bytes(freed)}），清倒${trashName}后释放空间。`;

  const clearCache = () => {
    if (!report) return;
    const total = report.cache.parts.reduce((sum, part) => sum + part.sizeBytes, 0);
    const orphanBytes = report.cache.parts.find((part) => part.key === "orphans")?.sizeBytes ?? 0;
    void run(
      {
        title: `清理 ${bytes(total)} 缓存与日志？`,
        body: `将删除临时文件、已安装的更新包、运行日志和网页缓存${orphanBytes ? `，并把 ${bytes(orphanBytes)} 不属于任何会议的残留录音移到${trashName}` : ""}。会议库里的会议、录音与模型不受影响。`,
        confirmLabel: "清理"
      },
      () => api.storage.clearCache(),
      { kind: "cache" },
      (freed) => `已释放 ${bytes(freed)}。`
    );
  };

  const body = !report
    ? <StorageSkeleton />
    : view === "recordings" ? <RecordingsView report={report} pending={pending} run={run} movedToTrash={movedToTrash} />
    : view === "deleted" ? <DeletedView report={report} pending={pending} run={run} movedToTrash={movedToTrash} onRestored={async (id) => {
      setReport((current) => (current ? applyCleanup(current, { kind: "restore", meetingId: id }) : current));
      await useMeetingStore.getState().refreshMeetings().catch(() => {});
      setNotice({ tone: "success", text: "已恢复到会议库。" });
    }} onError={(text) => setNotice({ tone: "error", text })} />
    : view === "models" ? <ModelsView report={report} pending={pending} run={run} movedToTrash={movedToTrash} />
    : <Overview report={report} loading={loading} pending={pending} onOpen={onNavigate} onClearCache={clearCache} onRefresh={() => { setNotice(null); void load(); }} />;

  return (
    <div key={view} className="storage-space" data-drill-dir={direction}>
      <div className="storage-space__notice" aria-live="polite">
        {notice && <div className={`connection-status ${notice.tone === "error" ? "is-error" : "is-success"}`} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</div>}
      </div>
      {body}
    </div>
  );
}

type Runner = (request: ConfirmRequest, action: () => Promise<{ freedBytes: number }>, change: Parameters<typeof applyCleanup>[1], message: (freed: number) => string) => Promise<boolean>;

function StorageSkeleton() {
  return (
    <div className="storage-skeleton" role="status" aria-label="正在计算存储空间">
      <span className="storage-skeleton__total" />
      <span className="storage-skeleton__bar" />
      <span className="storage-skeleton__rows" />
    </div>
  );
}

function Overview({ report, loading, pending, onOpen, onClearCache, onRefresh }: {
  report: StorageReport;
  loading: boolean;
  pending: boolean;
  onOpen(view: StorageView): void;
  onClearCache(): void;
  onRefresh(): void;
}) {
  const categories = useMemo(() => storageCategories(report), [report]);
  const segments = useMemo(() => storageBarSegments(categories), [categories]);
  const total = categories.reduce((sum, item) => sum + item.bytes, 0);
  const deletedCount = deletedMeetings(report).length;
  const cacheBytes = categories.find((item) => item.key === "cache")?.bytes ?? 0;

  return (
    <>
      <section className="storage-summary" aria-busy={loading}>
        <div className="storage-summary__head">
          <p><span>已用</span><strong>{bytes(total)}</strong></p>
          <button type="button" className={`icon-button storage-summary__refresh${loading ? " is-spinning" : ""}`} onClick={onRefresh} disabled={loading || pending} aria-label="重新计算">
            <ArrowClockwise size={16} />
          </button>
        </div>
        <div
          className="storage-bar"
          role="img"
          aria-label={categories.filter((item) => item.bytes > 0).map((item) => `${item.label} ${bytes(item.bytes)}`).join("，") || "暂无占用"}
        >
          {segments.filter((segment) => segment.percent > 0).map((segment) => (
            <span key={segment.key} className={`storage-bar__segment is-${segment.key}`} style={{ flexBasis: `${segment.percent}%` }} />
          ))}
        </div>
      </section>
      <ul className="storage-categories">
        {categories.map((category) => {
          const Icon = CATEGORY_ICONS[category.key];
          const target = DRILLABLE[category.key];
          const drillable = Boolean(target) && (category.key !== "deleted" || deletedCount > 0);
          const content = (
            <>
              <span className={`storage-categories__icon is-${category.key}`} aria-hidden="true"><Icon size={16} weight="fill" /></span>
              <span className="storage-categories__label">{category.label}</span>
              <span className="storage-categories__size">{bytes(category.bytes)}</span>
            </>
          );
          return (
            <li key={category.key}>
              {drillable && target ? (
                <button type="button" className="storage-categories__row" onClick={() => onOpen(target)} disabled={pending}>
                  {content}
                  <CaretRight size={14} className="storage-categories__caret" aria-hidden="true" />
                </button>
              ) : (
                <div className="storage-categories__row">
                  {content}
                  {category.key === "cache" && (
                    <button
                      type="button"
                      className="button button--small"
                      onClick={onClearCache}
                      disabled={pending || cacheBytes === 0 || Boolean(report.cache.blockedReason)}
                      title={report.cache.blockedReason ?? undefined}
                      aria-label={report.cache.blockedReason ? `清理缓存与日志（${report.cache.blockedReason}）` : "清理缓存与日志"}
                    >
                      清理
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RecordingsView({ report, pending, run, movedToTrash }: { report: StorageReport; pending: boolean; run: Runner; movedToTrash(freed: number): string }) {
  const [order, setOrder] = useState<"size" | "date">("size");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const meetings = useMemo(() => meetingsWithAudio(report, order), [report, order]);
  const listRef = useRef<HTMLUListElement | null>(null);
  useListFlip(listRef, `storage-recordings:${order}`);

  // 已删掉或进入处理中的会议自动移出选择。
  useEffect(() => {
    setSelected((current) => {
      const valid = new Set(meetings.filter((meeting) => !meeting.busy).map((meeting) => meeting.id));
      const next = new Set([...current].filter((id) => valid.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [meetings]);

  const selectable = meetings.filter((meeting) => !meeting.busy);
  const chosen = meetings.filter((meeting) => selected.has(meeting.id));
  const chosenBytes = chosen.reduce((sum, meeting) => sum + meeting.audioBytes, 0);
  const allSelected = selectable.length > 0 && chosen.length === selectable.length;
  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const removeSelected = async () => {
    const ids = chosen.map((meeting) => meeting.id);
    const single = chosen.length === 1 ? chosen[0] : null;
    const done = await run(
      {
        title: single ? `删除「${single.title}」的录音？` : `删除 ${chosen.length} 场会议的录音？`,
        body: `${bytes(chosenBytes)} 录音文件将移到${trashName}。逐字稿、纪要和笔记会保留，但无法再回放或重新转写。`,
        confirmLabel: "删除录音",
        destructive: true
      },
      async () => {
        let freedBytes = 0;
        for (const id of ids) freedBytes += (await api.storage.trashMeetingAudio(id)).freedBytes;
        return { freedBytes };
      },
      { kind: "meeting-audio", meetingIds: ids },
      movedToTrash
    );
    if (done) setSelected(new Set());
  };

  if (!meetings.length) return <p className="settings-empty">没有录音文件</p>;

  return (
    <div className="storage-detail">
      <div className="storage-detail__toolbar">
        <button
          type="button"
          className="storage-select-all"
          onClick={() => setSelected(allSelected ? new Set() : new Set(selectable.map((meeting) => meeting.id)))}
          disabled={pending || !selectable.length}
          aria-pressed={allSelected}
        >
          {allSelected ? <CheckSquare size={17} weight="fill" /> : <Square size={17} />}全选
        </button>
        <div className="storage-segmented" role="group" aria-label="排序">
          <button type="button" aria-pressed={order === "size"} onClick={() => setOrder("size")}>按大小</button>
          <button type="button" aria-pressed={order === "date"} onClick={() => setOrder("date")}>按日期</button>
        </div>
      </div>
      <ul ref={listRef} className="storage-list">
        {meetings.map((meeting) => {
          const isSelected = selected.has(meeting.id);
          return (
            <li key={meeting.id} data-flip-key={meeting.id}>
              <button
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                aria-label={`${meeting.title}，${meeting.busy ? "处理中" : `录音 ${bytes(meeting.audioBytes)}`}`}
                disabled={pending || meeting.busy}
                className={`storage-list__row is-selectable${isSelected ? " is-selected" : ""}${meeting.busy ? " is-busy" : ""}`}
                onClick={() => toggle(meeting.id)}
              >
                <span className="storage-list__check" aria-hidden="true">{isSelected ? <CheckSquare size={18} weight="fill" /> : <Square size={18} />}</span>
                <span className="storage-list__text">
                  <strong>{meeting.title}</strong>
                  <small>{dateLabel(meeting.scheduledAt)}</small>
                </span>
                {meeting.busy ? <span className="settings-default">处理中</span> : <span className="storage-list__size">{bytes(meeting.audioBytes)}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <div className={`storage-actionbar${chosen.length ? " is-visible" : ""}`} inert={!chosen.length}>
        <span>已选 {chosen.length} 场 · {bytes(chosenBytes)}</span>
        <button type="button" className="button button--small settings-remove-action storage-danger" disabled={pending || !chosen.length} onClick={() => void removeSelected()}>
          <Trash size={15} />{pending ? "正在删除…" : "删除录音"}
        </button>
      </div>
    </div>
  );
}

function DeletedView({ report, pending, run, movedToTrash, onRestored, onError }: {
  report: StorageReport;
  pending: boolean;
  run: Runner;
  movedToTrash(freed: number): string;
  onRestored(id: string): Promise<void>;
  onError(text: string): void;
}) {
  const meetings = useMemo(() => deletedMeetings(report).sort((left, right) => Date.parse(right.deletedAt ?? "") - Date.parse(left.deletedAt ?? "")), [report]);
  const [restoring, setRestoring] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  useListFlip(listRef, "storage-deleted");

  const purge = (ids: string[] | null) => {
    const targets = ids ? meetings.filter((meeting) => ids.includes(meeting.id)) : meetings;
    const single = targets.length === 1 ? targets[0] : null;
    const files = targets.reduce((sum, meeting) => sum + meeting.audioBytes + (meeting.pageBytes ?? 0), 0);
    void run(
      {
        title: single ? `永久删除「${single.title}」？` : `永久删除 ${targets.length} 场会议？`,
        body: `逐字稿、纪要和笔记将被永久删除，无法恢复${files ? `；${bytes(files)} 录音与画面移到${trashName}` : ""}。声纹簿里记住的说话人不受影响。`,
        confirmLabel: "永久删除",
        destructive: true
      },
      async () => {
        const result = await api.storage.purgeDeleted(ids);
        if (result.failed) onError(`${result.failed} 场会议正在处理，未能删除。`);
        return result;
      },
      { kind: "purge", meetingIds: ids },
      (freed) => (freed ? movedToTrash(freed) : "已永久删除。")
    );
  };

  const restore = async (id: string) => {
    setRestoring(id);
    try {
      await api.meetings.restore(id);
      await onRestored(id);
    } catch (reason) {
      onError(errorText(reason, "恢复失败。"));
    } finally {
      setRestoring(null);
    }
  };

  if (!meetings.length) return <p className="settings-empty">「最近删除」是空的</p>;

  return (
    <div className="storage-detail">
      <div className="storage-detail__toolbar">
        <span className="storage-detail__count">{meetings.length} 场会议</span>
        <button type="button" className="button button--small settings-remove-action storage-danger" disabled={pending} onClick={() => purge(null)}>
          <Trash size={15} />全部永久删除
        </button>
      </div>
      <ul ref={listRef} className="storage-list">
        {meetings.map((meeting) => (
          <li key={meeting.id} data-flip-key={meeting.id}>
            <div className="storage-list__row">
              <span className="storage-list__text">
                <strong>{meeting.title}</strong>
                <small>{dateLabel(meeting.scheduledAt)}{meeting.audioBytes > 0 && ` · ${bytes(meeting.audioBytes)}`}</small>
              </span>
              <span className="storage-list__actions">
                <button type="button" className="button button--secondary button--small" disabled={pending || restoring !== null || meeting.busy} onClick={() => void restore(meeting.id)}>
                  <ArrowCounterClockwise size={14} />{restoring === meeting.id ? "恢复中" : "恢复"}
                </button>
                <button type="button" className="icon-button settings-remove-action" disabled={pending || restoring !== null || meeting.busy} onClick={() => purge([meeting.id])} aria-label={`永久删除「${meeting.title}」`} title="永久删除">
                  <Trash size={16} />
                </button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function modelDetail(model: StorageModelUsage | StorageOllamaModel) {
  const parts = [bytes(model.sizeBytes)];
  if (model.usedBy.length) parts.push(`用于 ${model.usedBy.join("、")}`);
  else if ("kind" in model && model.kind === "partial") parts.push(model.downloading ? "正在下载" : "未完成的下载");
  return parts.join(" · ");
}

function ModelsView({ report, pending, run, movedToTrash }: { report: StorageReport; pending: boolean; run: Runner; movedToTrash(freed: number): string }) {
  const localRef = useRef<HTMLUListElement | null>(null);
  const ollamaRef = useRef<HTMLUListElement | null>(null);
  useListFlip(localRef, "storage-models");
  useListFlip(ollamaRef, "storage-ollama");

  const trashModel = (model: StorageModelUsage) => void run(
    {
      title: `移除「${model.name}」？`,
      body: `${bytes(model.sizeBytes)} 模型文件将移到${trashName}。需要时可以重新下载。`,
      confirmLabel: `移到${trashName}`,
      destructive: true
    },
    () => api.storage.trashModel(model.path),
    { kind: "model", path: model.path },
    movedToTrash
  );
  const deleteOllama = (model: StorageOllamaModel) => void run(
    {
      title: `从 Ollama 删除「${model.name}」？`,
      body: `将由 Ollama 永久删除并释放 ${bytes(model.sizeBytes)}，无法从${trashName}找回。其他使用这台 Ollama 的应用也将无法使用它，需要时可重新拉取。`,
      confirmLabel: "删除",
      destructive: true
    },
    () => api.storage.deleteOllamaModel(model.profileId, model.name),
    { kind: "ollama", name: model.name },
    (freed) => `已释放 ${bytes(freed)}。`
  );

  if (!report.models.length && !report.ollama.length) return <p className="settings-empty">没有本地模型</p>;

  return (
    <div className="storage-detail">
      {report.models.length > 0 && (
        <section className="storage-group" aria-labelledby="storage-models-local">
          <h3 id="storage-models-local">MinuteFlow</h3>
          <ul ref={localRef} className="storage-list">
            {report.models.map((model) => (
              <li key={model.path} data-flip-key={model.path}>
                <div className="storage-list__row">
                  <span className="storage-list__text">
                    <strong>{model.name}</strong>
                    <small>{modelDetail(model)}</small>
                  </span>
                  {model.usedBy.length
                    ? <span className="settings-default">使用中</span>
                    : (
                      <button type="button" className="button button--small settings-remove-action" disabled={pending || model.downloading} onClick={() => trashModel(model)} aria-label={`移除「${model.name}」`}>
                        <Trash size={15} />移除
                      </button>
                    )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {report.ollama.length > 0 && (
        <section className="storage-group" aria-labelledby="storage-models-ollama">
          <h3 id="storage-models-ollama">Ollama</h3>
          <ul ref={ollamaRef} className="storage-list">
            {report.ollama.map((model) => (
              <li key={`${model.profileId}:${model.name}`} data-flip-key={`${model.profileId}:${model.name}`}>
                <div className="storage-list__row">
                  <span className="storage-list__text">
                    <strong>{model.name}</strong>
                    <small>{modelDetail(model)}</small>
                  </span>
                  {model.usedBy.length
                    ? <span className="settings-default">使用中</span>
                    : model.removable && (
                      <button type="button" className="button button--small settings-remove-action" disabled={pending} onClick={() => deleteOllama(model)} aria-label={`从 Ollama 删除「${model.name}」`}>
                        <Trash size={15} />删除
                      </button>
                    )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
