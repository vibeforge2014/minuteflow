/**
 * 导入任务的状态文案与可操作性判断（纯函数）。
 * 导入抽屉、会后文档顶部与转写视图共用同一套口径，避免三处对“处理中/可重试”
 * 理解不一致。
 *
 * 所属层：渲染层纯工具函数。
 * 主要导出：describeImportProcessing、describeImportProgressDetail、
 * describeDiarizationPhase、isActiveImportJob、isRetryableImportJob、
 * mergeImportJob、mergeImportJobs、selectMeetingImportJob。
 */
import type { ImportJob } from "../types";
import { formatDuration } from "./format";

/** 仍在后台推进、尚未进入终态或等待态的任务。 */
const ACTIVE_IMPORT_STATUSES: ImportJob["status"][] = [
  "queued", "copying", "preparing", "transcribing", "diarizing", "summarizing"
];

/** 失败/取消/网络等待：可以直接重新排队，从持久化断点继续。 */
const RETRYABLE_IMPORT_STATUSES: ImportJob["status"][] = [
  "failed", "cancelled", "waiting_for_network"
];

export function isActiveImportJob(job?: ImportJob) {
  return Boolean(job && ACTIVE_IMPORT_STATUSES.includes(job.status));
}

/**
 * 转写和说话人识别进行中可生成阶段性纪要。stage 保留断点，取消或失败后仍可能指向原阶段。
 */
export function shouldRollImportSummary(job?: ImportJob) {
  return Boolean(job && job.autoSummarize !== false && job.stage !== "summarizing"
    && (job.status === "transcribing" || job.status === "diarizing"));
}

export function isRetryableImportJob(job?: ImportJob) {
  return Boolean(job && (RETRYABLE_IMPORT_STATUSES.includes(job.status)
    || job.status === "complete" && job.transcriptionGaps?.length));
}

export function canRetryTranscriptionGaps(job: ImportJob) {
  return Boolean(job.stage !== "summarizing" && job.transcriptionGaps?.length && (job.recordingBackfill || job.retryingTranscriptionGaps
    || job.totalChunks && (job.completedChunks ?? 0) >= job.totalChunks));
}

export function hasUnassignedImportSpeakers(job?: ImportJob) {
  if (!job || job.recordingBackfill) return false;
  return job.diarizationOutcome
    ? job.diarizationOutcome !== "identified"
    : !job.diarizationComplete || Boolean(job.diarizationSkipped);
}

/** 发言人识别仍在排队或执行中（含转写进行中尚未进入分离阶段），尚未产生最终分离结果。 */
export function isImportDiarizationInProgress(job?: ImportJob) {
  if (!job || job.recordingBackfill || job.diarizationSkipped) return false;
  if (!isActiveImportJob(job)) return false;
  return !job.diarizationOutcome || job.diarizationOutcome === "pending";
}

function jobTimestamp(job: ImportJob) {
  return job.updatedAt || job.createdAt || "";
}

/** 合并单个任务快照：同 id 保留更新时间较新的那份，其余按更新时间倒序。 */
export function mergeImportJob(current: ImportJob[], job: ImportJob) {
  const existing = current.find((item) => item.id === job.id);
  const next = existing && jobTimestamp(existing) > jobTimestamp(job)
    ? current
    : [job, ...current.filter((item) => item.id !== job.id)];
  return [...next].sort((left, right) => jobTimestamp(right).localeCompare(jobTimestamp(left)));
}

/**
 * 合并一批任务快照（如启动时回填的列表）：逐条按 id 合并。
 * 直接替换整个列表会丢掉刚经推送到达、尚未写进这批快照的新状态。
 */
export function mergeImportJobs(current: ImportJob[], incoming: ImportJob[]) {
  return incoming.reduce((jobs, job) => mergeImportJob(jobs, job), current);
}

/**
 * 选出「当前会议真正需要展示」的任务。
 * 同一会议可能同时存在历史完成任务和正在进行的重新转录：已完成的旧任务
 * 一旦按时间排到前面（或列表短暂滞后），界面会误判为「没有在处理」，
 * 让「重新转录」按钮在处理过程中闪回。进行中的任务必须永远优先。
 */
export function selectMeetingImportJob(jobs: ImportJob[], meetingId?: string) {
  if (!meetingId) return undefined;
  const candidates = jobs
    .filter((job) => job.meetingId === meetingId)
    .sort((left, right) => jobTimestamp(right).localeCompare(jobTimestamp(left)));
  return candidates.find(isActiveImportJob) ?? candidates[0];
}

/** 说话人分离子阶段 → 用户能理解的“正在做什么”。 */
export function describeDiarizationPhase(phase: ImportJob["diarizationPhase"]) {
  switch (phase) {
    case "preparing": return "准备音频";
    case "loading": return "加载本地模型";
    case "analyzing": return "分析音频";
    case "refining": return "校准说话人";
    case "naming": return "匹配声纹";
    case "skipping": return "正在跳过识别";
    default: return "分析音频";
  }
}

/** 从 ISO 开始时间算出已用秒数（供每秒刷新的组件调用）。 */
export function importElapsedSeconds(startedAt: string | undefined, now = Date.now()) {
  if (!startedAt) return undefined;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return undefined;
  return Math.max(0, Math.floor((now - started) / 1000));
}

/** 只展示网关或模型已报告的阶段；旧任务以是否收到正文区分。 */
export function describeSummaryRequest(phase?: ImportJob["summaryPhase"], receiving?: boolean) {
  switch (phase) {
    case "requesting": return "等待总结服务响应";
    case "waiting_body": return "已收到服务响应，等待模型输出";
    case "reasoning": return "模型正在分析会议内容";
    case "receiving": return "正在接收纪要";
    case "retrying": return "正在重试总结请求";
    default: return receiving === undefined ? "正在生成纪要" : receiving ? "正在接收纪要" : "等待总结模型输出";
  }
}

/** 任务主标题（用于文档顶部与转写状态行）。 */
export function describeImportProcessing(job: ImportJob | undefined) {
  if (!job || job.status === "complete") return undefined;
  if (job.status === "cancelled") return "处理已暂停，可继续未完成的阶段";
  if (job.status === "failed") return canRetryTranscriptionGaps(job) ? "有声片段待补转" : "录音处理已暂停，可直接重试";
  if (job.status === "waiting_for_model") return "录音已归档，等待配置转写模型";
  if (job.status === "waiting_for_summary_model") return "录音已归档，等待配置总结模型";
  if (job.status === "waiting_for_audio_tool") return "录音已归档，等待音频组件恢复";
  if (job.status === "waiting_for_network") return "转写服务暂时不可达，等待网络恢复";
  if (job.status === "transcribing" || job.stage === "transcribing") {
    if (job.recordingBackfill || job.retryingTranscriptionGaps) return "正在补转漏段";
    return job.totalChunks
      ? `正在转写第 ${Math.min((job.completedChunks || 0) + 1, job.totalChunks)}/${job.totalChunks} 段`
      : "正在生成第一段转写";
  }
  if (job.status === "diarizing") {
    return job.diarizationSkipped ? "已跳过识别，正在用现有转写生成纪要" : "转写完成，正在识别发言人";
  }
  if (job.status === "summarizing") return "转写完成，正在整理会议纪要";
  if (job.status === "copying" || job.stage === "copying") return "正在安全归档录音";
  return "录音已加入处理队列";
}

/**
 * 会后整理页顶部的状态文案。
 *
 * 转写完成后会议已经是结束态，后续的说话人识别/纪要生成只是后台加工；
 * 这里不能继续写「录音处理中」，否则和数据状态、页面徽标互相矛盾。
 */
export function describeReviewProcessing(input: {
  meetingEnded: boolean;
  job: ImportJob | undefined;
}): { eyebrow: string; detail: string } | undefined {
  const { job, meetingEnded } = input;
  if (!job || job.status === "complete") return undefined;
  if (job.status === "cancelled") {
    return { eyebrow: "处理已暂停", detail: "已保存完成的内容；重试会从当前阶段继续。" };
  }
  if (job.status === "failed") {
    return { eyebrow: "处理失败", detail: "已保存完成的内容；重试会从当前阶段继续。" };
  }
  if (meetingEnded) {
    if (job.status === "diarizing") {
      return { eyebrow: "会议已结束 · 识别发言人", detail: "转写已完成，正在本机识别发言人；可以先看转写。" };
    }
    if (job.status === "waiting_for_summary_model") {
      return { eyebrow: "会议已结束 · 待配置纪要", detail: describeImportProcessing(job) ?? "等待配置总结模型" };
    }
    if (job.status === "summarizing") {
      return { eyebrow: "会议已结束 · 整理纪要", detail: describeSummaryRequest(job.summaryPhase, job.summaryReceiving) };
    }
    return {
      eyebrow: "会议已结束 · 后台处理",
      detail: describeImportProcessing(job) ?? "转写已完成，剩余步骤会在后台继续。"
    };
  }
  if (job.status === "diarizing") {
    return { eyebrow: "识别发言人", detail: "转写已就绪，正在本机识别发言人。" };
  }
  return { eyebrow: "录音处理中", detail: "处理在后台继续，可随时暂停。" };
}

/**
 * 任务副标题：说话人分离显示阶段、音频规模与真实已用时间；
 * 转写显示分块进度；失败/等待态显示具体原因。
 */
export function describeImportProgressDetail(job: ImportJob | undefined, now = Date.now()) {
  if (!job) return undefined;
  if (job.status === "diarizing") {
    const elapsed = importElapsedSeconds(job.diarizationStartedAt, now);
    const parts = [describeDiarizationPhase(job.diarizationPhase)];
    if (job.diarizationAudioDurationMs) {
      const duration = formatDuration(job.diarizationAudioDurationMs / 1000);
      parts.push(job.diarizationProcessedMs
        ? `已分析 ${formatDuration(job.diarizationProcessedMs / 1000)} / ${duration}`
        : `音频 ${duration}`);
    }
    if (elapsed !== undefined) parts.push(`已用 ${formatDuration(elapsed)}`);
    parts.push("本地处理，不上传音频");
    return parts.join(" · ");
  }
  if (job.status === "summarizing") {
    const elapsed = importElapsedSeconds(job.summaryStartedAt ?? job.updatedAt, now);
    const status = describeSummaryRequest(job.summaryPhase, job.summaryReceiving);
    return elapsed === undefined ? status : `${status} · 已用 ${formatDuration(elapsed)}`;
  }
  if (job.status === "waiting_for_network") return job.error || "网络恢复后会自动从断点继续";
  if (job.status === "waiting_for_model" || job.status === "waiting_for_summary_model") {
    return job.error || "配置好模型后会自动继续，已归档音频不会丢失";
  }
  if (job.status === "waiting_for_audio_tool") return job.error || "恢复应用内置音频组件后继续";
  if (job.status === "failed") return job.error || "处理中断，可从已完成的阶段继续";
  if (job.status === "cancelled") {
    return job.transcriptionComplete && !canRetryTranscriptionGaps(job)
      ? "转写已完成；重试会从说话人识别或纪要阶段继续"
      : "已完成的转写与录音都会保留，重试会从断点继续";
  }
  if (job.status === "transcribing" || job.stage === "transcribing") {
    if (job.retryingTranscriptionGaps) return `${job.transcriptionGaps?.length ?? 0} 段待补转`;
    if (!job.totalChunks) return "音频会按自然停顿切段，首段文本很快出现";
    const transcription = `已完成 ${Math.min(job.completedChunks || 0, job.totalChunks)}/${job.totalChunks} 段`;
    if (!job.diarizationPhase || job.diarizationSkipped) return transcription;
    const speakerProgress = job.diarizationProcessedMs
      ? `已分析 ${formatDuration(job.diarizationProcessedMs / 1000)}`
      : describeDiarizationPhase(job.diarizationPhase);
    return `${transcription} · 发言人识别 ${speakerProgress}`;
  }
  return undefined;
}

/** 进度条宽度（0-1）；仅用于展示，真实阶段仍以状态文案为准。 */
export function importProgressFraction(job: ImportJob | undefined) {
  if (!job) return 0;
  return Math.min(1, Math.max(0, job.progress || 0));
}
