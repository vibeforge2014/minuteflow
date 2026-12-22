/** 说话人配色：自己固定蓝色，其余按 id 哈希稳定分配橙/紫/绿（颜色即身份语义，转写与回放时间轴共用）。 */
export const SPEAKER_COLORS = ["blue", "orange", "purple", "green"] as const;
export type SpeakerColor = (typeof SPEAKER_COLORS)[number];

export function speakerColor(id: string): SpeakerColor {
  if (id === "me") return "blue";
  const hash = Array.from(id).reduce((total, character) => total + character.charCodeAt(0), 0);
  return SPEAKER_COLORS[1 + (hash % (SPEAKER_COLORS.length - 1))];
}
