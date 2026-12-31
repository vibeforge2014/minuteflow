/** transcription:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { resolveTranscriptionLanguage } from "../../shared/transcription-options.mjs";
import { screenTerms } from "../../shared/meeting-pages.mjs";
import { randomUUID } from "node:crypto";
import {
  listMeetingAudioAssets,
  listMeetingPages,
  listModelProfiles,
  loadMeeting,
  saveMeeting,
  saveSpeechTiming
} from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import { readSecret } from "../services/secrets.mjs";
import { transcribeRemote } from "../services/providers.mjs";
import { filterTranscriptionResult } from "../services/transcription-filter.mjs";
import { snapTranscriptionResult } from "../services/hotword-snap.mjs";
import {
  enhanceTranscriptionAudio,
  normalizeRemoteTranscriptionAudio
} from "../services/transcription-audio.mjs";
import { isNonSpeechWav } from "../services/speech-activity.mjs";
import { isSilenceSkipEnabled } from "../services/audio-quality.mjs";
import { withSegmentConfidence } from "../services/transcript-confidence.mjs";
import {
  resolveChunkLanguage,
  transcriptionLanguageForEngine
} from "../services/transcription-prompt.mjs";
import { extractMeetingVocabulary } from "../services/hotwords.mjs";
import { learnedGlossaryForMeeting } from "../app/topic-vocabulary.mjs";
import { correctTranscriptWithLLM } from "../services/transcript-correction.mjs";
import { retranscribeSingleSegment } from "../services/segment-retranscribe.mjs";
import { transcribeWithAppleSpeech } from "../services/apple-speech.mjs";
import { managedFfmpegPath } from "../services/local-models.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { decodeLivePreview, startLivePreview } from "../services/live-preview.mjs";
import { labelLiveSpeakers, nameLiveSpeaker, pushLiveSpeakers, startLiveSpeakers } from "../services/live-speakers.mjs";
import { timingFromResult } from "../services/speech-timing.mjs";
import { getLiveDiarizationSession } from "../services/live-diarization-runtime.mjs";
import { splitTimedTranscriptText } from "../services/transcript-grouping.mjs";
import {
  localModelDirectory,
  transcribeLocally,
  LOCAL_TRANSCRIPTION_TRANSPORTS,
  resolveLocalTranscriptionProfile
} from "../app/local-transcription.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";
import { loadPreferences } from "../app/preferences.mjs";
import { recordingFiles } from "../app/state.mjs";

/** 预览只服务于正在录音的会议；能录音就已经过授权检查，不再逐次验证。 */
function assertRecording(meetingId) {
  assertUuid(meetingId, "会议 ID");
  for (const record of recordingFiles.values()) if (record.meetingId === meetingId && !record.closing) return;
  throw new Error("这场会议没有在录音。");
}

export function registerTranscriptionIpc() {
  // transcription:chunk — 对一小段音频执行转录（付费功能）：本地 transport 先做就绪
  // 检查再分派本地运行时，远程走 transcribeRemote；说话人先按轨粗分为"我/远端发言人"，
  // 配置了分离模型时再对多人音轨（线下麦克风/线上系统音频）逐块聚类细分。
  trustedHandle("transcription:chunk", async (_event, payload) => {
    const speakerSession = payload.track === "microphone" || payload.track === "system"
      ? getLiveDiarizationSession(payload.meetingId)
      : undefined;
    await requireLicense();
    const profiles = listModelProfiles();
    const profile = profiles.find((item) => item.id === payload.profileId && item.kind === "stt");
    if (!profile) throw new Error("[STT_NOT_READY] 尚未配置转录模型。请在转录设置中选择模型后重试。");
    const audio = Buffer.from(payload.data);
    const isAppleSpeech = profile.transport === "apple-speech";
    const isLocal = LOCAL_TRANSCRIPTION_TRANSPORTS.includes(profile.transport);
    const localProfile = isLocal
      ? await resolveLocalTranscriptionProfile(profile)
      : profile;
    // auto 不能原样下发：whisper.cpp 认 -l auto，Python Whisper 与远程网关会把它当
    // 非法语言代码。空串由各引擎转换为自己的自动检测选项。
    const preferences = await loadPreferences();
    const engineLanguage = transcriptionLanguageForEngine(resolveTranscriptionLanguage(payload.language, profile.options, preferences.transcriptionLanguage));
    const meetingContext = typeof payload.meetingId === "string" && payload.meetingId
      ? loadMeeting(payload.meetingId)
      : null;
    const { hotwords: effectiveGlossary, aliases: effectiveAliases } = extractMeetingVocabulary({
      title: meetingContext?.title,
      participants: meetingContext?.participants,
      goals: meetingContext?.goals,
      notes: meetingContext?.notes,
      notesMarkdown: meetingContext?.notesMarkdown,
      globalGlossary: preferences.glossary ?? [],
      extraGlossary: Array.isArray(payload.glossary) ? payload.glossary : [],
      learnedGlossary: learnedGlossaryForMeeting(meetingContext, preferences),
      selectedDomains: preferences.hotwordDomains ?? []
    });
    // 在入口统一归一化成 16k 单声道 WAV：远程网关需要可读的时长元数据、
    // Apple Speech 不读 WebM、sherpa 只吃 WAV。更重要的是，只有这样所有引擎才能
    // 共用同一份 PCM 做静音门限，也才能让音质增强覆盖 Whisper / 在线服务。
    let ffmpegPath;
    let prepared = { audio, fileName: payload.fileName };
    let normalizedWav = false;
    try {
      ffmpegPath = await managedFfmpegPath();
      const normalized = await normalizeRemoteTranscriptionAudio(audio, payload.fileName, ffmpegPath);
      prepared = { audio: normalized.audio, fileName: normalized.fileName };
      normalizedWav = /\.wav$/i.test(prepared.fileName);
    } catch (error) {
      // 音频组件缺失时不能连本地引擎一起拖垮：保留原始块，各分支按原路径处理。
      console.warn("[stt] 实时音频归一化不可用，回退原始块：", error instanceof Error ? error.message : error);
    }
    const silent = normalizedWav && await isNonSpeechWav(prepared.audio);
    if (silent && isSilenceSkipEnabled()) {
      // 会议里的停顿会被 Whisper 补成「谢谢观看」等幻觉文字；静音块直接出空结果。
      // 时间轴与按序提交由渲染层维持，空结果不会留下缺口。
      return { segments: [], outcome: "silent" };
    }
    if (normalizedWav) {
      prepared.audio = await enhanceTranscriptionAudio(prepared.audio, ffmpegPath);
    }
    let rawResult;
    if (isAppleSpeech) {
      // 系统识别器的 no_speech 只是模型判断，PCM 未确认静音时仍记录为待补转。
      try {
        rawResult = await transcribeWithAppleSpeech(
          profile,
          prepared.audio,
          prepared.fileName,
          engineLanguage,
          effectiveGlossary,
          {
            // 复用入口已解析的组件路径；已是 WAV 时该函数原样返回，不重复转码。
            prepareAudio: async (buffer, name) =>
              normalizeRemoteTranscriptionAudio(buffer, name, ffmpegPath),
            allowServer: profile.options?.allowServer === true
          }
        );
      } catch (error) {
        if (error?.appleSpeechCode === "no_speech") {
          rawResult = { text: "", segments: [] };
        } else {
          throw error;
        }
      }
    } else if (isLocal) {
      rawResult = await transcribeLocally(localProfile, prepared.audio, prepared.fileName, engineLanguage, effectiveGlossary, payload.previousText);
    } else {
      // 部分 New API / OpenAI 兼容网关会先解析时长计费再进入 Whisper，无 Duration
      // 元数据的短 WebM 会被直接 500；归一化已在入口完成，这里只在它失败时重试一次。
      const remoteAudio = normalizedWav
        ? prepared
        : await normalizeRemoteTranscriptionAudio(audio, payload.fileName, await managedFfmpegPath());
      rawResult = await transcribeRemote(
        profile,
        readSecret(profile.secretId),
        remoteAudio.audio,
        remoteAudio.fileName,
        engineLanguage,
        effectiveGlossary,
        undefined,
        payload.previousText ?? ""
      );
    }
    // 逐字时间取自改字之前的结果；按说话人切段时再和改过的文字逐字对齐。
    const filtered = filterTranscriptionResult(rawResult);
    const timing = timingFromResult(filtered);
    // 热词归位：读音或拼写与术语对得上的片段改成标准写法，所有引擎共用。
    // 画面上出现过的专名只在这里用，不进 Whisper 提示词：提示词里的词越多，越容易照抄。
    const snapTerms = meetingContext ? screenTerms(listMeetingPages(meetingContext.id)) : [];
    const result = withSegmentConfidence(snapTranscriptionResult(filtered, [...effectiveGlossary, ...snapTerms], effectiveAliases));
    const resolvedLanguage = resolveChunkLanguage({
      configured: engineLanguage,
      resultLanguage: result.language,
      text: result.text || (result.segments ?? []).map((segment) => segment.text).join("")
    });
    const chunkDurationMs = Math.max(1, payload.endMs - payload.startMs);
    const sourceSegments = result.segments?.length
      ? result.segments
      : result.text.trim()
        ? [{ startMs: 0, endMs: chunkDurationMs, text: result.text, confidence: result.confidence }]
        : [];
    const defaultSpeakerId = payload.track === "microphone" ? "me" : "remote";
    const defaultSpeakerName = payload.track === "microphone" ? "我" : "远端发言人";
    let fragmentIndex = 0;
    const relativeSegments = sourceSegments.flatMap((segment) => {
      const relativeStartMs = Math.max(0, Math.min(Math.max(0, chunkDurationMs - 1), Number(segment.startMs) || 0));
      const relativeEndMs = Math.max(
        relativeStartMs + 1,
        Math.min(chunkDurationMs, Number(segment.endMs) || chunkDurationMs)
      );
      return splitTimedTranscriptText(segment.text, relativeStartMs, relativeEndMs).map((fragment) => ({
        id: `${payload.meetingId || randomUUID()}:live:${payload.track}:${payload.startMs}:${fragmentIndex++}`,
        startMs: fragment.startMs,
        endMs: fragment.endMs,
        speakerId: defaultSpeakerId,
        speakerName: defaultSpeakerName,
        text: fragment.text,
        status: "final",
        track: payload.track,
        ...(segment.confidence === undefined ? {} : { confidence: segment.confidence })
      }));
    }).filter((segment) => segment.text.trim());

    // 直播说话人标注：线下会议的麦克风轨上坐着房间里所有人，线上会议的系统音频轨
    // 上是远端所有人（本机「我」由麦克风轨天然区分，不参与聚类）。
    // 按 2.2s 子窗检测块内是否有人突然插话，单人块沿用整块高置信聚类，
    // 混合插话块按子窗轮次切分贴标且不污染原质心；任何失败都回退按轨标签。
    let labeledRelative = relativeSegments;
    const shiftTiming = (offsetMs) => (timing ? { ...timing, at: timing.at.map((time) => time + offsetMs) } : null);
    // 正在边录边分清人时直接用它的结果；没有才逐块比声纹。
    const known = meetingContext ? await labelLiveSpeakers(
      meetingContext.id, payload.track,
      relativeSegments.map((segment) => ({ ...segment, startMs: segment.startMs + payload.startMs, endMs: segment.endMs + payload.startMs })),
      shiftTiming(payload.startMs)
    ) : null;
    if (known) {
      labeledRelative = known.map((segment) => ({ ...segment, startMs: segment.startMs - payload.startMs, endMs: segment.endMs - payload.startMs }));
    } else if (speakerSession && relativeSegments.length && normalizedWav) {
      try {
        const diarizationProfile = resolveProfile(listModelProfiles(), "diarization");
        const meetingForLabel = diarizationProfile ? loadMeeting(payload.meetingId) : null;
        const diarizedTrack = meetingForLabel?.mode === "offline" ? "microphone" : "system";
        if (diarizationProfile?.options?.embeddingModelPath && meetingForLabel && payload.track === diarizedTrack) {
          const labeled = await speakerSession.label(prepared.audio, relativeSegments, diarizationProfile.options.embeddingModelPath, payload.track, timing);
          if (labeled?.length) labeledRelative = labeled;
        }
      } catch (error) {
        console.warn("[live-diarization] 逐块标注跳过：", error instanceof Error ? error.message : error);
      }
    }

    if (timing && meetingContext) {
      saveSpeechTiming(meetingContext.id, payload.track, payload.startMs, payload.endMs, shiftTiming(payload.startMs));
    }
    const segments = labeledRelative.map((fragment) => ({
      ...fragment,
      startMs: payload.startMs + fragment.startMs,
      endMs: Math.min(payload.endMs, payload.startMs + fragment.endMs)
    }));
    return {
      segments,
      outcome: segments.length ? "recognized" : silent ? "silent" : "unrecognized",
      ...(resolvedLanguage ? { language: resolvedLanguage } : {})
    };
  });

  // transcription:preview-start — 录音开始时询问能不能边说边出字；装了 Paraformer 就先载入模型。
  trustedHandle("transcription:preview-start", (_event, payload) => {
    assertRecording(payload.meetingId);
    return startLivePreview({ modelDirectory: localModelDirectory(), profiles: listModelProfiles() });
  });

  // transcription:preview — 识别正在说的这一块（16 kHz 单声道采样）。只在本机进行，结果不写入会议。
  trustedHandle("transcription:preview", (_event, payload) => {
    assertRecording(payload.meetingId);
    return decodeLivePreview(payload.samples);
  });

  // transcription:speakers-start — 录音开始时询问能不能边录边分清谁在说话（装了可选模型才行）。
  trustedHandle("transcription:speakers-start", (event, payload) => {
    assertRecording(payload.meetingId);
    return startLiveSpeakers({
      meetingId: payload.meetingId,
      track: payload.track,
      modelPath: resolveProfile(listModelProfiles(), "diarization")?.options?.turnModelPath,
      transcript: loadMeeting(payload.meetingId)?.transcript,
      onActivity: (activity) => {
        if (!event.sender.isDestroyed()) event.sender.send("transcription:speaker-activity", activity ?? { meetingId: payload.meetingId, ended: true });
      }
    });
  });

  // transcription:speakers — 送来刚录到的一小段声音（16 kHz 单声道采样）。只在本机判断，不落盘。
  trustedHandle("transcription:speakers", (_event, payload) => pushLiveSpeakers(payload.meetingId, payload));

  // transcription:name-speaker — 录音时给一个人写了名字，之后的转写直接用它。
  trustedHandle("transcription:name-speaker", (_event, payload) => nameLiveSpeaker(payload.meetingId, payload));

  // transcription:correct — 对指定会议的定稿转写执行受控 LLM 语义纠错（付费功能）：
  // 结合动态热词与上下文修复同音/术语错别字，带数值与否定极性护栏，保留原稿 rawText。
  trustedHandle("transcription:correct", async (_event, payload) => {
    await requireLicense();
    const meetingId = typeof payload?.meetingId === "string" ? payload.meetingId : "";
    assertUuid(meetingId, "会议 ID");
    const meeting = loadMeeting(meetingId);
    if (!meeting) throw new Error("未找到要校对的会议。");
    if (!meeting.transcript.some((seg) => seg.status !== "provisional" && seg.text.trim())) {
      throw new Error("当前会议暂无可校对的转写内容。");
    }
    const preferences = await loadPreferences();
    const llmProfiles = listModelProfiles().filter((item) => item.kind === "llm" && item.transport !== "local-summary");
    const profile = resolveProfile(llmProfiles, "llm", payload?.profileId || preferences.correctionProfileId || undefined);
    if (!profile) throw new Error("请先在「设置 → AI 总结」配置 Ollama 或在线总结模型，再使用 AI 校对。");
    const result = await correctTranscriptWithLLM(
      profile,
      profile.transport === "ollama" ? "" : readSecret(profile.secretId),
      meeting,
      {
        globalGlossary: [...(preferences.glossary ?? []), ...learnedGlossaryForMeeting(meeting, preferences)],
        selectedDomains: preferences.hotwordDomains ?? []
      }
    );
    const inputTextById = new Map(meeting.transcript.map((seg) => [seg.id, seg.text]));
    const latest = loadMeeting(meetingId) || meeting;
    let saved = latest;
    if (result.correctedCount > 0) {
      const correctedMap = new Map(result.transcript.map((seg) => [seg.id, seg]));
      const mergedTranscript = latest.transcript.map((seg) => {
        const next = correctedMap.get(seg.id);
        if (!next || !next.corrected || inputTextById.get(seg.id) !== seg.text) return seg;
        return { ...seg, rawText: seg.rawText ?? seg.text, text: next.text, corrected: true };
      });
      saved = saveMeeting({
        ...latest,
        transcript: mergedTranscript,
        summary: { ...latest.summary, stale: true }
      });
    }
    return {
      meeting: saved,
      correctedCount: result.correctedCount,
      rejectedCount: result.rejectedCount,
      phoneticHitCount: result.phoneticHitCount,
      llmCalls: result.llmCalls,
      durationMs: result.durationMs
    };
  });

  // transcription:retranscribe-segment — 局部单段重识别（付费功能）：
  // 只裁剪目标段落前后带 0.8s 缓冲的归档音频，用热词和前文上下文重新识别并回填。
  trustedHandle("transcription:retranscribe-segment", async (_event, payload) => {
    await requireLicense();
    const meetingId = typeof payload?.meetingId === "string" ? payload.meetingId : "";
    const segmentId = typeof payload?.segmentId === "string" ? payload.segmentId.trim() : "";
    assertUuid(meetingId, "会议 ID");
    if (!segmentId) throw new Error("缺少要重识别的段落 ID。");
    const meeting = loadMeeting(meetingId);
    if (!meeting) throw new Error("未找到会议记录。");
    const profiles = listModelProfiles();
    const sttProfile = resolveProfile(profiles, "stt", payload?.sttProfileId);
    if (!sttProfile) throw new Error("请先在「设置 → 语音转录」配置可用的转录模型。");
    const isAppleSpeech = sttProfile.transport === "apple-speech";
    const isLocal = LOCAL_TRANSCRIPTION_TRANSPORTS.includes(sttProfile.transport);
    const resolvedProfile = isLocal ? await resolveLocalTranscriptionProfile(sttProfile) : sttProfile;
    const preferences = await loadPreferences();
    const engineLanguage = transcriptionLanguageForEngine(
      resolveTranscriptionLanguage(undefined, resolvedProfile.options, preferences.transcriptionLanguage)
    );
    const { hotwords, aliases } = extractMeetingVocabulary({
      title: meeting.title,
      participants: meeting.participants,
      goals: meeting.goals,
      notes: meeting.notes,
      notesMarkdown: meeting.notesMarkdown,
      transcript: meeting.transcript,
      globalGlossary: preferences.glossary ?? [],
      learnedGlossary: learnedGlossaryForMeeting(meeting, preferences),
      selectedDomains: preferences.hotwordDomains ?? []
    });
    const ffmpegPath = await managedFfmpegPath();
    const assets = listMeetingAudioAssets(meetingId).filter((asset) => asset.sourceType !== "mixdown");
    const outcome = await retranscribeSingleSegment({
      meeting,
      segmentId,
      assets,
      ffmpegPath,
      hotwords,
      aliases,
      snapTerms: screenTerms(listMeetingPages(meetingId)),
      language: engineLanguage,
      transcribeWav: async ({ audio, fileName, language, glossary, previousText }) => {
        if (isAppleSpeech) {
          return transcribeWithAppleSpeech(resolvedProfile, audio, fileName, language, glossary, {
            allowServer: resolvedProfile.options?.allowServer === true
          });
        }
        if (isLocal) {
          return transcribeLocally(resolvedProfile, audio, fileName, language, glossary, previousText);
        }
        return transcribeRemote(
          resolvedProfile,
          readSecret(resolvedProfile.secretId),
          audio,
          fileName,
          language,
          glossary,
          undefined,
          previousText
        );
      }
    });
    const latest = loadMeeting(meetingId) || meeting;
    const mergedTranscript = latest.transcript.map((seg) => (seg.id === segmentId ? outcome.segment : seg));
    const saved = saveMeeting({
      ...latest,
      transcript: mergedTranscript,
      summary: { ...latest.summary, stale: true }
    });
    return { meeting: saved, segment: outcome.segment };
  });
}
