/**
 * 录音条颜色带的数据：最近一会儿的声音切成一根根细柱。
 * 刚录到的先是灰色、画在中间；判断出是谁之后，落到各自的那一条上并染色，抢话时两条同时有。
 */
export const RIBBON_STEP_MS = 250;
/** 最多留多少根，够最宽的录音条用。 */
const KEEP_BARS = 260;
/** 一根柱里至少说了这么久才算他在说。 */
const MIN_SPOKEN_MS = 70;

export interface RibbonBar {
  startMs: number;
  /** 这一小段里最响的电平，0–1。 */
  level: number;
  /** 谁在说；还没判断到时为 null。 */
  speakers: string[] | null;
  /** 判断出来的时刻（performance.now），用来播放落下的过渡。 */
  settledAt: number;
}

export class SpeakerRibbon {
  bars: RibbonBar[] = [];

  /** 记下此刻的电平。atMs 在暂停时不动，不会多出空柱；窗口在后台时采样会变稀，中间照这一次的补上。 */
  hear(level: number, atMs: number) {
    const startMs = Math.floor(atMs / RIBBON_STEP_MS) * RIBBON_STEP_MS;
    const last = this.bars.at(-1);
    if (last && last.startMs >= startMs) {
      last.level = Math.max(last.level, level);
      return;
    }
    const from = last ? Math.max(last.startMs + RIBBON_STEP_MS, startMs - (KEEP_BARS - 1) * RIBBON_STEP_MS) : startMs;
    for (let at = from; at <= startMs; at += RIBBON_STEP_MS) this.bars.push({ startMs: at, level, speakers: null, settledAt: 0 });
    if (this.bars.length > KEEP_BARS) this.bars.splice(0, this.bars.length - KEEP_BARS);
  }

  /** 判断到 throughMs 了：把它之前还没有结果的柱子归给说话的人。 */
  settle(turns: { id: string; startMs: number; endMs: number }[], throughMs: number, now: number) {
    for (const bar of this.bars) {
      const endMs = bar.startMs + RIBBON_STEP_MS;
      if (bar.speakers || endMs > throughMs) continue;
      bar.speakers = [...new Set(turns
        .filter((turn) => Math.min(turn.endMs, endMs) - Math.max(turn.startMs, bar.startMs) >= MIN_SPOKEN_MS)
        .map((turn) => turn.id))];
      bar.settledAt = now;
    }
  }

  /** 最近一次判断里正在说话的人。 */
  speaking(throughMs: number) {
    const recent = this.bars.filter((bar) => bar.speakers && bar.startMs >= throughMs - 3 * RIBBON_STEP_MS);
    return new Set(recent.flatMap((bar) => bar.speakers ?? []));
  }
}

/** 颜色带的总高度：人多一点就高一点，到六个人为止。 */
export const ribbonHeight = (people: number) => 16 + 5 * Math.min(6, Math.max(1, people));

/** 一条颜色带的位置：n 个人平分高度。 */
export function lane(index: number, count: number, height: number) {
  const size = height / Math.max(1, count);
  return { center: size * (index + 0.5), size };
}
