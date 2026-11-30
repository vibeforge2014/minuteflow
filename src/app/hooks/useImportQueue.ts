/**
 * 导入队列：回填历史任务、订阅主进程推送、完成/失败只提示一次，并提供重试/暂停/跳过/删除/入队动作。
 * 动作都会乐观合并返回的任务快照，浏览器预览没有主进程推送也能立即看到状态。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { mergeImportJob, mergeImportJobs } from "../../lib/import-status";
import { useMeetingStore } from "../../store/meetingStore";
import type { ImportCandidate, ImportJob } from "../../types";
import type { Notify } from "./useToast";

const errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function useImportQueue(notify: Notify, openImportedMeeting: (meetingId: string) => void) {
  const [importCandidates, setImportCandidates] = useState<ImportCandidate[]>([]);
  const [importJobs, setImportJobs] = useState<ImportJob[]>([]);
  // 回填前无法判断「这场会议是否正在处理」：重新转写入口必须等它完成，否则重挂载时会闪出一次按钮。
  const [importJobsLoaded, setImportJobsLoaded] = useState(false);
  // 已提示过的任务：防止事件订阅重放历史任务时重复弹 Toast。
  const completedImports = useRef(new Set<string>());
  const failedImports = useRef(new Set<string>());

  useEffect(() => {
    const { refreshMeetings } = useMeetingStore.getState();
    api.imports.list().then((jobs) => {
      // 回填与推送可能并发：按 id 合并，避免较旧的列表快照覆盖刚到的任务状态。
      setImportJobs((current) => mergeImportJobs(current, jobs));
      jobs.filter((job) => job.status === "complete").forEach((job) => completedImports.current.add(job.id));
      jobs.filter((job) => job.status === "failed").forEach((job) => failedImports.current.add(job.id));
    }).catch(() => {}).finally(() => setImportJobsLoaded(true));
    return api.imports.onJobUpdated((job) => {
      setImportJobs((current) => mergeImportJob(current, job));
      // 离开 complete（重试补转/重新排队）后复位完成提醒，与 failed 的「离开即复位」对称。
      if (job.status !== "complete") completedImports.current.delete(job.id);
      if (job.status === "complete" && !completedImports.current.has(job.id)) {
        completedImports.current.add(job.id);
        if (useMeetingStore.getState().selectedId !== job.meetingId) {
          notify(`「${job.title}」${job.autoSummarize === false ? "的转写已就绪。" : "的转写与纪要已就绪。"}`, {
            label: "打开会议",
            run: () => openImportedMeeting(job.meetingId)
          });
        }
        void refreshMeetings();
      }
      if (job.status === "failed") {
        if (!failedImports.current.has(job.id)) {
          failedImports.current.add(job.id);
          notify(`「${job.title}」处理失败：${job.error || "未知原因"}。可打开任务队列重试。`);
        }
      } else {
        // 失败后重试再次失败时仍要提醒，因此离开 failed 就复位一次。
        failedImports.current.delete(job.id);
      }
    });
  }, [notify, openImportedMeeting]);

  // 点击系统通知：回到应用并直接打开对应的会议。
  useEffect(() => api.imports.onOpenMeeting((meetingId) => {
    if (meetingId) openImportedMeeting(meetingId);
  }), [openImportedMeeting]);

  // 导入分段完成后主进程直接推送会议快照；只合并后台拥有的字段，避免覆盖用户正在写的笔记。
  useEffect(() => api.imports.onMeetingUpdated((updatedMeeting) => {
    useMeetingStore.getState().mergeImportedMeeting(updatedMeeting);
  }), []);

  /** 失败、取消或等待网络时从持久化断点续跑。 */
  const retryImportJob = useCallback(async (id: string, sttProfileId?: string, llmProfileId?: string) => {
    try {
      const job = await api.imports.retry(id, sttProfileId, llmProfileId);
      if (job) setImportJobs((current) => mergeImportJobs(current, [job]));
    } catch (error) {
      notify(errorMessage(error, "重试导入任务失败，请稍后再试。"));
    }
  }, [notify]);

  /** 中止在途转写/说话人分离，已完成的转写内容保留，可随时继续。 */
  const cancelImportJob = useCallback(async (id: string) => {
    try {
      const job = await api.imports.cancel(id);
      if (job) setImportJobs((current) => [job, ...current.filter((item) => item.id !== id)]);
    } catch (error) {
      notify(errorMessage(error, "暂停导入任务失败，请稍后再试。"));
    }
  }, [notify]);

  /** 转写已经可用时先出纪要，不再等待长耗时的说话人分离。 */
  const skipImportDiarizationJob = useCallback(async (id: string) => {
    try {
      const job = await api.imports.skipDiarization(id);
      if (job) setImportJobs((current) => [job, ...current.filter((item) => item.id !== id)]);
    } catch (error) {
      notify(errorMessage(error, "跳过发言人识别失败，请稍后再试。"));
    }
  }, [notify]);

  const removeImportJob = useCallback(async (id: string) => {
    try {
      await api.imports.remove(id);
      setImportJobs((current) => current.filter((job) => job.id !== id));
    } catch (error) {
      notify(errorMessage(error, "删除任务失败，请稍后重试。"));
    }
  }, [notify]);

  /** 确认入队：成功返回 { meetingId }（第一场会议），失败时提示并返回 null。 */
  const enqueueImports = useCallback(async (...args: Parameters<typeof api.imports.enqueue>) => {
    try {
      const jobs = await api.imports.enqueue(...args);
      setImportJobs((current) => mergeImportJobs(current, jobs));
      setImportCandidates([]);
      await useMeetingStore.getState().refreshMeetings();
      return { meetingId: jobs[0]?.meetingId as string | undefined };
    } catch (error) {
      notify(errorMessage(error, "无法导入录音，请重试。"));
      return null;
    }
  }, [notify]);

  const addCandidates = useCallback((files: ImportCandidate[]) => {
    setImportCandidates((current) => [...current, ...files]);
  }, []);

  const trackJob = useCallback((job: ImportJob) => {
    setImportJobs((current) => mergeImportJob(current, job));
  }, []);

  return {
    importCandidates, setImportCandidates, addCandidates,
    importJobs, importJobsLoaded, trackJob,
    retryImportJob, cancelImportJob, skipImportDiarizationJob, removeImportJob, enqueueImports
  };
}
