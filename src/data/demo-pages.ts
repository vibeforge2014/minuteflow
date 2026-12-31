/** 示例画面：浏览器预览没有真实窗口可收录，用几页矢量幻灯片代替，文字框与画面一一对应。 */
import type { MeetingPage } from "../types";

type Box = MeetingPage["boxes"][number];
export interface DemoSlide { title: string; rows: string[][]; bars?: Array<{ label: string; value: number; text: string }>; handwritten?: boolean }

const WIDTH = 1280;
const HEIGHT = 720;
const escapeXml = (value: string) => value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[char]!));
const textWidth = (text: string, size: number) => [...text].reduce((sum, char) => sum + (/[⺀-鿿＀-￯]/.test(char) ? 1 : 0.55), 0) * size;

/** 画一页：返回 SVG 与每段文字的位置（归一化）。 */
export function drawSlide(slide: DemoSlide): { svg: string; boxes: Box[] } {
  const boxes: Box[] = [];
  const parts: string[] = [];
  const write = (text: string, x: number, y: number, size: number, weight = 400, color = "#2f2b28") => {
    boxes.push({ text, x: x / WIDTH, y: (y - size * 0.86) / HEIGHT, w: textWidth(text, size) / WIDTH, h: (size * 1.1) / HEIGHT });
    parts.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${color}">${escapeXml(text)}</text>`);
  };
  write(slide.title, 88, 124, 46, 650, slide.handwritten ? "#2a4b7c" : "#2f2b28");
  slide.rows.forEach((row, index) => {
    const y = 220 + index * 74;
    if (!slide.handwritten) parts.push(`<path d="M88 ${y + 24}H${slide.bars ? 640 : 1192}" stroke="#e6e0da"/>`);
    row.forEach((cell, column) => write(cell, 88 + column * (slide.bars ? 270 : 360), y, 28, index === 0 && row.length > 1 ? 600 : 400, slide.handwritten ? "#33507d" : "#4b4540"));
  });
  slide.bars?.forEach((bar, index) => {
    const x = 740 + index * 150;
    const height = bar.value * 360;
    parts.push(`<rect x="${x}" y="${600 - height}" width="84" height="${height}" rx="8" fill="${index % 2 ? "#e9b9a7" : "#e07a5f"}"/>`);
    write(bar.text, x + 8, 586 - height, 26, 600);
    write(bar.label, x + 4, 640, 24);
  });
  const background = slide.handwritten ? "#f4f3ee" : "#ffffff";
  const font = slide.handwritten ? "'Kaiti SC','STKaiti',cursive" : "'PingFang SC','Microsoft YaHei',sans-serif";
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${font}"><rect width="${WIDTH}" height="${HEIGHT}" fill="${background}"/>${parts.join("")}</svg>`,
    boxes
  };
}

export const slideUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const loading: DemoSlide = {
  title: "首屏加载优化结果",
  rows: [["机型", "优化后"], ["旗舰机", "1.6 秒"], ["中端机", "2.1 秒"], ["低端机", "2.7 秒"], ["整体降幅", "41%"]],
  bars: [{ label: "优化前", value: 0.86, text: "2.9 秒" }, { label: "优化后", value: 0.5, text: "1.7 秒" }]
};
const rollout: DemoSlide = {
  title: "灰度计划",
  rows: [["阶段", "流量", "观察指标"], ["第一阶段", "5%", "任务成功率 92%"], ["第二阶段", "20%", "任务耗时 45 秒"], ["全量", "100%", "两周后复盘"]]
};

/** 边录边看的演示：翻页、改一个数字、再翻回来。 */
export const demoDeck: DemoSlide[] = [
  loading,
  { ...loading, rows: loading.rows.map((row) => row.map((cell) => (cell === "41%" ? "43%" : cell))) },
  rollout,
  { title: "登录异常分布", rows: [["原因", "占比"], ["网络超时", "46%"], ["验证码过期", "31%"], ["账号锁定", "14%"], ["其他", "9%"]] },
  loading
];

const boards: Array<Pick<MeetingPage, "source" | "startMs" | "spans"> & { slide: DemoSlide; reading?: MeetingPage["reading"] }> = [
  { source: "screen", startMs: 92_000, spans: [{ startMs: 92_000, endMs: 206_000 }], slide: loading },
  { source: "screen", startMs: 206_000, spans: [{ startMs: 206_000, endMs: 326_000 }], slide: rollout },
  {
    source: "photo", startMs: 366_000, spans: [{ startMs: 366_000, endMs: 366_000 }],
    slide: { title: "异常提示怎么改", handwritten: true, rows: [["1. 先告诉用户发生了什么"], ["2. 给一个能点的下一步"], ["3. 设计周四出稿，赵宇过一遍"]] },
    reading: {
      kind: "whiteboard", title: "异常提示的三条改法",
      facts: [{ text: "先告诉用户发生了什么", unverified: true }, { text: "给一个能点的下一步", unverified: true }, { text: "设计周四出稿，赵宇过一遍", unverified: true }],
      model: "示例", readAt: "2026-07-28T17:00:00+08:00"
    }
  }
];

export const DEMO_PAGES_MEETING = "mobile-review-2026-07-28";

export function demoPages(): MeetingPage[] {
  return boards.map(({ slide, ...page }, index) => {
    const { svg, boxes } = drawSlide(slide);
    return {
      ...page, id: `demo-page-${index + 1}`, meetingId: DEMO_PAGES_MEETING, width: WIDTH, height: HEIGHT,
      // 手写内容本机认不出来：预览里也如实留空。
      text: slide.handwritten ? "" : [slide.title, ...slide.rows.map((row) => row.join(" | "))].join("\n"),
      boxes: slide.handwritten ? [] : boxes,
      url: slideUrl(svg), createdAt: "2026-07-28T16:00:00+08:00", updatedAt: "2026-07-28T16:00:00+08:00"
    };
  });
}
