/** 分镜：把时刻 t 翻译成一帧的场景描述。声谱与官网首页共用同一份「合成会议」。 */
import { BANDS, ROWS_PER_SECOND, SyntheticMeeting, speakers } from "../../src/site/gl/spectrum.ts";
import { COLS, Engine, KIND, SPECTRUM_ROWS, apply, lookAt, place, toScreen } from "./engine.js";
import { BEAT, CUE, END, DURATION, PREROLL, START, WORD_STEP, voiceLevel } from "./timeline.mjs";

const TONES = [[0.94, 0.49, 0.37], [0.42, 0.63, 0.96], [0.36, 0.77, 0.57]];
const TONE_INDEX = { a: 0, b: 1, c: 2 };

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, p) => a + (b - a) * p;
const smooth = (t, a, b) => { const p = clamp((t - a) / (b - a)); return p * p * p * (p * (p * 6 - 15) + 10); };
const outCubic = (p) => 1 - (1 - clamp(p)) ** 3;
const inCubic = (p) => clamp(p) ** 3;
/** 命中后的衰减：t0 处为 1。 */
const hit = (t, t0, rate = 5) => (t < t0 ? 0 : Math.exp(-(t - t0) * rate));

const engine = new Engine(document.getElementById("stage"), TONES);

/* ── 声谱：一次算完整片 ── */
{
  const source = new SyntheticMeeting(), line = new Float32Array(BANDS), pixels = new Uint8Array(BANDS * SPECTRUM_ROWS * 4);
  for (let row = 0; row < SPECTRUM_ROWS; row++) {
    const level = voiceLevel((row - PREROLL) / ROWS_PER_SECOND);
    const color = TONES[TONE_INDEX[source.next(line)]];
    for (let band = 0; band < BANDS; band++) {
      const e = line[band] * level;
      pixels.set([color[0] * e * 255, color[1] * e * 255, color[2] * e * 255, e * 255], (row * BANDS + band) * 4);
    }
  }
  engine.setSpectrum(pixels, BANDS);
}

/* ── 贴图 ── */
const load = async (url) => { const image = new Image(); image.src = url; await image.decode(); return engine.texture(image); };
function wordTexture(text) {
  const c = document.createElement("canvas");
  c.width = 1920; c.height = 700;
  const g = c.getContext("2d");
  g.font = '600 400px "PingFang SC"';
  g.textAlign = "center"; g.textBaseline = "middle";
  const fill = g.createLinearGradient(0, 120, 0, 600);
  fill.addColorStop(0, "#fff3ea"); fill.addColorStop(1, "#f0805f");
  g.fillStyle = fill;
  g.fillText(text, 960, 350);
  return engine.texture(c);
}
const WORDS = [["视觉纪要", "把结论画成一页图"], ["AI 问答", "问这场会，回答带出处"], ["导入录音", "以前的录音也能整理"], ["词汇记忆", "改过的专有名词，下次就认得"]];
const asset = (name) => load(new URL(`../../src/assets/${name}.webp`, import.meta.url).href);
await document.fonts.load('600 400px "PingFang SC"', "视觉纪要");
const [workTex, minutesTex, transcriptTex, iconTex] = await Promise.all([
  asset("product-workspace-dark"), asset("product-minutes-dark"), asset("product-transcript-dark"),
  load(new URL("../../assets/app-icon.png", import.meta.url).href)
]);

/* ── 形态 ── */
const LOD = Math.log2(2880 / COLS);
const WINDOW = [1440, 900, 22, LOD];
const terrain = { kind: KIND.terrain }, dust = { kind: KIND.dust }, rings = { kind: KIND.rings }, shell = { kind: KIND.shell };
const work = { kind: KIND.image, tex: workTex, size: WINDOW, model: place() };
const minutes = { kind: KIND.image, tex: minutesTex, size: WINDOW, model: place({ x: -590, y: 40, ry: 0.26 }) };
const words = WORDS.map(([text]) => ({ kind: KIND.image, tex: wordTexture(text), size: [1620, 590, 0, 1], model: place({ y: 40 }) }));
const icon = { kind: KIND.image, tex: iconTex, size: [400, 400, 0, 0], model: place({ y: 165 }) };

/** [开始, 结束, 从, 到, 湍流强度] —— 全片的迁移，首尾相接。 */
const wordAt = (i) => CUE.words + i * WORD_STEP;
const MORPHS = [
  [CUE.erode, 9.9, terrain, dust, 1.5],
  [CUE.drop, CUE.window, dust, work, 1.25],
  [19, 20.9, work, rings, 1],
  [CUE.minutes - 0.5, 25.8, rings, minutes, 0.9],
  [29.5, 30.45, minutes, words[0], 0.8],
  ...[1, 2, 3].map((i) => [wordAt(i) - 0.4, wordAt(i) + 0.3, words[i - 1], words[i], 0.45]),
  [CUE.burst - 0.1, CUE.shell + 0.4, words[3], shell, 1.7],
  [CUE.collapse, CUE.icon, shell, icon, 0.7]
];
function fieldAt(t) {
  for (let i = MORPHS.length - 1; i >= 0; i--) {
    const [from, to, a, b, swirl] = MORPHS[i];
    if (t < from) continue;
    const p = clamp((t - from) / (to - from));
    if (p >= 1) return { a: b, b, morph: 0, swirl };
    return { a, b, morph: 1 - (1 - p) ** 1.25, swirl };
  }
  return { a: MORPHS[0][2], b: MORPHS[0][2], morph: 0, swirl: 1 };
}

/* ── 镜头：[t, 位置 xyz, 看向 xyz, 滚转°, 光圈] —— 样条插值，途中不停顿 ── */
const SHOTS = [
  [2.4, 0, 60, 1500, 0, -60, -900, 0, 20],
  [4.2, 0, 60, 1500, 0, -60, -900, 0, 20],
  [6.2, 180, 130, 700, -40, 40, -1700, 4, 24],
  [7.6, -80, 60, 200, 0, 40, -2400, -2, 30],
  [9, 0, 60, 480, 0, 0, -1300, 0, 50],
  [10.6, -620, 140, 1500, 0, 0, 0, -3, 40],
  [12, -240, 40, 1780, 0, -40, 0, -1, 14],
  [13.8, 40, 0, 1880, 0, -82, 0, 0, 6],
  [15.2, -500, -90, 720, -190, 70, 0, -3, 90],
  [16.5, -430, -150, 700, -170, -60, 0, -2, 100],
  [17.8, 700, 20, 760, 400, 70, 0, 2, 90],
  [19, 560, 20, 980, 260, -30, 0, 1.5, 60],
  [20.8, 160, 160, 1760, 0, -30, 0, 0, 60],
  [23.4, -330, 60, 1640, 0, -30, 0, 0, 60],
  [25.5, -420, 30, 1080, -640, 0, 0, -2, 60],
  [26.6, -480, 0, 830, -610, -30, 0, -1.5, 60],
  [27.8, 830, -10, 960, 905, -50, -40, 1.5, 50],
  [28.6, 800, 0, 980, 890, -50, -40, 1, 50],
  [29.5, 180, 20, 1500, 120, -40, 0, 0, 40],
  [30.6, 0, 0, 1720, 0, -40, 0, 0, 30],
  [34.6, 0, 0, 1500, 0, -40, 0, 0, 30],
  [36.4, -300, 160, 1660, 0, -20, 0, 1, 80],
  [39.6, 420, 60, 1480, 0, -20, 0, -1, 80],
  [42, 0, 0, 1600, 0, 0, 0, 0, 20],
  [END, 0, 0, 1500, 0, 0, 0, 0, 10]
];
function shotAt(t) {
  let i = 0;
  while (i < SHOTS.length - 2 && t > SHOTS[i + 1][0]) i++;
  const p0 = SHOTS[Math.max(0, i - 1)], p1 = SHOTS[i], p2 = SHOTS[i + 1], p3 = SHOTS[Math.min(SHOTS.length - 1, i + 2)];
  const h = p2[0] - p1[0], u = clamp((t - p1[0]) / h);
  return p1.slice(1).map((v, k) => {
    const n = k + 1;
    // 单调限幅的切线：转折处减速，不会冲过头。
    const slope = (a, b) => (b[n] - a[n]) / (b[0] - a[0] || 1);
    const tangent = (a, b, c) => { const l = slope(a, b), r = slope(b, c); return l * r <= 0 ? 0 : (2 * l * r) / (l + r); };
    const m1 = i === 0 ? 0 : tangent(p0, p1, p2), m2 = i + 2 >= SHOTS.length ? 0 : tangent(p1, p2, p3);
    const uu = u * u, uuu = uu * u;
    return (2 * uuu - 3 * uu + 1) * v + (uuu - 2 * uu + u) * h * m1 + (-2 * uuu + 3 * uu) * p2[n] + (uuu - uu) * h * m2;
  });
}

/* ── 真实界面 ── */
const px = (x0, y0, x1, y1) => [x0 / 2880, y0 / 1800, x1 / 2880, y1 / 1800];
const PANE_A = px(520, 270, 1680, 1640), PANE_B = px(1730, 40, 2860, 1690);
const CONCLUSION = px(640, 896, 1912, 1010), QUOTE = px(806, 908, 2580, 1122);
const NONE = [2, 2, 3, 3];
function quad(shape, extra) {
  return { uModel: shape.model, uSize: [shape.size[0], shape.size[1], shape.size[2], 1], uTex: shape.tex, uAlpha: 1, uSheen: -1, uDim: 0,
    uPaneA: NONE, uPaneB: NONE, uReveal: [0, 0], uMark: NONE, uMarkOn: 0, uOff: 0, ...extra };
}
function transcriptModel(t) {
  const p = outCubic((t - 25.9) / 1.2), out = inCubic((t - 29.35) / 0.6);
  return place({ x: 800 + (1 - p) * 900 + out * 1500, y: 40, z: -60 - (1 - p) * 700 + out * 300, ry: -0.26 - (1 - p) * 0.7 - out * 0.5 });
}
const local = (x, y) => [(x / 2880 - 0.5) * 1440, (0.5 - y / 1800) * 900, 4];

function quadsAt(t) {
  const list = [];
  const workAlpha = smooth(t, 11.55, 12) * (1 - smooth(t, 19, 19.22));
  if (workAlpha > 0) {
    list.push(quad(work, {
      uAlpha: workAlpha, uSheen: lerp(-0.4, 1.6, clamp((t - 12) / 1.5)), uDim: smooth(t, 14.1, 14.9) * (1 - smooth(t, 18.5, 19)),
      uPaneA: PANE_A, uPaneB: PANE_B,
      uReveal: [lerp(PANE_A[1], 1, clamp((t - 14.5) / 2.1)), lerp(PANE_B[1], 1.02, clamp((t - 16.7) / 1.7))]
    }));
  }
  const transcriptAlpha = smooth(t, 25.9, 26.3) * (1 - smooth(t, 29.6, 29.95));
  const spot = smooth(t, 25.95, 26.45);
  if (transcriptAlpha > 0) {
    list.push(quad({ tex: transcriptTex, size: WINDOW, model: transcriptModel(t) }, {
      uAlpha: transcriptAlpha, uMark: QUOTE, uMarkOn: smooth(t, CUE.landed - 0.15, CUE.landed + 0.1) * (1 + hit(t, CUE.landed, 4) * 1.4), uOff: spot * 0.8
    }));
  }
  const minutesAlpha = smooth(t, 25.4, 25.85) * (1 - smooth(t, 29.5, 29.7));
  if (minutesAlpha > 0) list.push(quad(minutes, { uAlpha: minutesAlpha, uSheen: lerp(-0.4, 1.6, clamp((t - 25.7) / 1.3)), uMark: CONCLUSION, uMarkOn: spot, uOff: spot * 0.8 }));
  const iconAlpha = smooth(t, CUE.icon - 0.3, CUE.icon + 0.05);
  if (iconAlpha > 0) {
    const pop = 1 + 0.055 * hit(t, CUE.icon, 3.4) * Math.cos((t - CUE.icon) * 9);
    list.push({ ...quad({ ...icon, model: place({ y: 165, scale: pop }) }, { uAlpha: iconAlpha }), uSize: [400, 400, 0, 0] });
  }
  return list;
}

/** 三位发言人轮流亮起：每 1.2 秒一位，最后齐声。 */
function voicesAt(t) {
  const beat = 0.72 + 0.28 * Math.abs(Math.sin(t * 9.1) * Math.sin(t * 5.3 + 1));
  const all = smooth(t, 23.1, 23.5);
  return [0, 1, 2].map((k) => {
    const from = 19.9 + k * 1.05;
    return Math.max(0.14, Math.max(smooth(t, from, from + 0.3) * (1 - smooth(t, from + 1, from + 1.35)), all) * beat);
  });
}

const HITS = [CUE.press + 0.1, CUE.window, CUE.rings + 0.6, CUE.minutes + 1.8, CUE.words + 0.3, wordAt(1) + 0.2, wordAt(2) + 0.2, wordAt(3) + 0.2, CUE.shell + 0.3, CUE.icon];
function sceneAt(t) {
  const s = shotAt(t);
  const shake = [CUE.window, CUE.icon].reduce((sum, at) => sum + hit(t, at, 6), 0) * 5;
  const eye = [s[0] + Math.sin(t * 61) * shake, s[1] + Math.cos(t * 53) * shake, s[2]];
  const view = lookAt(eye, [s[3], s[4], s[5]], (s[6] * Math.PI) / 180);
  const field = fieldAt(t);
  const under = Math.max(smooth(t, 11.75, 12.1) * (1 - smooth(t, 18.96, 19)), smooth(t, 25.6, 25.95) * (1 - smooth(t, 29.46, 29.5)), smooth(t, CUE.icon, CUE.icon + 0.3));
  const onTerrain = field.a === terrain && t < 9;
  const link = t > CUE.link && t < 29.9
    ? { uFrom: apply(minutes.model, local(1910, 933)), uTo: apply(transcriptModel(t), local(806, 1015)), uTint: TONES[0],
        uProgress: clamp((t - CUE.link) / (CUE.landed - CUE.link)), uFade: 1 - smooth(t, 29.2, 29.6) }
    : null;
  return {
    time: t, view, head: t * ROWS_PER_SECOND + PREROLL - 1,
    focus: [onTerrain ? 1500 : Math.hypot(eye[0] - s[3], eye[1] - s[4], eye[2] - s[5]), s[7]],
    field: { ...field, alpha: (1 - under) },
    amplitude: 430, voices: voicesAt(t),
    punch: Math.max(0, hit(t, CUE.shell + 0.3, 3), 0.55 * hit((t - CUE.shell) % (BEAT * 2), 0, 5) * (t > CUE.shell + 0.6 ? 1 : 0)),
    quads: quadsAt(t), link
  };
}

/* ── 字幕：逐字浮现 ── */
const textRoot = document.getElementById("text");
const CAPTIONS = [
  { text: "你只管说。", at: 5.35, out: 7.2, top: 860 },
  { text: "它来记。", at: 7.75, out: 9.3, top: 480 },
  { text: "把声音，变成文档。", at: 12.15, out: 14.2, top: 936 },
  { text: "边说，边写。", at: 14.7, out: 16.5, top: 880, cls: "left" },
  { text: "边写，边总结。", at: 16.95, out: 18.8, top: 880, cls: "left" },
  { text: "谁在说，分得清。", at: 20.3, out: 23.4, top: 930 },
  { text: "每条结论，都能回到原话。", at: 26.5, out: 29.3, top: 926 },
  ...WORDS.map(([, sub], i) => ({ text: sub, at: wordAt(i) + 0.12, out: wordAt(i + 1) - 0.32, top: 800, cls: "small", step: 0.018 })),
  { text: "数据，默认留在你的电脑上。", at: 36.6, out: 39.7, top: 908 },
  { text: "MinuteFlow", at: 42.2, out: 99, top: 610, cls: "word" },
  { text: "会议在流动，好想法不再溜走。", at: 42.9, out: 99, top: 762, cls: "small", step: 0.04 },
  { text: "macOS · Windows　　zensoft.top/minuteflow", at: 44, out: 99, top: 868, cls: "foot", step: 0.008 }
].map((c) => {
  const el = document.createElement("div");
  el.className = `cap ${c.cls ?? ""}`;
  el.style.top = `${c.top}px`;
  const spans = [...c.text].map((ch) => { const span = document.createElement("span"); span.textContent = ch; el.append(span); return span; });
  textRoot.append(el);
  let delay = 0;
  const step = c.step ?? 0.055;
  const delays = spans.map((span) => { const d = delay; delay += "，。？".includes(span.textContent) ? step * 3.2 : step; return d; });
  return { ...c, el, spans, delays };
});
const labels = speakers.map(({ name }, k) => {
  const el = document.createElement("div");
  el.className = "who"; el.textContent = name;
  el.style.color = `rgb(${TONES[k].map((v) => Math.round(v * 255)).join(",")})`;
  textRoot.append(el);
  return el;
});
const scrim = document.getElementById("scrim");

function drawText(t, scene) {
  for (const c of CAPTIONS) {
    const on = t > c.at - 0.05 && t < c.out + 0.45;
    c.el.style.display = on ? "block" : "none";
    if (!on) continue;
    const q = inCubic((t - c.out) / 0.4);
    c.spans.forEach((span, i) => {
      const p = outCubic((t - c.at - c.delays[i]) / 0.55);
      span.style.opacity = (p * (1 - q)).toFixed(3);
      span.style.transform = `translateY(${((1 - p) * 0.3 - q * 0.22).toFixed(3)}em)`;
      span.style.filter = p < 1 || q > 0 ? `blur(${((1 - p) * 14 + q * 10).toFixed(2)}px)` : "none";
    });
  }
  labels.forEach((el, k) => {
    const o = smooth(t, 20.1 + k * 0.12, 20.7 + k * 0.12) * (1 - smooth(t, 23.3, 23.7));
    el.style.display = o > 0 ? "block" : "none";
    const at = toScreen(scene.view, [(k - 1) * 590, -300, 0]);
    el.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, 0) scale(${at.scale})`;
    el.style.opacity = o * (0.6 + 0.4 * clamp(scene.voices[k] * 1.3));
  });
  scrim.style.opacity = Math.max(smooth(t, 14.4, 15) * (1 - smooth(t, 18.7, 19.2)), smooth(t, 26.2, 26.8) * (1 - smooth(t, 29.3, 29.7)) * 0.9);
}

/* ── 片头：纸面上只有一个按钮，按下去，声音从里面涌出来 ── */
const [paper, button, pointer, disc] = ["paper", "press", "pointer", "disc"].map((id) => document.getElementById(id));
function drawPaper(t) {
  const at = CUE.press;
  paper.style.display = t < at + 1.2 ? "block" : "none";
  const come = outCubic((t - 2.55) / 1.15), down = smooth(t, at - 0.13, at) - smooth(t, at + 0.02, at + 0.2);
  pointer.style.transform = `translate(${lerp(1500, 1016, come)}px, ${lerp(980, 566, come) - Math.sin(come * Math.PI) * 60}px) scale(${1 - down * 0.12})`;
  pointer.style.opacity = 1 - smooth(t, at + 0.06, at + 0.24);
  button.style.transform = `translate(-50%, -50%) scale(${(0.86 + 0.14 * outCubic((t - 2.35) / 0.5)) * (1 - down * 0.075)})`;
  button.style.boxShadow = `0 ${lerp(30, 8, down)}px ${lerp(70, 20, down)}px rgba(200,84,54,${0.34 - down * 0.1})`;
  // 珊瑚色先铺开，声音的世界随后从圆心露出来。
  const grow = outCubic((t - at) / 0.7) * 0.6 + smooth(t, at, at + 0.6) * 0.4, r = smooth(t, at + 0.2, at + 1.1) * 1250;
  disc.style.transform = `translate(-50%, -50%) scale(${grow * 24})`;
  paper.style.maskImage = r > 1 ? `radial-gradient(circle at 960px 540px, transparent ${r - 2}px, #000 ${r}px)` : "none";
}

/* ── 出帧 ── */
const GLOW = [[0, 0, 0, 0.5, 0], [2, 0, 0, 0.6, 0.35], [5, 0, -0.05, 0.9, 0.3], [9.4, 0, 0, 0.8, 0.12], [12, 0, 0.02, 1, 0.55], [15, -0.4, 0.2, 0.9, 0.25], [20.5, 0, 0.05, 1, 0.3], [27, 0, 0.1, 1.1, 0.35],
  [30.3, 0, 0, 0.9, 0.55], [34.8, 0, 0, 0.9, 0.5], [37, 0, 0.06, 0.7, 0.5], [42, 0, 0.14, 0.7, 0.75], [END, 0, 0.14, 0.8, 0.55]];
function glowAt(t) {
  let i = 0;
  while (i < GLOW.length - 2 && t > GLOW[i + 1][0]) i++;
  const p = smooth(t, GLOW[i][0], GLOW[i + 1][0]);
  return GLOW[i].slice(1).map((v, k) => lerp(v, GLOW[i + 1][k + 1], p));
}
/** samples：动态模糊的子帧数，快门 180°。 */
function seek(time, samples = 1) {
  const t = clamp(time, 0, DURATION) + START;
  const scenes = Array.from({ length: samples }, (_, i) => sceneAt(t + ((i + 0.5) / samples - 0.5) / 120));
  const flash = HITS.reduce((sum, at) => sum + hit(t, at, 7), 0);
  drawPaper(t);
  const ui = Math.max(smooth(t, 11.8, 12.2) * (1 - smooth(t, 18.9, 19.3)), smooth(t, 25.6, 26) * (1 - smooth(t, 29.4, 29.8)), smooth(t, 40.5, 41.6) * 1.12);
  engine.render(scenes, {
    glow: glowAt(t), flash: flash * 0.1, bloom: lerp(0.95, 0.3, ui), threshold: lerp(0.12, 0.5, ui), seed: (t * 60) % 97,
    fade: (1 - smooth(t, END - 1, END - 0.1))
  });
  textRoot.style.opacity = 1 - smooth(t, END - 1, END - 0.1);
  drawText(t, scenes[scenes.length >> 1]);
}
seek(0);
Object.assign(window, { seek, DURATION, filmReady: true });

/* ── 预览 ── */
if (!new URLSearchParams(location.search).has("render")) {
  const film = document.getElementById("film"), hud = document.createElement("div");
  hud.id = "hud";
  hud.innerHTML = `<span>0.00</span><input type="range" min="0" max="${DURATION}" step="0.01"><span>空格 暂停 · ←/→ 1 秒</span>`;
  document.body.append(hud);
  const fit = () => { film.style.transform = `scale(${Math.min(innerWidth / 1920, (innerHeight - 34) / 1080)})`; };
  addEventListener("resize", fit); fit();
  let t = Number(new URLSearchParams(location.search).get("t") ?? 0), playing = true, last = performance.now();
  const bar = hud.querySelector("input");
  bar.oninput = () => { t = Number(bar.value); };
  addEventListener("keydown", (e) => { if (e.code === "Space") playing = !playing; if (e.code === "ArrowRight") t += 1; if (e.code === "ArrowLeft") t = Math.max(0, t - 1); });
  const loop = (now) => {
    if (playing) t = (t + (now - last) / 1000) % DURATION;
    last = now; seek(t); bar.value = t; hud.firstChild.textContent = t.toFixed(2);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
