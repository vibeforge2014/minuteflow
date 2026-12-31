/** 把评测集里的画面描述排成图形，交给 draw.swift 画出来。 */
const WIDTH = 1280;
const HEIGHT = 720;
const INK = "#2b2725";
const MUTED = "#8a817a";
const LINE = "#e2dbd4";
const DOTS = { green: "#3f9a63", amber: "#e0a21b", red: "#d2453a" };
const SERIES = ["#7a4a3a", "#e9a98f"];
/** 手写感的系统字体；没有时退回系统字体，不影响内容。 */
const HAND = "HanziPenSC-W5";

const text = (value, x, y, extra = {}) => ({ kind: "text", text: value, x, y, size: 26, color: INK, ...extra });
const rect = (x, y, w, h, color) => ({ kind: "rect", x, y, w, h, color });
const line = (x, y, x2, y2, color, width = 2) => ({ kind: "line", x, y, x2, y2, color, width });
const circle = (x, y, w, h, color, extra = {}) => ({ kind: "circle", x, y, w, h, color, ...extra });

const LAYOUTS = {
  bullets: ({ items }) => items.flatMap((item, index) => [
    circle(92, 210 + index * 92, 12, 12, "#e76f51"), text(item, 126, 216 + index * 92, { size: 32 })
  ]),

  table({ columns, rows, dots, legend }) {
    const left = 80;
    const step = (WIDTH - 2 * left - (dots ? 90 : 0)) / columns.length;
    const height = Math.min(92, 400 / rows.length);
    return [
      ...columns.map((column, index) => text(column, left + index * step, 180, { size: 25, bold: true, color: MUTED })),
      line(left, 212, WIDTH - left, 212, LINE, 3),
      ...rows.flatMap((row, rowIndex) => {
        const y = 212 + height * (rowIndex + 0.5);
        return [
          ...row.map((cell, index) => text(cell, left + index * step, y, { size: 28 })),
          line(left, y + height / 2, WIDTH - left, y + height / 2, LINE),
          ...(dots ? [circle(WIDTH - left - 60, y - 15, 30, 30, DOTS[dots[rowIndex]])] : [])
        ];
      }),
      ...(legend ?? []).flatMap(([color, label], index) => [circle(left + index * 220, 652, 18, 18, DOTS[color]), text(label, left + 28 + index * 220, 661, { size: 22, color: MUTED })])
    ];
  },

  bars({ groups, series }) {
    const base = 610;
    const top = Math.max(...groups.flatMap(([, values]) => values));
    const step = (WIDTH - 160) / groups.length;
    return [
      ...series.flatMap((label, index) => [rect(980 + index * 120, 88, 22, 22, SERIES[index]), text(label, 1010 + index * 120, 99, { size: 22, color: MUTED })]),
      line(80, base, WIDTH - 80, base, LINE, 3),
      ...groups.flatMap(([label, values], group) => {
        const center = 80 + step * (group + 0.5);
        return [
          ...values.flatMap((value, index) => {
            const height = 400 * value / top;
            const x = center - 84 + index * 88;
            return [rect(x, base - height, 80, height, SERIES[index]), text(String(value), x + 40, base - height - 20, { size: 25, bold: true, align: "center" })];
          }),
          text(label, center, base + 36, { size: 26, align: "center" })
        ];
      })
    ];
  },

  flow({ nodes, edges }) {
    const at = new Map(nodes.map(([id, , column, row]) => [id, { x: 70 + column * 235, y: 210 + row * 150 }]));
    const [w, h] = [170, 76];
    return [
      ...edges.map(([from, to]) => {
        const a = at.get(from);
        const b = at.get(to);
        const vertical = a.x === b.x;
        const up = b.y < a.y;
        return {
          kind: "arrow", color: MUTED, width: 4,
          x: a.x + (vertical ? w / 2 : w), y: a.y + (vertical ? (up ? 0 : h) : h / 2),
          x2: b.x + (vertical ? w / 2 : 0), y2: b.y + (vertical ? (up ? h : 0) : h / 2)
        };
      }),
      ...nodes.flatMap(([id, label]) => [rect(at.get(id).x, at.get(id).y, w, h, "#f8ddd2"), text(label, at.get(id).x + w / 2, at.get(id).y + h / 2, { align: "center" })])
    ];
  },

  gantt({ months, rows }) {
    const left = 280;
    const step = (WIDTH - 80 - left) / months.length;
    return [
      ...months.flatMap((month, index) => [text(month, left + step * (index + 0.5), 180, { size: 24, color: MUTED, align: "center" }), line(left + step * index, 210, left + step * index, 630, LINE)]),
      ...rows.flatMap(([label, start, end], index) => [text(label, 80, 265 + index * 100, { size: 28 }), rect(left + step * start + 6, 240 + index * 100, step * (end - start) - 12, 50, SERIES[1])])
    ];
  },

  board: ({ items }) => items.flatMap(([label, mark], index) => {
    const x = 120 + (index % 2) * 560;
    const y = 240 + Math.floor(index / 2) * 150;
    const width = [...label].reduce((sum, char) => sum + (/[\x00-\xff]/.test(char) ? 20 : 40), 0);
    return [
      text(label, x, y, { size: 40, font: HAND, color: "#26415e" }),
      ...(mark === "strike" ? [line(x - 8, y + 4, x + width + 8, y - 4, DOTS.red, 6)] : []),
      ...(mark === "circle" ? [circle(x - 30, y - 48, width + 60, 96, DOTS.red, { hollow: true, width: 5 })] : []),
      ...(mark === "check" ? [line(x + width + 24, y, x + width + 38, y + 18, DOTS.green, 7), line(x + width + 38, y + 18, x + width + 70, y - 24, DOTS.green, 7)] : [])
    ];
  })
};

export function layoutSlide(slide, file) {
  return { file, width: WIDTH, height: HEIGHT, shapes: [
    { kind: "rect", x: 0, y: 0, w: WIDTH, h: HEIGHT, color: "#ffffff" },
    text(slide.title, 80, 98, { size: 40, bold: true }),
    ...LAYOUTS[slide.type](slide)
  ] };
}

/** 画面上写着的全部文字：核对回答里的数字有没有编造、认字有没有认错。 */
export function slideText(slide) {
  return [slide.title, ...(slide.items ?? []).flat(), ...(slide.columns ?? []), ...(slide.rows ?? []).flat(), ...(slide.months ?? []),
    ...(slide.legend ?? []).map(([, label]) => label), ...(slide.series ?? []), ...(slide.nodes ?? []).map(([, label]) => label), ...(slide.groups ?? []).flat(2)]
    .filter((value) => typeof value === "string" || slide.type === "bars").join("\n");
}
