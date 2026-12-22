// 画面与配乐共用的时间表（秒）。100 BPM：一拍 0.6 秒，一小节 2.4 秒。改时刻只改这里。
export const BEAT = 0.6;
// 分镜写在同一条时间轴上，正片取其中 START–END；START 落在小节线上，重拍才对得齐。
export const START = 2.4;
export const END = 47.4;
export const DURATION = END - START;
/** 声谱在时间轴 0 点之前先跑的行数：地形一露面就有纵深。 */
export const PREROLL = 200;

export const CUE = {
  press: 4.05, // 按下「新建会议」
  erode: 7.2, // 地形被吹散
  drop: 9.6, // 粒子开始收拢
  window: 12, // 产品窗口成形
  transcript: 14.4,
  summary: 16.8,
  rings: 19.2,
  minutes: 24,
  link: 26.7, // 结论连向原话
  landed: 27.75,
  words: 30,
  burst: 34.8,
  shell: 36.3,
  collapse: 39.9,
  icon: 42
};

export const WORD_STEP = 1.2;

/** 声谱里每一刻的响度：一直有人在说，吹散时人声渐远。 */
export function voiceLevel(t) {
  return 1 - Math.min(1, Math.max(0, (t - 7.4) / 1.9));
}
