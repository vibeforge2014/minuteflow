/** voiceprints:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { stat } from "node:fs/promises";
import {
  listMeetingAudioAssets,
  listModelProfiles,
  listVoiceprintPeople,
  loadMeeting,
  renameVoiceprintPerson,
  saveVoiceprintSample,
  deleteVoiceprintPerson
} from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import { requireLicense } from "../services/licensing.mjs";
import { extractVoiceprintEmbedding, voiceprintModelKey } from "../services/diarization.mjs";
import { assertUuid, trustedHandle } from "../app/guards.mjs";
import { isUnsureSpeaker } from "../../shared/speakers.mjs";

/** 从会议的本地录音里取这个人的声音，记进本机声纹簿。 */
export async function enrollSpeaker(meeting, speakerId, name) {
  const intervals = meeting.transcript
    .filter((segment) => segment.speakerId === speakerId && segment.status === "final")
    .map((segment) => ({ startMs: segment.startMs, endMs: segment.endMs }));
  if (!intervals.length) throw new Error("这个发言人还没有可用于学习的定稿语音。");
  const profile = resolveProfile(listModelProfiles(), "diarization");
  if (!profile) throw new Error("请先配置并启用说话人分离模型，再记住发言人。");
  const modelKey = voiceprintModelKey(profile);
  if (!modelKey) throw new Error("说话人分离档案缺少 3D-Speaker 模型。");

  // 声纹只从原始分轨提取：混音里叠着另一方的声音。
  const assets = listMeetingAudioAssets(meeting.id).filter((candidate) => candidate.sourceType !== "mixdown");
  const preferredTrack = meeting.transcript.find((segment) => segment.speakerId === speakerId)?.track;
  const asset = assets.find((candidate) => candidate.sourceType === "import" && candidate.track === "mixed")
    || assets.find((candidate) => candidate.track === preferredTrack)
    || assets.find((candidate) => candidate.track === "mixed")
    || assets[0];
  const audioPath = asset?.playbackPath || asset?.path;
  const audioStat = audioPath ? await stat(audioPath).catch(() => null) : null;
  if (!audioPath || !audioStat?.isFile() || audioStat.size <= 0) {
    throw new Error("找不到可提取声纹的本地音频；请先完成录音导入与说话人分离。");
  }
  const embedding = await extractVoiceprintEmbedding(profile, audioPath, intervals);
  saveVoiceprintSample({
    name,
    modelKey,
    embedding,
    sourceMeetingId: meeting.id,
    sourceSpeakerId: speakerId
  });
}

export function registerVoiceprintsIpc() {
  // voiceprints:* — 本地声纹簿。IPC 只返回姓名与样本数；实际向量始终留在主进程数据库中。
  trustedHandle("voiceprints:list", () => listVoiceprintPeople());

  trustedHandle("voiceprints:forget", (_event, name) => {
    const normalized = typeof name === "string" ? name.trim() : "";
    if (!normalized || normalized.length > 80) throw new Error("声纹姓名格式无效。");
    return deleteVoiceprintPerson(normalized);
  });

  // 声纹簿内改名：只影响后续会议的自动命名，历史会议转写保持原样。
  trustedHandle("voiceprints:rename", (_event, fromName, toName) => {
    const from = typeof fromName === "string" ? fromName.trim() : "";
    const to = typeof toName === "string" ? toName.trim() : "";
    if (!from || !to || from === to || to.length > 80) throw new Error("声纹姓名格式无效。");
    const result = renameVoiceprintPerson(from, to);
    if (!result.renamed) throw new Error(`声纹簿中没有“${from}”。`);
    return result;
  });

  trustedHandle("voiceprints:enroll", async (_event, payload) => {
    await requireLicense();
    assertUuid(payload?.meetingId, "会议 ID");
    const speakerId = typeof payload?.speakerId === "string" ? payload.speakerId.trim() : "";
    const name = typeof payload?.name === "string" ? payload.name.trim() : "";
    if (!speakerId || speakerId.length > 120 || isUnsureSpeaker({ speakerId }) || !name || name.length > 80) {
      throw new Error("发言人信息格式无效。");
    }
    const meeting = loadMeeting(payload.meetingId);
    if (!meeting) throw new Error("会议不存在。");
    await enrollSpeaker(meeting, speakerId, name);
    return {
      learned: true,
      name,
      sampleCount: listVoiceprintPeople().find((person) => person.name === name)?.sampleCount ?? 1
    };
  });
}
