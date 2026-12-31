/**
 * 会后精修：录音结束后，用本机 Whisper large-v3-turbo 对整条录音重新转写，替换实时转写。
 *
 * 实时转写为了低延迟只能 8 秒硬切、用轻量模型；会后拿到完整录音，可以按停顿切块、带重叠、
 * 用更强的模型。评测基准（npm run eval:asr）上混合错误率从约 21% 降到约 12.5%。
 *
 * 安全约束：
 * - 不清空实时转写：精修期间原文一直可见，完成后才一次性替换；
 * - 用户改过的段落、精修期间新增或改动的段落原样保留（shared/transcript-refine.mjs）；
 * - 某条音轨精修结果明显缺内容时，这条音轨保留实时转写；
 * - 一次只精修一场，继续录音或删除会议会取消。
 *
 * 分多次录的会议（继续录音）：每份录音只替换它自己在会议时间轴上那一段的转写
 * （services/recording-timeline.mjs）。上一段的精修若被继续录音打断，下次结束时一并补上。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { screenTerms } from "../../shared/meeting-pages.mjs";
import { listMeetingAudioAssets, listMeetingPages, loadMeeting, saveMeeting } from "../database.mjs";
import { transcribeWavFile } from "../services/file-transcription.mjs";
import { extractMeetingVocabulary } from "../services/hotwords.mjs";
import { learnedGlossaryForMeeting } from "./topic-vocabulary.mjs";
import { listDownloadedTranscriptionModels, managedFfmpegPath } from "../services/local-models.mjs";
import { transcribeWithWhisperCpp } from "../services/providers.mjs";
import { planRefineJobs, segmentInWindow } from "../services/recording-timeline.mjs";
import { groupTranscriptSegments } from "../services/transcript-grouping.mjs";
import { transcriptionLanguageForEngine } from "../services/transcription-prompt.mjs";
import {
  assignSpeakersByOverlap,
  mergeRefinedTranscript,
  segmentInWindows,
  shouldAcceptRefinedTrack
} from "../../shared/transcript-refine.mjs";
import { localModelDirectory } from "./local-transcription.mjs";
import { loadPreferences } from "./preferences.mjs";
import { runtime } from "./state.mjs";

/** 下载目录里可用于精修的模型 id，设置页据此提供一键下载。 */
export const REFINE_MODEL_ID = "ggml-large-v3-turbo-q5_0";

const TRACK_SPEAKERS = {
  microphone: { speakerId: "me", speakerName: "我" },
  system: { speakerId: "remote", speakerName: "远端发言人" }
};

/** 精修模型：已下载的 Whisper large-v3-turbo（ggml），完整版优先于量化版。 */
export function pickRefineModel(models) {
  const turbo = models.filter((model) => model.engine === "whisper-cpp" && /large-v3-turbo/i.test(path.basename(model.path)));
  return turbo.find((model) => !/-q\d/i.test(path.basename(model.path))) ?? turbo[0] ?? null;
}

export async function findRefineModel() {
  return pickRefineModel(await listDownloadedTranscriptionModels(localModelDirectory()).catch(() => []));
}

/** 精修是否会在录音结束后运行：偏好开启（缺省开启）且已安装模型。 */
export async function isRefineAvailable() {
  const preferences = await loadPreferences().catch(() => ({}));
  if (preferences?.postMeetingRefine === false) return false;
  return Boolean(await findRefineModel());
}

const queue = [];
let active = null;

function publish(channel, payload) {
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.webContents.send(channel, payload);
}

function publishState(meetingId, status, progress = 0, extra = {}) {
  publish("recordings:refine-state", { meetingId, status, progress, ...extra });
}

/** 正在精修或排队中的会议。 */
export function refineStatus(meetingId) {
  if (active?.meetingId === meetingId) return { status: "running", progress: active.progress };
  return queue.some((item) => item.meetingId === meetingId) ? { status: "queued", progress: 0 } : null;
}

/** 取消某场会议的精修（继续录音、删除会议时）。 */
export function cancelPostMeetingRefine(meetingId) {
  const index = queue.findIndex((item) => item.meetingId === meetingId);
  if (index >= 0) {
    const [item] = queue.splice(index, 1);
    item.resolve({ status: "cancelled" });
    publishState(meetingId, "cancelled");
  }
  if (active?.meetingId === meetingId) active.controller.abort(new Error("精修已取消。"));
}

/** 这场会议现在有没有可精修的录音（时间轴起点已知、还有没精修过的实时转写）。 */
export function hasRefinableRecording(meetingId, transcript) {
  return planRefineJobs(listMeetingAudioAssets(meetingId), transcript).length > 0;
}

/**
 * 排队精修一场会议。精修哪些录音由 planRefineJobs 按音频资产的时间轴决定。
 * @param {string} meetingId
 * @returns {Promise<{status: string}>} 完成（含跳过/失败）时 resolve，供后续步骤（说话人分离）接力
 */
export function enqueuePostMeetingRefine(meetingId) {
  cancelPostMeetingRefine(meetingId);
  return new Promise((resolve) => {
    queue.push({ meetingId, resolve });
    publishState(meetingId, "queued");
    void drain();
  });
}

async function drain() {
  if (active) return;
  const item = queue.shift();
  if (!item) return;
  active = { meetingId: item.meetingId, controller: new AbortController(), progress: 0 };
  let outcome = { status: "failed" };
  try {
    outcome = await refineMeeting(item.meetingId, active.controller.signal, (progress) => {
      active.progress = progress;
      publishState(item.meetingId, "running", progress);
    });
  } catch (error) {
    const cancelled = active.controller.signal.aborted;
    outcome = { status: cancelled ? "cancelled" : "failed" };
    if (!cancelled) console.log(`[refine] 会议 ${item.meetingId} 精修失败：${error?.message ?? error}`);
  } finally {
    active = null;
    publishState(item.meetingId, outcome.status, 1, outcome.refinedByTrack
      ? { snapshot: outcome.snapshot, refinedByTrack: outcome.refinedByTrack, refinedWindows: outcome.refinedWindows }
      : {});
    item.resolve({ status: outcome.status });
    void drain();
  }
}

function runFfmpeg(executable, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-hide_banner", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
    });
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason ?? new Error("已取消。"));
      else if (code === 0) resolve(stderr);
      else reject(new Error(`FFmpeg 退出码 ${code}：${stderr.slice(-400)}`));
    });
  });
}

async function refineMeeting(meetingId, signal, onProgress) {
  const model = await findRefineModel();
  const ffmpegPath = await managedFfmpegPath();
  if (!model || !ffmpegPath) return { status: "skipped" };
  const meeting = loadMeeting(meetingId);
  if (!meeting || meeting.deletedAt || !meeting.transcript?.length) return { status: "skipped" };
  const jobs = planRefineJobs(listMeetingAudioAssets(meetingId), meeting.transcript);
  if (!jobs.length) return { status: "skipped" };

  const snapshot = meeting.transcript.filter((segment) => segment.status === "final");
  const preferences = await loadPreferences().catch(() => ({}));
  const language = transcriptionLanguageForEngine(preferences?.transcriptionLanguage ?? "zh");
  // 与现场、导入同一套会议热词：术语表、参会人、标题与笔记里的专名。
  const { hotwords: glossary, aliases } = extractMeetingVocabulary({
    title: meeting.title,
    participants: meeting.participants,
    goals: meeting.goals,
    notes: meeting.notes,
    notesMarkdown: meeting.notesMarkdown,
    globalGlossary: preferences?.glossary ?? [],
    learnedGlossary: learnedGlossaryForMeeting(meeting, preferences),
    selectedDomains: preferences?.hotwordDomains ?? []
  });
  const snapTerms = screenTerms(listMeetingPages(meetingId));
  const profile = { transport: "whisper-cpp", options: { modelPath: model.path, ffmpegPath } };
  const workDir = await mkdtemp(path.join(tmpdir(), "minuteflow-refine-"));
  const refinedByTrack = {};
  /** 每条音轨上实际被替换的时间区间（一份录音一个）。 */
  const refinedWindows = {};
  const startedAt = Date.now();
  try {
    for (const [jobIndex, job] of jobs.entries()) {
      const wavPath = path.join(workDir, `${jobIndex}-${job.track}.wav`);
      await runFfmpeg(ffmpegPath, ["-y", "-i", job.asset.path, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath], signal);
      const { transcript } = await transcribeWavFile({
        wav: await readFile(wavPath),
        wavPath,
        transport: "whisper-cpp",
        route: "whisper",
        language,
        glossary,
        aliases,
        snapTerms,
        ffmpegPath,
        runFfmpeg: (args) => runFfmpeg(ffmpegPath, args, signal),
        signal,
        onProgress: ({ done, total }) => onProgress((jobIndex + (total ? done / total : 0)) / jobs.length),
        transcribe: ({ audio, language: chunkLanguage, glossary: chunkGlossary, previousText }) =>
          transcribeWithWhisperCpp(profile, audio, "refine.wav", chunkLanguage, chunkGlossary, signal, previousText)
      });
      await rm(wavPath, { force: true }).catch(() => {});
      const live = snapshot.filter((segment) => segment.track === job.track && segmentInWindow(segment, job.window));
      const refined = transcript.map((segment) => ({
        ...segment,
        id: `${meetingId}:refine:${job.track}:${randomUUID()}`,
        startMs: segment.startMs + job.offsetMs,
        endMs: segment.endMs + job.offsetMs,
        track: job.track,
        status: "final"
      }));
      if (!shouldAcceptRefinedTrack(live, refined)) {
        console.log(`[refine] 会议 ${meetingId} ${job.track} 轨精修结果内容过少，保留实时转写。`);
        continue;
      }
      (refinedByTrack[job.track] ??= []).push(...refined);
      (refinedWindows[job.track] ??= []).push(job.window);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
  if (!Object.keys(refinedByTrack).length) return { status: "skipped" };

  // 精修可能跑几分钟：用最新快照承载结果，保留这段时间里用户的编辑与说话人校准。
  const latest = loadMeeting(meetingId);
  if (!latest || latest.deletedAt || latest.status === "recording") return { status: "cancelled" };
  for (const [track, segments] of Object.entries(refinedByTrack)) {
    const live = latest.transcript
      .filter((segment) => segment.track === track && segmentInWindows(segment, refinedWindows[track]));
    refinedByTrack[track] = groupTranscriptSegments(assignSpeakersByOverlap(segments, live, TRACK_SPEAKERS[track]));
  }
  const transcript = mergeRefinedTranscript(latest.transcript, snapshot, refinedByTrack, refinedWindows);
  saveMeeting({
    ...latest,
    transcript,
    summary: { ...latest.summary, stale: true },
    updatedAt: new Date().toISOString()
  });
  console.log(`[refine] 会议 ${meetingId} 精修完成：${Object.keys(refinedByTrack).join("、")}，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒。`);
  return { status: "done", snapshot, refinedByTrack, refinedWindows };
}
