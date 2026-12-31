/** summary:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { listMeetingPages, listModelProfiles, listSummaryRevisions, loadMeeting, loadPreviousTopicMeeting, saveMeeting } from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import { getRollingImportSignal } from "../services/import-queue.mjs";
import { readSecret } from "../services/secrets.mjs";
import {
  generateVisualSummaryWithOpenAICompatible,
  isVisualSummaryProfileVerified,
  refineKeyPointsWithOpenAICompatible
} from "../services/providers.mjs";
import {
  regenerateSummarySectionWithLLM,
  runSummaryPipeline
} from "../services/summary-pipeline.mjs";
import { editSummaryWithLLM } from "../services/summary-edit.mjs";
import { rephraseFollowUp } from "../services/follow-up-rephrase.mjs";
import { correctTranscriptWithLLM } from "../services/transcript-correction.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { buildPageLines } from "../../shared/meeting-pages.mjs";
import { summaryInputBudgetChars } from "../../shared/summary-budget.mjs";
import { activeSummaryRequests, activeVisualSummaryRequests } from "../app/state.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";
import { loadPreferences } from "../app/preferences.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 画面以数据库为准，不经渲染层传来；引导页的示例没有真实会议，自然没有画面。 */
const pagesOf = (meetingId) => (UUID.test(meetingId) ? listMeetingPages(meetingId) : []);

export function registerSummaryIpc() {
  trustedHandle("summary:generate", async (event, payload) => {
    await requireLicense();
    // 入参防御：转写段必须是数组且逐条至少有文本，避免把任意结构喂给模型或规则引擎。
    const input = payload?.input;
    if (!input || !Array.isArray(input.transcript)) {
      throw new Error("总结请求缺少会议上下文。");
    }
    const sanitized = {
      title: String(input.title ?? ""),
      participants: Array.isArray(input.participants) ? input.participants.map((item) => String(item)) : [],
      goals: Array.isArray(input.goals) ? input.goals.map((item) => String(item)) : [],
      notes: Array.isArray(input.notes) ? input.notes.map((item) => String(item)) : [],
      transcript: input.transcript.filter((segment) => segment && typeof segment.text === "string"),
      previousSummary: input.previousSummary ?? {}
    };
    // 议程进展只在会上有用：终稿和导入的录音不问。
    sanitized.agenda = payload.final || payload.importJobId ? [] : sanitized.goals;
    const sourceThroughMs = sanitized.transcript.reduce(
      (maximum, segment) => Math.max(maximum, Number(segment.endMs) || 0),
      0
    );
    const finishedAt = () => new Date().toISOString();
    const profiles = listModelProfiles().filter((item) => item.transport !== "local-summary");
    const profile = resolveProfile(profiles, "llm", payload.profileId);
    if (!profile) throw new Error("请先在「设置 → AI 总结」配置 Ollama 或在线总结模型。");
    const preferences = await loadPreferences();
    const qualityMode = ["fast", "standard", "high"].includes(preferences.processingQuality)
      ? preferences.processingQuality
      : "standard";
    const reviewProfile = preferences.reviewProfileId
      ? profiles.find((item) => item.id === preferences.reviewProfileId && item.kind === "llm")
      : undefined;
    const meetingKey = typeof payload.meetingId === "string" ? payload.meetingId : "default";
    const importSignal = payload.importJobId ? getRollingImportSignal(payload.importJobId, meetingKey) : undefined;
    if (payload.importJobId && !importSignal) throw new DOMException("Import summary aborted", "AbortError");
    const controller = new AbortController();
    const signal = importSignal ? AbortSignal.any([controller.signal, importSignal]) : controller.signal;
    activeSummaryRequests.set(meetingKey, controller);
    try {
      // 用户主动生成会后终稿纪要时（非极速模式、非导入队列内滚动请求），
      // 若该会议尚未执行过 AI 语义校对，先带完整热词 + 拼音模糊音召回洗一遍转写稿，
      // 再基于干净的转写生成终稿纪要（不涉及录音停止自动调用，零额外 Keychain 弹窗）。
      const isUuidMeeting = UUID.test(meetingKey);
      if (
        Boolean(payload.final)
        && !payload.importJobId
        && qualityMode !== "fast"
        && isUuidMeeting
        && sanitized.transcript.length > 0
      ) {
        const storedMeeting = loadMeeting(meetingKey);
        const alreadyCorrected = Boolean(storedMeeting?.transcript?.some((seg) => seg.corrected));
        if (storedMeeting && !alreadyCorrected) {
          const correctionProfile = (preferences.correctionProfileId
            ? profiles.find((item) => item.id === preferences.correctionProfileId && item.kind === "llm")
            : null) ?? profile;
          try {
            const correction = await correctTranscriptWithLLM(
              correctionProfile,
              correctionProfile.transport === "ollama" ? "" : readSecret(correctionProfile.secretId),
              { ...storedMeeting, ...sanitized, transcript: sanitized.transcript },
              {
                globalGlossary: preferences.glossary ?? [],
                selectedDomains: preferences.hotwordDomains ?? [],
                signal
              }
            );
            signal.throwIfAborted();
            if (correction.correctedCount > 0) {
              const inputTextById = new Map(sanitized.transcript.map((seg) => [seg.id, seg.text]));
              const correctedMap = new Map(correction.transcript.map((seg) => [seg.id, seg]));
              sanitized.transcript = sanitized.transcript.map((seg) => {
                const next = correctedMap.get(seg.id);
                if (!next || !next.corrected || inputTextById.get(seg.id) !== seg.text) return seg;
                return { ...seg, rawText: seg.rawText ?? seg.text, text: next.text, corrected: true };
              });
              const latestStored = loadMeeting(meetingKey) || storedMeeting;
              const mergedStoredTranscript = latestStored.transcript.map((seg) => {
                const next = correctedMap.get(seg.id);
                if (!next || !next.corrected || inputTextById.get(seg.id) !== seg.text) return seg;
                return { ...seg, rawText: seg.rawText ?? seg.text, text: next.text, corrected: true };
              });
              const savedMeeting = saveMeeting({ ...latestStored, transcript: mergedStoredTranscript });
              if (!event.sender.isDestroyed()) {
                event.sender.send("imports:meeting-updated", savedMeeting);
              }
            }
          } catch (error) {
            if (signal.aborted) throw error;
            console.warn("[summary] 终稿前自动转写校对跳过，继续生成纪要：", error instanceof Error ? error.message : error);
          }
        }
      }

      const summary = await runSummaryPipeline(
        profile,
        profile.transport === "ollama" ? "" : readSecret(profile.secretId),
        { ...sanitized, pages: pagesOf(meetingKey) },
        {
          final: Boolean(payload.final),
          previousMeeting: payload.final && isUuidMeeting ? loadPreviousTopicMeeting(meetingKey) : undefined,
          qualityMode,
          reviewProfile,
          reviewApiKey: reviewProfile ? (reviewProfile.transport === "ollama" ? "" : readSecret(reviewProfile.secretId)) : undefined,
          signal,
          onOutput: () => {
            if (!event.sender.isDestroyed()) event.sender.send("summary:output", meetingKey);
          }
        }
      );
      signal.throwIfAborted();
      if (importSignal && getRollingImportSignal(payload.importJobId, meetingKey) !== importSignal) {
        throw new DOMException("Import summary aborted", "AbortError");
      }
      return { ...summary, updatedAt: finishedAt(), changedBy: payload.final ? "generate" : "rolling", generationMode: "online", sourceThroughMs, stale: false };
    } finally {
      if (activeSummaryRequests.get(meetingKey) === controller) activeSummaryRequests.delete(meetingKey);
    }
  });

  // summary:regenerate-section — 局部重生成单个讨论议题章节（付费功能）：
  // 仅更新 discussionSections[sectionIndex]，不影响其他已确认章节和手动锁定条目。
  trustedHandle("summary:regenerate-section", async (_event, payload) => {
    await requireLicense();
    const meetingId = typeof payload?.meetingId === "string" ? payload.meetingId : "";
    const sectionIndex = Number(payload?.sectionIndex);
    assertUuid(meetingId, "会议 ID");
    const meeting = loadMeeting(meetingId);
    if (!meeting) throw new Error("未找到会议记录。");
    const llmProfiles = listModelProfiles().filter((item) => item.kind === "llm" && item.transport !== "local-summary");
    const profile = resolveProfile(llmProfiles, "llm", payload?.profileId);
    if (!profile) throw new Error("请先在「设置 → AI 总结」配置 Ollama 或在线总结模型。");
    const controller = new AbortController();
    activeSummaryRequests.set(meetingId, controller);
    try {
      const section = await regenerateSummarySectionWithLLM(
        profile,
        profile.transport === "ollama" ? "" : readSecret(profile.secretId),
        { meeting, sectionIndex, pages: pagesOf(meetingId), signal: controller.signal }
      );
      const latest = loadMeeting(meetingId) || meeting;
      const sections = Array.isArray(latest.summary?.discussionSections)
        ? [...latest.summary.discussionSections]
        : [];
      if (sectionIndex < 0 || sectionIndex >= sections.length) {
        throw new Error("目标议题章节已变更，请重试。");
      }
      sections[sectionIndex] = section;
      const saved = saveMeeting({
        ...latest,
        summary: {
          ...latest.summary,
          discussionSections: sections,
          changedBy: "section",
          updatedAt: new Date().toISOString()
        }
      });
      return { meeting: saved, section };
    } finally {
      if (activeSummaryRequests.get(meetingId) === controller) activeSummaryRequests.delete(meetingId);
    }
  });

  // summary:edit — 按一句话修改纪要。只返回逐条修改，接受后由渲染层写入；
  // 纪要取渲染层当前的内容（可能有还没落盘的编辑），转写以数据库为准。
  trustedHandle("summary:edit", async (_event, payload) => {
    await requireLicense();
    const meeting = loadMeeting(payload.meetingId);
    if (!meeting) throw new Error("未找到会议记录。");
    const profile = resolveProfile(listModelProfiles().filter((item) => item.transport !== "local-summary"), "llm", payload.profileId);
    if (!profile) throw new Error("请先在「设置 → AI 总结」配置 Ollama 或在线总结模型。");
    const controller = new AbortController();
    activeSummaryRequests.get(meeting.id)?.abort();
    activeSummaryRequests.set(meeting.id, controller);
    try {
      return await editSummaryWithLLM(profile, profile.transport === "ollama" ? "" : readSecret(profile.secretId), {
        summary: payload.summary,
        transcript: meeting.transcript,
        pages: buildPageLines(pagesOf(meeting.id), { maxChars: Math.floor(summaryInputBudgetChars(profile) * 0.3) }),
        instruction: payload.instruction,
        signal: controller.signal
      });
    } finally {
      if (activeSummaryRequests.get(meeting.id) === controller) activeSummaryRequests.delete(meeting.id);
    }
  });

  // summary:rephrase — 给要发出去的话换个说法。只发这段话本身，不发转写。
  trustedHandle("summary:rephrase", async (_event, { message, instruction, people, profileId }) => {
    await requireLicense();
    const profile = resolveProfile(listModelProfiles().filter((item) => item.transport !== "local-summary"), "llm", profileId);
    if (!profile) throw new Error("请先在「设置 → AI 总结」配置 Ollama 或在线总结模型。");
    return rephraseFollowUp(profile, profile.transport === "ollama" ? "" : readSecret(profile.secretId), {
      message, instruction, people: people ?? [], signal: AbortSignal.timeout(120_000)
    });
  });

  // summary:refine-key-points — 「AI 深度提炼关键结论」：读整份纪要 + 转录，
  // 用专门的归纳提示词只重炼关键结论这一节。刻意不复用 summary:generate 的整篇结果，
  // 避免覆盖用户手改过的概览/决策/行动项；也不做本地降级——本机规则正是粗劣结论的来源，
  // 提炼失败就直接告诉用户，让用户决定重试或换模型。
  trustedHandle("summary:refine-key-points", async (_event, payload) => {
    await requireLicense();
    const input = payload?.input;
    if (!input || !Array.isArray(input.transcript) || !input.transcript.length) {
      throw new Error("会议还没有可归纳的转写内容，无法深度提炼。");
    }
    const sanitized = {
      title: String(input.title ?? ""),
      participants: Array.isArray(input.participants) ? input.participants.map((item) => String(item)) : [],
      goals: Array.isArray(input.goals) ? input.goals.map((item) => String(item)) : [],
      notes: Array.isArray(input.notes) ? input.notes.map((item) => String(item)) : [],
      transcript: input.transcript.filter((segment) => segment && typeof segment.text === "string"),
      previousSummary: input.previousSummary ?? {}
    };
    const profiles = listModelProfiles();
    const profile = profiles.find((item) => item.id === payload.profileId && item.kind === "llm")
      ?? profiles.find((item) => item.isDefault && item.kind === "llm" && item.transport !== "local-summary");
    if (!profile || profile.transport === "local-summary") {
      throw new Error("请先在「设置 → AI 总结」配置在线总结模型，再用 AI 深度提炼关键结论。");
    }
    const meetingKey = typeof payload.meetingId === "string" ? payload.meetingId : "default";
    const controller = new AbortController();
    activeSummaryRequests.set(meetingKey, controller);
    try {
      const result = await refineKeyPointsWithOpenAICompatible(
        profile,
        readSecret(profile.secretId),
        { ...sanitized, pages: pagesOf(meetingKey) },
        controller.signal
      );
      return {
        keyPoints: result.keyPoints,
        keyPointTimes: result.keyPointTimes ?? [],
        keyPointHeadlines: result.keyPointHeadlines ?? [],
        pageEvidence: result.pageEvidence ?? [],
        generationMode: "online",
        updatedAt: new Date().toISOString()
      };
    } finally {
      if (activeSummaryRequests.get(meetingKey) === controller) activeSummaryRequests.delete(meetingKey);
    }
  });

  // summary:generate-visual — 仅用已保存的普通纪要重试视觉版，不读取或上传完整转录。
  trustedHandle("summary:generate-visual", async (_event, payload) => {
    await requireLicense();
    const profile = listModelProfiles().find((item) => item.id === payload?.profileId && item.kind === "llm");
    if (!profile || !isVisualSummaryProfileVerified(profile)) {
      throw new Error("当前总结模型尚未通过视觉纪要能力验证，请先在设置中开启并测试连接。");
    }
    const meetingKey = typeof payload?.meetingId === "string" ? payload.meetingId : "default";
    const controller = new AbortController();
    activeVisualSummaryRequests.get(meetingKey)?.abort();
    activeVisualSummaryRequests.set(meetingKey, controller);
    try {
      return await generateVisualSummaryWithOpenAICompatible(
        profile,
        readSecret(profile.secretId),
        {
          title: String(payload?.title ?? ""),
          participants: Array.isArray(payload?.participants) ? payload.participants.map(String) : [],
          summary: payload?.summary ?? {}
        },
        controller.signal
      );
    } finally {
      if (activeVisualSummaryRequests.get(meetingKey) === controller) activeVisualSummaryRequests.delete(meetingKey);
    }
  });

  // summary:revisions — 这场会议留下的纪要版本。恢复由渲染层写回，当前这份会照常留成新版本。
  trustedHandle("summary:revisions", (_event, meetingId) => {
    return listSummaryRevisions(meetingId);
  });

  // summary:cancel — 取消一场会议进行中的总结请求（含普通纪要与视觉纪要，无付费墙）。
  trustedHandle("summary:cancel", (_event, meetingId) => {
    if (typeof meetingId === "string") {
      activeSummaryRequests.get(meetingId)?.abort();
      activeVisualSummaryRequests.get(meetingId)?.abort();
    }
    return { ok: true };
  });
}
