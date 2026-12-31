/**
 * 说话人配色：颜色即身份语义，转写、回放时间轴和录音条共用。
 * 自己固定蓝色；录音时分清的人按开口先后各用一种，不撞色；其余按 id 稳定分配；「不确定」没有颜色。
 */
import { UNSURE_SPEAKER } from "../../shared/speakers.mjs";

export const SPEAKER_COLORS = ["blue", "orange", "purple", "green", "teal", "rose"] as const;
export type SpeakerColor = (typeof SPEAKER_COLORS)[number] | "none";

export function speakerColor(id: string): SpeakerColor {
  if (id === UNSURE_SPEAKER.speakerId) return "none";
  if (id === "me") return "blue";
  const voice = /^(remote-)?voice-(\d+)$/.exec(id);
  if (voice) {
    // 线上会议里蓝色留给「我」。
    const first = voice[1] ? 1 : 0;
    return SPEAKER_COLORS[first + ((Number(voice[2]) - 1) % (SPEAKER_COLORS.length - first))];
  }
  const hash = Array.from(id).reduce((total, character) => total + character.charCodeAt(0), 0);
  return SPEAKER_COLORS[1 + (hash % 3)];
}

/** 头像里的一个字：名字取第一个字，「发言人2」取号码，「不确定」是问号。 */
export function speakerInitial(name: string) {
  const trimmed = name.trim();
  if (trimmed === UNSURE_SPEAKER.speakerName) return "?";
  return /^(?:远端)?发言人\s*(\d+)$/.exec(trimmed)?.[1] ?? (trimmed.charAt(0) || "人");
}
