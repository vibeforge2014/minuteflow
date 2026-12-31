/** recordings:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { app, shell } from "electron";
import { mkdir, mkdtemp, open, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  appendAudioChunk,
  deleteAudioPathRecord,
  finalizeAudioPath,
  listMeetingAudioAssets,
  listMeetingAudioPaths,
  listSpeechTimings,
  listModelProfiles,
  listVoiceprintSamples,
  loadAudioAsset,
  loadMeeting,
  saveAudioAsset,
  saveMeeting
} from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { enqueueRecordingBackfill } from "../services/import-queue.mjs";
import { adoptKnownSpeakers, applyTrackDiarization, diarizeWithSherpa, labelTrackTurns } from "../services/diarization.mjs";
import { transcriptSpans } from "../services/speech-timing.mjs";
import { startLiveDiarization, stopLiveDiarization } from "../services/live-diarization-runtime.mjs";
import { stopLivePreview } from "../services/live-preview.mjs";
import { stopLiveSpeakers, takeNamedSpeakers } from "../services/live-speakers.mjs";
import { enrollSpeaker } from "./voiceprints.mjs";
import {
  createRecordingMixdown,
  createTimelineMix,
  estimateLegacySystemOffsetMs,
  mixdownAssetId,
  probeDecodedDurationMs
} from "../services/recording-mixdown.mjs";
import {
  hasSpeechBeforeAudio,
  isTimelineMixAsset,
  meetingTimelineEndMs,
  planTimelineMix,
  planTrackDiarization,
  timelineMixAssetId
} from "../services/recording-timeline.mjs";
import { managedFfmpegPath } from "../services/local-models.mjs";
import { isMediaAssetId } from "../services/media.mjs";
import { createWaveformReader } from "../services/waveform.mjs";
import { groupTranscriptSegments } from "../services/transcript-grouping.mjs";
import { recordingFiles, activePostRecordingDiarizations, runtime } from "../app/state.mjs";
import {
  cancelPostMeetingRefine,
  enqueuePostMeetingRefine,
  hasRefinableRecording,
  isRefineAvailable,
  refineStatus
} from "../app/post-meeting-refine.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";

const readWaveform = createWaveformReader();

/** 中止某场会议在途的录音后后台说话人分离（继续录音或开启新一轮分离前调用）。 */
function cancelPostRecordingDiarization(meetingId) {
  const active = activePostRecordingDiarizations.get(meetingId);
  if (!active) return;
  activePostRecordingDiarizations.delete(meetingId);
  active.abort();
}

/**
 * 录音结束后的本地说话人分离：整条音轨过分离模型，高置信聚类按声纹簿套真实姓名，
 * 其余标「发言人N」，用户在转写里改名即注册声纹。
 * 线下会议分麦克风轨（房间里所有人）；线上会议分系统音频轨（远端所有人），
 * 本机「我」轨保持不动。全程本地、后台执行，不阻塞 recordings:stop 返回；
 * 失败只记日志，录音本身不受影响。
 * 分多次录的会议（继续录音）：把这条音轨的几份录音按会议时间轴拼成一条再分离，
 * 同一个人在前后几段里是同一位说话人；每次续录结束后整条音轨重新分离一遍。
 * 若用户期间又继续录音（状态回到 recording 或多了新录音），放弃本次回填；
 * 用户已手工改名的段落保留。
 * @param {{track: "microphone"|"system", fallbackOffsetMs?: number|null}} target
 *   fallbackOffsetMs：只有一份录音且它的时间轴起点未知时使用
 */
async function runPostRecordingDiarization(meetingId, { track, fallbackOffsetMs = null }) {
  cancelPostRecordingDiarization(meetingId);
  const controller = new AbortController();
  activePostRecordingDiarizations.set(meetingId, controller);
  // 线下会议沿用整场重贴（麦克风轨就是全部段落）；线上只重贴远端轨。
  const scopedTrack = track === "system" ? "system" : undefined;
  const trackAssetCount = () => listMeetingAudioAssets(meetingId)
    .filter((asset) => asset.track === track && asset.sourceType === "recording").length;
  let workDir = null;
  try {
    const meeting = loadMeeting(meetingId);
    if (!meeting?.transcript?.length) return;
    const plan = planTrackDiarization(listMeetingAudioAssets(meetingId), track, fallbackOffsetMs);
    // 时间轴无法还原（旧版本续录的会议、音轨中途断开过）：沿用录音时实时标注的说话人。
    if (!plan) return;
    const assetCountAtStart = trackAssetCount();
    const profile = resolveProfile(listModelProfiles(), "diarization");
    if (!profile) return; // 未配置分离模型：保留按轨标签，不额外打扰。
    let audioPath = plan.inputs[0].path;
    let offsetMs = plan.inputs[0].offsetMs;
    if (plan.inputs.length > 1) {
      const ffmpegPath = await managedFfmpegPath();
      if (!ffmpegPath) return;
      workDir = await mkdtemp(path.join(tmpdir(), "minuteflow-diarize-"));
      const joined = await createTimelineMix({
        ffmpegPath,
        outputPath: path.join(workDir, `${track}.m4a`),
        inputs: plan.inputs,
        durationMs: plan.durationMs,
        signal: controller.signal
      });
      // 拼好的音频就在会议时间轴上，不需要再平移。
      audioPath = joined.path;
      offsetMs = 0;
    }
    // 转写引擎识别出语音的区间就是最可靠的 VAD：pyannote 在 WebRTC NS/AGC
    // 处理过的直播麦克风音频上会漏检大部分语音（实测 452s 里只检出 24s），
    // 碎片声纹不可靠、聚类塌缩成 1 人。窗口化路径以转写区间为准。
    // 区间换算到音轨文件自身的时间轴（系统音轨可能晚于会议起点才接入）。
    const ownSegments = meeting.transcript
      .filter((segment) => segment?.endMs > segment?.startMs && (!scopedTrack || segment.track === scopedTrack));
    if (!ownSegments.length || hasSpeechBeforeAudio(plan, ownSegments)) return;
    // 有逐字时间时按停顿断开：两个人一问一答不会混进同一个声纹窗口。
    const timings = listSpeechTimings(meetingId, track);
    const spans = transcriptSpans(ownSegments, timings)
      .map((span) => ({ startMs: Math.max(0, span.startMs - offsetMs), endMs: span.endMs - offsetMs }))
      .filter((span) => span.endMs > span.startMs);
    const maxSpanEndMs = ownSegments.reduce((max, segment) => Math.max(max, segment.endMs), 0);
    const turns = await diarizeWithSherpa(profile, audioPath, {
      expectedSpeakers: -1,
      voiceprints: listVoiceprintSamples(),
      transcriptSpans: spans,
      signal: controller.signal
    });
    if (controller.signal.aborted) return;
    if (!turns.length) return;
    // 分离可能跑几分钟。必须重新读取会议，用最新快照承载说话人标签，
    // 否则整场 UPSERT 会把这段时间内用户改过的标题、笔记和逐字稿全部回滚。
    const latest = loadMeeting(meetingId);
    if (!latest || latest.deletedAt || latest.status === "recording" || !latest.transcript?.length) return;
    // 若后台运行期间用户继续录音并写入了更晚的新段落，放弃本次过期回填。
    const hasNewerRecording = latest.transcript.some((segment) => segment.startMs > maxSpanEndMs + 1_000)
      || trackAssetCount() !== assetCountAtStart;
    if (hasNewerRecording) return;
    // 会上已经分出来、改过名的人沿用原来的编号和名字，结束后不用再认一遍。
    const labels = adoptKnownSpeakers(labelTrackTurns(turns, track), scopedTrack
      ? latest.transcript.filter((segment) => segment.track === scopedTrack) : latest.transcript, { offsetMs });
    const updated = saveMeeting({
      ...latest,
      transcript: groupTranscriptSegments(applyTrackDiarization(latest.transcript, labels, {
        track: scopedTrack,
        offsetMs,
        preserveManualLabels: true,
        timings
      }))
    });
    if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) {
      runtime.mainWindow.webContents.send("imports:meeting-updated", updated);
    }
    const speakerCount = new Set(labels.map((turn) => turn.speakerId)).size;
    // 会上写过名字的人，现在有完整录音了，把声音记下来。
    for (const { speakerId, name } of takeNamedSpeakers(meetingId)) {
      if (!updated.transcript.some((segment) => segment.speakerId === speakerId && segment.speakerName === name)) continue;
      await enrollSpeaker(updated, speakerId, name).catch((error) => console.warn(`[voiceprints] 没有记住这个声音：${error?.message ?? error}`));
    }
    console.log(`[diarization] 会议 ${meetingId} ${track} 轨录音后分离完成：${speakerCount} 位说话人。`);
  } catch (error) {
    if (controller.signal.aborted) return;
    console.log(`[diarization] 会议 ${meetingId} 录音后分离跳过：${error?.message ?? error}`);
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    if (activePostRecordingDiarizations.get(meetingId) === controller) {
      activePostRecordingDiarizations.delete(meetingId);
    }
  }
}

/** 混音串行执行：与会后精修/分离同时抢 CPU 时，回放副本排在后面慢慢做即可。 */
let mixdownQueue = Promise.resolve();
/** 本次运行里已经尝试过补混音的会议：失败或不可信时不反复重试。 */
const legacyMixdownAttempts = new Set();

/** 混音生成后登记为 mixed 回放资产并通知播放器换源；会议已不存在则删掉文件。 */
async function registerMixdown(meetingId, sessionId, mix, durationMs) {
  const meeting = loadMeeting(meetingId);
  if (!meeting) {
    await unlink(mix.path).catch(() => {});
    return;
  }
  saveAudioAsset({
    id: mixdownAssetId(sessionId),
    meetingId,
    path: mix.path,
    playbackPath: mix.path,
    track: "mixed",
    // 回放专用副本：重新转录、导出仍使用原始分轨（见 import-queue / library）。
    sourceType: "mixdown",
    originalName: "混音回放",
    mimeType: "audio/mp4",
    byteLength: mix.byteLength,
    durationMs
  });
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) {
    runtime.mainWindow.webContents.send("recordings:assets-updated", { meetingId });
  }
}

/**
 * 线上会议回放混音：麦克风（我）与系统音频（远端）分轨归档，播放器只放一条会丢掉一方。
 * 两轨时间轴都连续时，后台按各自偏移混成一条 m4a，登记为 mixed 回放资产后通知播放器换源。
 * 任一轨中途断开/关闭过（偏移不可信）就不混，播放器继续回退麦克风轨。失败只记日志。
 */
function enqueueRecordingMixdown(meetingId, sessionId, output, timelines, durationSeconds) {
  // 本次录音的混音由这里负责；同一次运行里不再按旧会议规则推算偏移。
  legacyMixdownAttempts.add(meetingId);
  const microphone = timelines.find((item) => item?.track === "microphone");
  const system = timelines.find((item) => item?.track === "system");
  const microphoneOffsetMs = Number(microphone?.offsetMs);
  const systemOffsetMs = Number(system?.offsetMs);
  const durationMs = Math.round((Number(durationSeconds) || 0) * 1000);
  if (!output.microphone || !output.system || durationMs <= 0) return;
  if (![microphoneOffsetMs, systemOffsetMs].every((value) => Number.isFinite(value) && value >= 0)) return;
  mixdownQueue = mixdownQueue.then(async () => {
    const ffmpegPath = await managedFfmpegPath();
    if (!ffmpegPath) return;
    const outputPath = path.join(path.dirname(output.microphone), `${sessionId}-mixed.m4a`);
    try {
      const mix = await createRecordingMixdown({
        ffmpegPath,
        outputPath,
        microphonePath: output.microphone,
        systemPath: output.system,
        microphoneOffsetMs,
        systemOffsetMs,
        durationMs
      });
      await registerMixdown(meetingId, sessionId, mix, durationMs);
    } catch (error) {
      console.log(`[mixdown] 会议 ${meetingId} 回放混音跳过：${error?.message ?? error}`);
    }
  });
}

/**
 * 分多次录的会议（继续录音）的整场回放：把每份录音按它在会议时间轴上的起点叠成一条 m4a，
 * 回放和点击时间戳跳转才能覆盖整场。每次续录结束后重新生成，旧的那份随后删除。
 * 时间轴无法还原（旧版本续录的会议）时不生成，回放保持原样。失败只记日志。
 */
function enqueueTimelineMix(meetingId, sessionId, totalDurationMs) {
  legacyMixdownAttempts.add(meetingId);
  mixdownQueue = mixdownQueue.then(async () => {
    const meeting = loadMeeting(meetingId);
    if (!meeting || meeting.deletedAt || meeting.status === "recording") return;
    const assets = listMeetingAudioAssets(meetingId);
    const plan = planTimelineMix(assets, totalDurationMs);
    const ffmpegPath = plan && await managedFfmpegPath();
    if (!ffmpegPath) return;
    const directory = path.join(app.getPath("userData"), "meetings", meetingId, "audio");
    const outputPath = path.join(directory, `${sessionId}-timeline.m4a`);
    try {
      const mix = await createTimelineMix({ ffmpegPath, outputPath, inputs: plan.inputs, durationMs: plan.durationMs });
      if (!loadMeeting(meetingId)) {
        await unlink(mix.path).catch(() => {});
        return;
      }
      saveAudioAsset({
        id: timelineMixAssetId(sessionId),
        meetingId,
        path: mix.path,
        playbackPath: mix.path,
        track: "mixed",
        sourceType: "mixdown",
        originalName: "整场回放",
        mimeType: "audio/mp4",
        byteLength: mix.byteLength,
        durationMs: plan.durationMs,
        timelineOffsetMs: 0
      });
      // 上一次续录生成的整场回放已被取代：删文件成功后才清记录（Windows 上正在播放时删不掉，留到下次）。
      for (const stale of assets.filter(isTimelineMixAsset)) {
        if (stale.path === mix.path) continue;
        const removed = await unlink(stale.path).then(() => true, (error) => error?.code === "ENOENT");
        if (removed) deleteAudioPathRecord(stale.path);
      }
      if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) {
        runtime.mainWindow.webContents.send("recordings:assets-updated", { meetingId });
      }
    } catch (error) {
      console.log(`[mixdown] 会议 ${meetingId} 整场回放生成跳过：${error?.message ?? error}`);
    }
  });
}

/** 有麦克风 + 系统两条录音、还没有回放混音的单次录音会议，才需要补。 */
function legacyMixdownPair(assets) {
  if (assets.some((asset) => asset.track === "mixed")) return null;
  const recordings = assets.filter((asset) => asset.sourceType === "recording");
  const microphones = recordings.filter((asset) => asset.track === "microphone");
  const systems = recordings.filter((asset) => asset.track === "system");
  // 分多次录的会议由整场回放负责（enqueueTimelineMix），这里只补单次录音的会议。
  if (microphones.length !== 1 || systems.length !== 1) return null;
  const [microphone] = microphones;
  const [system] = systems;
  const sessionId = String(microphone.id).split(":")[0];
  if (!sessionId || system.id !== `${sessionId}:system`) return null;
  return { sessionId, microphone, system };
}

/**
 * 旧会议补混音（0.1.67 之前录的线上会议）：打开会议时按需在后台做一次。
 * 当时没记下系统音轨的接入偏移，用两条录音的真实时长差推算，并用转写时间校验；
 * 推算不可信（系统音频中途关过/断过）就不补，回放保持原样。
 */
function enqueueLegacyMixdown(meetingId) {
  if (legacyMixdownAttempts.has(meetingId)) return;
  legacyMixdownAttempts.add(meetingId);
  mixdownQueue = mixdownQueue.then(async () => {
    try {
      const meeting = loadMeeting(meetingId);
      if (!meeting || meeting.deletedAt) return;
      if (meeting.status === "recording") {
        legacyMixdownAttempts.delete(meetingId); // 录音结束后由正常流程处理，或下次打开再试。
        return;
      }
      const pair = legacyMixdownPair(listMeetingAudioAssets(meetingId));
      if (!pair) return;
      const ffmpegPath = await managedFfmpegPath();
      if (!ffmpegPath) return;
      const microphoneDurationMs = await probeDecodedDurationMs(ffmpegPath, pair.microphone.path);
      const systemDurationMs = await probeDecodedDurationMs(ffmpegPath, pair.system.path);
      const firstSystemSegmentStartMs = (meeting.transcript ?? [])
        .filter((segment) => segment.track === "system" && segment.text?.trim())
        .reduce((min, segment) => Math.min(min, segment.startMs), Number.POSITIVE_INFINITY);
      const systemOffsetMs = estimateLegacySystemOffsetMs({
        microphoneDurationMs,
        systemDurationMs,
        firstSystemSegmentStartMs
      });
      if (systemOffsetMs === null) {
        console.log(`[mixdown] 会议 ${meetingId} 系统音轨偏移无法可靠推算，不补回放混音。`);
        return;
      }
      const outputPath = path.join(path.dirname(pair.microphone.path), `${pair.sessionId}-mixed.m4a`);
      const mix = await createRecordingMixdown({
        ffmpegPath,
        outputPath,
        microphonePath: pair.microphone.path,
        systemPath: pair.system.path,
        microphoneOffsetMs: 0,
        systemOffsetMs,
        durationMs: microphoneDurationMs
      });
      await registerMixdown(meetingId, pair.sessionId, mix, microphoneDurationMs);
      console.log(`[mixdown] 会议 ${meetingId} 已补回放混音（系统音轨偏移 ${systemOffsetMs}ms）。`);
    } catch (error) {
      console.log(`[mixdown] 会议 ${meetingId} 补回放混音跳过：${error?.message ?? error}`);
    }
  });
}

export function registerRecordingsIpc() {
  // recordings:start — 开始录音（付费功能）：校验授权后为麦克风/系统双轨各建一个
  // .partial 文件与串行写队列；渲染层录音工具栏调用。
  trustedHandle("recordings:start", async (_event, meetingId) => {
    await requireLicense();
    assertUuid(meetingId, "会议 ID");
    const meeting = loadMeeting(meetingId);
    if (!meeting) throw new Error("会议不存在。");
    // 继续录音立即中止同会议在途的后台分离，避免旧分离完成后反写污染新会话。
    cancelPostRecordingDiarization(meetingId);
    cancelPostMeetingRefine(meetingId);
    // 同一场会议同时只允许一个活跃录音会话：清理异常路径遗留的旧会话句柄
    // （否则文件句柄与写队列会一直泄漏到应用退出）。
    for (const [staleKey, staleRecord] of recordingFiles) {
      if (staleRecord.meetingId !== meetingId) continue;
      staleRecord.closing = true;
      await staleRecord.writeQueue.catch(() => {});
      await staleRecord.handle.close().catch(() => {});
      await unlink(staleRecord.filePath).catch(() => {});
      recordingFiles.delete(staleKey);
    }
    const sessionId = randomUUID();
    // 继续录音从会议时间轴上已有内容的末尾接着排；第一次录音为 0。
    const timelineBaseMs = meetingTimelineEndMs(meeting, listMeetingAudioAssets(meetingId));
    const directory = path.join(app.getPath("userData"), "meetings", meetingId, "audio");
    await mkdir(directory, { recursive: true });
    // 双轨录音：microphone 为本机麦克风，system 为系统/远端声音。先以 .partial 后缀
    // 落盘，stop 成功后才原子改名为最终扩展名，避免半截文件被当作完整录音。
    for (const track of ["microphone", "system"]) {
      const filePath = path.join(directory, `${sessionId}-${track}.partial`);
      recordingFiles.set(`${sessionId}:${track}`, {
        meetingId,
        filePath,
        timelineBaseMs,
        handle: await open(filePath, "a"),
        mimeType: "audio/webm",
        writeQueue: Promise.resolve(),
        closing: false,
        lastError: null
      });
    }
    saveMeeting({ ...meeting, status: "recording", updatedAt: new Date().toISOString() });
    // 直播逐块说话人标注：新录音会话从零开始积累质心（继续录音即重建）。
    startLiveDiarization(meetingId, sessionId);
    return { sessionId, startedAt: Date.now(), timelineBaseMs };
  });

  // recordings:append — 追加一段音频块（付费功能）：进入该轨的串行写队列，写前检查
  // 磁盘剩余空间；瞬时错误只记录在会话上（首个错误即时经 recordings:write-error 推送），
  // stop 时统一上报，避免单个坏块毒化整个会话。
  trustedHandle("recordings:append", async (event, payload) => {
    // 授权只在 recordings:start 检查一次：能拿到有效会话本身就证明已通过授权。
    // 逐块检查会让写盘等网络验证，离线宽限期恰在会中到期时整块音频被拒、录音中途丢失，
    // 而界面仍显示在录音。
    assertUuid(payload.sessionId, "录音会话 ID");
    assertUuid(payload.meetingId, "会议 ID");
    const record = recordingFiles.get(`${payload.sessionId}:${payload.track}`);
    if (!record) throw new Error("录音会话已失效。");
    if (record.closing) throw new Error("录音正在完成写盘，请勿重复提交音频块。");
    record.mimeType = payload.mimeType || record.mimeType;
    // Recover the chain after any prior rejection so a single transient write
    // failure (e.g. low disk) does not permanently poison every later chunk.
    // Record the first error on the session and surface it at stop time.
    record.writeQueue = record.writeQueue.catch(() => {}).then(async () => {
      const fileSystem = await statfs(path.dirname(record.filePath));
      const availableBytes = Number(fileSystem.bavail) * Number(fileSystem.bsize);
      if (availableBytes < 256 * 1024 * 1024) {
        throw new Error("磁盘剩余空间低于 256MB，请尽快停止录音并清理空间。");
      }
      const buffer = Buffer.from(payload.data);
      await record.handle.write(buffer);
      appendAudioChunk({
        meetingId: payload.meetingId,
        sessionId: payload.sessionId,
        track: payload.track,
        sequence: payload.sequence,
        byteLength: buffer.byteLength,
        path: record.filePath
      });
      // A successful write clears a prior transient error so the session can
      // recover instead of being permanently poisoned.
      record.lastError = null;
    }).catch((error) => {
      const isFirstError = record.lastError === null;
      record.lastError ??= error instanceof Error ? error : new Error(String(error));
      // 首次写盘失败立即推送给渲染层，让用户在录音过程中就看到磁盘告警
      // （而不是等 stop 收尾时才知道）；写链恢复成功后上面会清掉 lastError。
      if (isFirstError && !event.sender.isDestroyed()) {
        event.sender.send("recordings:write-error", {
          track: payload.track,
          message: record.lastError.message
        });
      }
    });
    await record.writeQueue;
    // A successful write clears a transient error (e.g. disk freed up), so the
    // session can recover instead of being permanently poisoned. The error is
    // still surfaced at stop time if it was never recovered.
    return { ok: true };
  });

  // recordings:stop — 结束录音：等待该会话全部写队列排空、关闭句柄、原子改名为
  // .webm/.m4a 并更新数据库路径；任一轨失败则会议标记 interrupted 并保留 .partial 供诊断。
  trustedHandle("recordings:stop", async (_event, payload) => {
    assertUuid(payload.sessionId, "录音会话 ID");
    assertUuid(payload.meetingId, "会议 ID");
    stopLivePreview();
    stopLiveSpeakers(payload.meetingId);
    const output = {};
    const errors = [];
    // 本次录音在会议时间轴上的起止：起点是开始时算好的，终点由渲染层报告（缺省按会议时长）。
    let timelineBaseMs = 0;
    const reportedEndMs = Number(payload.endMs);
    const timelineEndMs = Number.isFinite(reportedEndMs) && reportedEndMs > 0
      ? reportedEndMs
      : Math.round((Number(payload.durationSeconds) || 0) * 1000);
    for (const track of ["microphone", "system"]) {
      const key = `${payload.sessionId}:${track}`;
      const record = recordingFiles.get(key);
      if (!record) continue;
      if (record.meetingId !== payload.meetingId) throw new Error("录音会话与会议不匹配。");
      timelineBaseMs = Number(record.timelineBaseMs) || 0;
      record.closing = true;
      await record.writeQueue.catch((error) => {
        record.lastError ??= error instanceof Error ? error : new Error(String(error));
      });
      await record.handle.close().catch((error) => {
        record.lastError ??= error instanceof Error ? error : new Error(String(error));
      });
      if (record.lastError) {
        // Keep the .partial file for diagnostics; do not finalize a corrupted
        // track. Surface the error at the end so the meeting is marked
        // interrupted rather than silently complete.
        errors.push(`${track}: ${record.lastError.message}`);
        recordingFiles.delete(key);
        continue;
      }
      // 依据实际 MIME 类型决定最终扩展名；只有写入了数据的文件才改名归档，
      // 空文件直接清理，避免留下 0 字节的"完整"录音。
      const extension = record.mimeType?.includes("mp4") ? ".m4a" : ".webm";
      const target = record.filePath.replace(/\.partial$/, extension);
      const fileStat = await stat(record.filePath).catch(() => null);
      if (fileStat?.size) {
        await rename(record.filePath, target);
        finalizeAudioPath(payload.sessionId, track, target);
        // 注册为音频资产：录音会议才有「回放」，改名说话人时才有可提取声纹的本地音频。
        // id 用 会话:轨道 保证重试/重放 stop 时幂等更新而不是堆叠重复资产。
        // 时间轴起点只在这条音轨全程连续时可信（refineTracks）；中途断开/重接过的音轨记为未知。
        const trackOffsetMs = Number((payload.refineTracks ?? []).find((item) => item?.track === track)?.offsetMs);
        const offsetKnown = Number.isFinite(trackOffsetMs) && trackOffsetMs >= timelineBaseMs;
        saveAudioAsset({
          id: `${payload.sessionId}:${track}`,
          meetingId: payload.meetingId,
          path: target,
          playbackPath: target,
          track,
          sourceType: "recording",
          originalName: track === "microphone" ? "现场麦克风录音" : "系统声音录音",
          mimeType: record.mimeType,
          byteLength: fileStat.size,
          durationMs: Math.max(0, Math.round(timelineEndMs - (offsetKnown ? trackOffsetMs : timelineBaseMs))),
          timelineOffsetMs: offsetKnown ? trackOffsetMs : undefined
        });
        output[track] = target;
      } else {
        await unlink(record.filePath).catch(() => {});
      }
      recordingFiles.delete(key);
    }
    stopLiveDiarization(payload.meetingId, payload.sessionId);
    const meeting = loadMeeting(payload.meetingId);
    if (meeting) {
      const hasError = errors.length > 0;
      saveMeeting({
        ...meeting,
        status: hasError ? "interrupted" : "complete",
        durationSeconds: payload.durationSeconds,
        notes: hasError
          ? [...meeting.notes, `[${new Date().toISOString()}] 录音未完整写盘：${errors.join("；")}`]
          : meeting.notes,
        updatedAt: new Date().toISOString()
      });
      if (hasError) {
        throw new Error(`录音文件写入未完成：${errors.join("；")}`);
      }
      if (Array.isArray(payload.transcriptionBackfill?.ranges)) {
        enqueueRecordingBackfill(payload.meetingId, payload.sessionId, payload.transcriptionBackfill, output);
      }
      // 回放：只录过一次的线上会议混麦克风与系统两轨；会议里已有别的音频（继续录音）时生成整场回放。
      if (timelineBaseMs > 0) enqueueTimelineMix(payload.meetingId, payload.sessionId, timelineEndMs);
      else enqueueRecordingMixdown(payload.meetingId, payload.sessionId, output, payload.refineTracks ?? [], payload.durationSeconds);
      // 会后精修：只替换时间轴连续的录音各自那一段；未装 Whisper turbo 或关闭时直接跳过。
      const refining = meeting.transcript?.length > 0
        && hasRefinableRecording(payload.meetingId, meeting.transcript)
        && await isRefineAvailable();
      const refined = refining ? enqueuePostMeetingRefine(payload.meetingId) : Promise.resolve();
      // 录音安全落盘后，后台跑本地说话人分离并按声纹簿命名：
      // 线下会议分麦克风轨（房间里所有人）；线上会议「我」已由麦克风轨天然区分，
      // 只分系统音频轨里的远端多人。系统轨须时间轴连续（中途断开/关闭过则偏移不可信，跳过）。
      // 精修会整体替换段落，分离排在精修之后，按精修后的时间轴贴标签。
      const systemTimeline = (payload.refineTracks ?? []).find((item) => item?.track === "system");
      const systemOffsetMs = Number(systemTimeline?.offsetMs);
      const diarizationTarget = meeting.mode === "offline"
        ? output.microphone && { track: "microphone", fallbackOffsetMs: timelineBaseMs }
        : output.system && Number.isFinite(systemOffsetMs) && systemOffsetMs >= 0 && { track: "system" };
      if (diarizationTarget) {
        void refined.then(() => runPostRecordingDiarization(payload.meetingId, diarizationTarget));
      }
      if (refining) return { ...output, refine: "queued" };
    }
    return output;
  });

  // recordings:refine-status — 会议是否正在会后精修（窗口重载后恢复进度显示）。
  trustedHandle("recordings:refine-status", (_event, meetingId) => {
    assertUuid(meetingId, "会议 ID");
    return refineStatus(meetingId);
  });

  // recordings:abort — 放弃录音：排空在途写入后删除 .partial 文件，会议回到 draft 状态。
  trustedHandle("recordings:abort", async (_event, payload) => {
    assertUuid(payload.sessionId, "录音会话 ID");
    assertUuid(payload.meetingId, "会议 ID");
    stopLivePreview();
    stopLiveSpeakers(payload.meetingId);
    stopLiveDiarization(payload.meetingId, payload.sessionId);
    for (const track of ["microphone", "system"]) {
      const key = `${payload.sessionId}:${track}`;
      const record = recordingFiles.get(key);
      if (!record) continue;
      // Drain pending writes before unlinking so an in-flight buffer write
      // cannot race with the close/unlink below.
      await record.writeQueue.catch(() => {});
      await record.handle.close().catch(() => {});
      await unlink(record.filePath).catch(() => {});
      recordingFiles.delete(key);
    }
    const meeting = loadMeeting(payload.meetingId);
    if (meeting) {
      saveMeeting({ ...meeting, status: "draft", updatedAt: new Date().toISOString() });
    }
    return { ok: true };
  });

  // recordings:open — 在系统文件管理器中定位显示该会议的首个录音文件。
  trustedHandle("recordings:open", async (_event, meetingId) => {
    assertUuid(meetingId, "会议 ID");
    const paths = listMeetingAudioPaths(meetingId);
    const target = paths[0];
    if (!target) throw new Error("这场会议还没有可访问的录音文件。");
    shell.showItemInFolder(target);
    return { path: target };
  });

  // recordings:assets — 列出会议音频资产并生成 minuteflow-media:// 播放地址，会议播放器调用。
  trustedHandle("recordings:assets", async (_event, meetingId) => {
    assertUuid(meetingId, "会议 ID");
    const records = listMeetingAudioAssets(meetingId);
    // 旧线上会议只有分轨、没有回放混音：后台补一次，就绪后经 recordings:assets-updated 换源。
    if (legacyMixdownPair(records)) enqueueLegacyMixdown(meetingId);
    const assets = await Promise.all(records.map(async (asset) => {
      const playablePath = asset.playbackPath || asset.path;
      const fileStat = await stat(playablePath).catch(() => null);
      if (!fileStat?.isFile() || fileStat.size <= 0) return null;
      return {
        id: asset.id,
        track: asset.track,
        originalName: asset.originalName,
        durationMs: asset.durationMs,
        url: `minuteflow-media://audio/${asset.id}`
      };
    }));
    return assets.filter(Boolean);
  });

  // recordings:waveform — 播放器时间轴的响度波形。波形只是装饰性信息，失败返回 null，不影响回放。
  trustedHandle("recordings:waveform", async (_event, assetId) => {
    if (!isMediaAssetId(assetId)) throw new Error("音频资产 ID 格式无效。");
    const asset = loadAudioAsset(assetId);
    const ffmpegPath = asset && await managedFfmpegPath();
    if (!ffmpegPath) return null;
    try {
      return await readWaveform({ ffmpegPath, filePath: asset.playbackPath || asset.path });
    } catch (error) {
      if (error?.name !== "AbortError") console.log(`[waveform] ${assetId} 波形生成跳过：${error?.message ?? error}`);
      return null;
    }
  });
}
