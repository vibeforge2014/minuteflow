// 宣传片配乐：纯程序合成（无外部素材，无版权问题），节拍与分镜共用 timeline.mjs。
//   node promo/voice/soundtrack.mjs out.wav
// 按下按钮后的人声由画面里那份声谱驱动：山脊隆起的瞬间，就是听见音节的瞬间。
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BEAT, CUE, END, PREROLL, START, WORD_STEP, voiceLevel } from "./timeline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bundled = await build({ entryPoints: [join(here, "../../src/site/gl/spectrum.ts")], bundle: true, format: "esm", write: false });
const { BANDS, ROWS_PER_SECOND, SyntheticMeeting } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);

const SR = 48000, N = Math.ceil(END * SR), BAR = BEAT * 4;
const bus = () => [new Float32Array(N), new Float32Array(N)];
const music = bus(), drums = bus(), fx = bus(), send = bus();
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const ramp = (t, a, b) => { const p = clamp((t - a) / (b - a)); return p * p * (3 - 2 * p); };
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
let seed = 20261222;
const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648) - 1;

/** TPT 状态变量滤波器：高频也稳定。 */
function svf() {
  let a = 0, b = 0;
  return (x, fc, q = 0.8) => {
    const g = Math.tan((Math.PI * Math.min(fc, 20000)) / SR), k = 1 / q, h = (x - (g + k) * a - b) / (1 + g * (g + k));
    const band = g * h + a; a = g * h + band; const low = g * band + b; b = g * band + low;
    return { low, band, high: h };
  };
}
/** 带限锯齿（polyBLEP），避免数字味的混叠。 */
function saw(start = 0) {
  let p = start;
  return (f) => {
    const d = f / SR; p += d; if (p >= 1) p -= 1;
    let v = 2 * p - 1;
    if (p < d) { const x = p / d; v -= x + x - x * x - 1; } else if (p > 1 - d) { const x = (p - 1) / d; v -= x * x + x + x + 1; }
    return v;
  };
}
function add(target, at, length, fn, { gain = 1, pan = 0, rev = 0.2 } = {}) {
  const s0 = Math.round(at * SR), n = Math.floor(length * SR);
  const gl = gain * Math.cos(((pan + 1) * Math.PI) / 4), gr = gain * Math.sin(((pan + 1) * Math.PI) / 4);
  for (let i = Math.max(0, -s0); i < n && s0 + i < N; i++) {
    const v = fn(i / SR) * Math.min(1, (n - i) / 480);
    target[0][s0 + i] += v * gl; target[1][s0 + i] += v * gr;
    send[0][s0 + i] += v * gl * rev; send[1][s0 + i] += v * gr * rev;
  }
}

/* ── 鼓点编排 ── */
const kicks = [];
for (let t = CUE.window; t < CUE.burst - 0.01; t += BEAT) {
  if (t > CUE.rings - BEAT * 1.1 && t < CUE.rings - 0.01) continue; // 换场前空一拍
  if (t > CUE.words - BEAT * 1.1 && t < CUE.words - 0.01) continue;
  kicks.push(t);
}
const duckAt = (() => {
  const curve = new Float32Array(N).fill(1);
  for (const k of [...kicks, CUE.icon]) for (let i = 0, s = Math.round(k * SR); i < 0.34 * SR && s + i < N; i++) curve[s + i] = Math.min(curve[s + i], 0.32 + 0.68 * (i / (0.34 * SR)) ** 0.8);
  return curve;
})();

/* ── 和弦铺底：从小调的悬念走向大调的落定 ── */
const CHORDS = { Am: [45, 57, 60, 64, 67, 71], F: [41, 57, 60, 64, 67, 72], C: [48, 55, 60, 64, 67, 74], G: [43, 55, 59, 62, 69, 71] };
const SONG = ["Am", "Am", "F", "F", "Am", "F", "C", "G", "Am", "F", "C", "G", "F", "G", "Am", "F", "G", "C", "C", "C"];
const LEVEL = [[0, 0], [4, 0], [4.3, 0.5], [7, 0.45], [9.3, 0.1], [9.7, 0.2], [11.8, 0.55], [12, 0.8], [19, 0.7], [24, 0.85], [30, 1], [34.7, 0.95], [35.2, 0.4], [39.8, 0.5], [41.7, 0.75], [42, 1], [45, 0.7], [END, 0]];
const level = (t) => { let i = 0; while (i < LEVEL.length - 2 && t > LEVEL[i + 1][0]) i++; return LEVEL[i][1] + (LEVEL[i + 1][1] - LEVEL[i][1]) * ramp(t, LEVEL[i][0], LEVEL[i + 1][0]); };
SONG.forEach((name, bar) => {
  const at = bar * BAR;
  if (at >= END) return;
  const notes = CHORDS[name], left = svf(), right = svf();
  const osc = notes.slice(1).flatMap((m, n) => [-0.07, 0.07].map((d, side) => ({ f: hz(m + d), o: saw((n * 0.37 + side * 0.19) % 1), side })));
  const s0 = Math.round(at * SR), n = Math.round((BAR + 0.5) * SR);
  for (let i = 0; i < n && s0 + i < N; i++) {
    const t = i / SR, env = ramp(t, 0, 0.35) * (1 - ramp(t, BAR, BAR + 0.5)), v = level(at + t);
    if (v <= 0) continue;
    let l = 0, r = 0;
    for (const { f, o, side } of osc) { const x = o(f); if (side) r += x; else l += x; }
    const fc = 260 + v * v * 2300 + 160 * Math.sin((at + t) * 0.9);
    const g = 0.05 * env * v * (0.35 + 0.65 * duckAt[s0 + i]);
    const L = left(l, fc, 0.75).low * g, R = right(r, fc, 0.75).low * g;
    music[0][s0 + i] += L; music[1][s0 + i] += R; send[0][s0 + i] += L * 0.45; send[1][s0 + i] += R * 0.45;
  }
  // 低音
  if (at >= CUE.window - 0.01 && at < CUE.burst - 0.1) {
    for (let e = 0; e < 8; e++) {
      const t0 = at + e * BEAT * 0.5;
      if (t0 >= CUE.burst - 0.1) break;
      const f = hz(notes[0] - (notes[0] > 45 ? 12 : 0)), o = saw(), filter = svf();
      let ph = 0;
      add(music, t0, 0.29, (t) => { ph += f / SR; return (Math.sin(2 * Math.PI * ph) * 0.8 + filter(o(f), 240 + 700 * Math.exp(-t * 16), 1).low * 0.5) * Math.min(1, t * 200) * Math.exp(-t * 3.2); }, { gain: e % 2 ? 0.24 : 0.13, rev: 0 });
    }
  } else if (at >= CUE.burst || at < CUE.erode) {
    let ph = 0; const f = hz(notes[0] - 12);
    add(music, at, BAR + 0.1, (t) => { ph += f / SR; return Math.sin(2 * Math.PI * ph) * ramp(t, 0, 0.3) * (1 - ramp(t, BAR - 0.2, BAR + 0.1)); }, { gain: 0.16 * clamp(level(at + 1) * 1.4), rev: 0 });
  }
});

/* ── 拨弦琶音：窗口成形后进入，像一行行字在落下 ── */
function pluck(at, midi, gain, pan) {
  const f = hz(midi), a = saw(), b = saw(0.4), filter = svf();
  const voice = (t) => filter(a(f) + b(f * 1.004), 500 + 5200 * Math.exp(-t * 13), 1.6).low * Math.exp(-t * 7.5) * Math.min(1, t * 700);
  const tape = new Float32Array(Math.round(0.5 * SR));
  for (let i = 0; i < tape.length; i++) tape[i] = voice(i / SR);
  const play = (t) => tape[Math.min(tape.length - 1, Math.round(t * SR))];
  add(music, at, 0.5, play, { gain, pan, rev: 0.35 });
  add(music, at + BEAT * 0.75, 0.5, play, { gain: gain * 0.36, pan: -pan, rev: 0.5 }); // 附点回声
  add(music, at + BEAT * 1.5, 0.5, play, { gain: gain * 0.15, pan, rev: 0.6 });
}
const PATTERN = [0, 2, 4, 1, 3, 2, 4, 3, 0, 3, 1, 4, 2, 3, 1, 2];
for (let step = 0; ; step++) {
  const t = CUE.window + step * BEAT * 0.25;
  if (t >= CUE.burst - 0.05) break;
  const notes = CHORDS[SONG[Math.floor(t / BAR + 1e-6)]].slice(1), k = PATTERN[step % 16];
  const lift = t >= CUE.words ? 12 : 0, accent = step % 4 === 0 ? 1 : step % 2 ? 0.55 : 0.75;
  pluck(t, notes[k] + 12 + (step % 32 > 23 ? lift : 0), 0.075 * accent * (0.65 + 0.35 * ramp(t, 12, 19)), Math.sin(step * 1.9) * 0.6);
}

/* ── 鼓 ── */
for (const t of kicks) {
  let ph = 0;
  add(drums, t, 0.4, (x) => { ph += (46 + 118 * Math.exp(-x * 34)) / SR; return Math.tanh(1.7 * Math.sin(2 * Math.PI * ph)) * Math.exp(-x * 8.5) + noise() * Math.exp(-x * 420) * 0.22; }, { gain: t >= CUE.words ? 0.6 : 0.5, rev: 0.02 });
}
kicks.forEach((t) => {
  const beat = Math.round((t - CUE.window) / BEAT);
  if (t >= CUE.rings && beat % 2 === 1) {
    const f = svf();
    add(drums, t, 0.3, (x) => f(noise(), 1900, 1.1).band * (Math.exp(-x * 19) + 0.6 * Math.exp(-Math.abs(x - 0.012) * 260)), { gain: 0.24, pan: 0.08, rev: 0.28 });
  }
  for (const [off, g] of [[0.5, 0.075], [0.25, 0.03], [0.75, 0.035]]) {
    if (t < 14.3 || (off !== 0.5 && t < CUE.minutes)) continue;
    const f = svf();
    add(drums, t + off * BEAT, 0.1, (x) => f(noise(), 8200, 0.8).high * Math.exp(-x * (off === 0.5 ? 38 : 75)), { gain: g, pan: off === 0.25 ? -0.35 : 0.3, rev: 0.06 });
  }
});

/* ── 人声：声谱 → 共振峰合成 ── */
{
  const meeting = new SyntheticMeeting(), line = new Float32Array(BANDS), rows = [];
  for (let i = 0; i < PREROLL; i++) meeting.next(line); // 与画面同一行起步
  const pitch = { a: 118, b: 196, c: 158 }, count = Math.ceil(9.6 * ROWS_PER_SECOND);
  for (let r = 0; r < count; r++) {
    const tone = meeting.next(line), peak = [[0, 20], [18, 42], [40, 64]].map(([a, b]) => { let m = a; for (let i = a; i < b; i++) if (line[i] > line[m]) m = i; return [m / (BANDS - 1), line[m]]; });
    rows.push({ f: pitch[tone], peak, pan: { a: -0.3, b: 0.35, c: 0 }[tone] });
  }
  const o = saw(), filters = [svf(), svf(), svf()], smooth = [[400, 0], [1200, 0], [2500, 0]];
  let f0 = 118, pan = 0;
  for (let s = 0; s < 9.5 * SR; s++) {
    const t = s / SR, row = rows[Math.min(count - 1, Math.floor(t * ROWS_PER_SECOND))];
    f0 += (row.f * (1 + 0.05 * Math.sin(t * 5.3) + 0.03 * Math.sin(t * 13)) - f0) * 0.0012; pan += (row.pan - pan) * 0.0004;
    const source = o(f0) * 0.6 + noise() * 0.16;
    let v = 0;
    row.peak.forEach(([x, e], k) => {
      const target = [[260, 640], [800, 1500], [2100, 1400]][k];
      smooth[k][0] += (target[0] + x * target[1] - smooth[k][0]) * 0.002; smooth[k][1] += (e - smooth[k][1]) * 0.003;
      v += filters[k](source, smooth[k][0], 7).band * smooth[k][1] * [0.34, 0.24, 0.13][k];
    });
    v *= voiceLevel(t) * ramp(t, CUE.press + 0.08, CUE.press + 0.45) * 0.6;
    const l = v * Math.cos(((pan + 1) * Math.PI) / 4), r = v * Math.sin(((pan + 1) * Math.PI) / 4);
    fx[0][s] += l; fx[1][s] += r; send[0][s] += l * 0.9; send[1][s] += r * 0.9;
  }
}

/* ── 音效 ── */
function impact(at, size = 1) {
  const f = svf(); let ph = 0;
  add(fx, at, 2.8, (t) => { ph += (34 + 82 * Math.exp(-t * 8)) / SR; return (Math.sin(2 * Math.PI * ph) * Math.exp(-t * 1.9) + f(noise(), 260 + 5200 * Math.exp(-t * 9), 0.7).low * Math.exp(-t * 5) * 0.5) * Math.min(1, t * 900); }, { gain: 0.62 * size, rev: 0.4 });
}
function sweep(at, length, { from = 300, to = 6000, gain = 0.2, pan = 0, rise = true } = {}) {
  const f = svf();
  add(fx, at, length, (t) => { const p = t / length, env = rise ? p ** 2.4 : Math.sin(Math.PI * p ** 0.6) ** 1.5; return f(noise(), from * (to / from) ** p, 1.3).band * env; }, { gain, pan, rev: 0.4 });
}
function riser(at, length, gain = 0.14) {
  let ph = 0;
  add(fx, at, length, (t) => { const p = t / length; ph += (110 * 2 ** (p * 2)) / SR; return (Math.sin(2 * Math.PI * ph) + 0.5 * Math.sin(2 * Math.PI * ph * 1.5)) * p ** 2.6; }, { gain, rev: 0.5 });
  sweep(at, length, { from: 500, to: 9000, gain: gain * 1.9 });
}
function bell(at, midi, gain = 0.1, pan = 0) {
  const f = hz(midi);
  add(fx, at, 3.6, (t) => (Math.sin(2 * Math.PI * f * t + 1.6 * Math.exp(-t * 4) * Math.sin(2 * Math.PI * f * 3 * t)) * Math.exp(-t * 1.9) + 0.3 * Math.sin(2 * Math.PI * f * 2 * t) * Math.exp(-t * 4)) * Math.min(1, t * 500), { gain, pan, rev: 0.7 });
}
/** 鼠标点击：按下与弹起两声短促的木质敲击。 */
function click(at, pitch, gain) {
  const f = svf();
  add(fx, at, 0.09, (t) => f(noise(), pitch, 3).band * Math.exp(-t * 150) + Math.sin(2 * Math.PI * pitch * 0.42 * t) * Math.exp(-t * 95) * 0.7, { gain, rev: 0.14 });
}
bell(START + 0.12, 88, 0.035); // 纸面上的安静，只有按钮出现的一声
click(CUE.press - 0.03, 2300, 0.8);
click(CUE.press + 0.07, 3100, 0.45);
impact(CUE.press + 0.1, 0.85);
sweep(CUE.press + 0.05, 1.5, { from: 240, to: 5200, gain: 0.3, rise: false }); // 珊瑚色铺开
[64, 69, 72, 76].forEach((m, i) => bell(CUE.press + 0.14 + i * 0.06, m, 0.06, -0.45 + i * 0.3));
for (let i = 0; i < 5; i++) { // 人声下面若有若无的脉搏
  let ph = 0; add(drums, 4.8 + i * BEAT, 0.4, (x) => { ph += (44 + 40 * Math.exp(-x * 26)) / SR; return Math.sin(2 * Math.PI * ph) * Math.exp(-x * 9); }, { gain: i % 2 ? 0.14 : 0.26, rev: 0.05 });
}
sweep(CUE.erode, 2.2, { from: 2600, to: 240, gain: 0.34, rise: false, pan: -0.3 }); // 风把字吹散
riser(CUE.drop, CUE.window - CUE.drop, 0.16);
impact(CUE.window);
[76, 79, 83, 88].forEach((m, i) => bell(CUE.window + i * 0.07, m, 0.05, -0.4 + i * 0.27));
sweep(16.3, 0.7, { from: 700, to: 3800, gain: 0.12, rise: false, pan: 0.4 });
sweep(CUE.rings - 0.7, 1.4, { from: 400, to: 5200, gain: 0.26, rise: false });
impact(CUE.rings, 0.5);
[69, 76, 72].forEach((m, k) => bell(19.95 + k * 1.05, m, 0.075, [-0.6, 0, 0.6][k])); // 三位发言人依次亮起
sweep(CUE.minutes - 0.4, 1.7, { from: 5000, to: 500, gain: 0.2, rise: false });
sweep(CUE.link, CUE.landed - CUE.link, { from: 900, to: 5600, gain: 0.2, pan: 0.2 });
[84, 91].forEach((m, i) => bell(CUE.landed + i * 0.09, m, 0.1, 0.4)); // 落在原话上
riser(29, 1, 0.12);
for (let i = 0; i < 4; i++) { impact(CUE.words + i * WORD_STEP, i ? 0.42 : 0.75); sweep(CUE.words + (i + 1) * WORD_STEP - 0.42, 0.5, { from: 800, to: 7000, gain: 0.13, rise: false, pan: i % 2 ? 0.5 : -0.5 }); }
impact(CUE.burst, 0.9);
sweep(CUE.burst, 1.7, { from: 6500, to: 200, gain: 0.3, rise: false });
bell(CUE.shell + 0.3, 64, 0.12); bell(CUE.shell + 0.3, 71, 0.08);
for (let t = CUE.shell + 0.6; t < CUE.collapse; t += BEAT * 2) { // 球壳里的心跳
  let ph = 0; add(drums, t, 0.6, (x) => { ph += (40 + 22 * Math.exp(-x * 20)) / SR; return Math.sin(2 * Math.PI * ph) * Math.exp(-x * 7); }, { gain: 0.42, rev: 0.12 });
}
riser(CUE.collapse, CUE.icon - CUE.collapse, 0.17);
impact(CUE.icon, 1.1);
[60, 67, 72, 76, 79, 83, 86].forEach((m, i) => bell(CUE.icon + i * 0.085, m + 12, 0.085 - i * 0.005, -0.6 + i * 0.2));

/* ── 混响：8 线反馈延迟网络（Householder） ── */
function reverb([inL, inR]) {
  const lines = [1423, 1777, 2137, 2521, 2903, 3323, 3727, 4129].map((n) => ({ buf: new Float32Array(n), i: 0, lp: 0, g: 10 ** ((-3 * n) / SR / 2.7) }));
  const outL = new Float32Array(N), outR = new Float32Array(N), pre = Math.round(0.018 * SR), y = new Float64Array(8);
  for (let s = 0; s < N; s++) {
    let sum = 0;
    for (let k = 0; k < 8; k++) { const q = lines[k]; q.lp += (q.buf[q.i] - q.lp) * 0.42; y[k] = q.lp * q.g; sum += y[k]; }
    const a = s >= pre ? inL[s - pre] : 0, b = s >= pre ? inR[s - pre] : 0;
    for (let k = 0; k < 8; k++) { const q = lines[k]; q.buf[q.i] = y[k] - sum * 0.25 + (k % 2 ? b : a) * 0.5; q.i = (q.i + 1) % q.buf.length; }
    outL[s] = (y[0] + y[2] - y[4] + y[6]) * 0.55; outR[s] = (y[1] - y[3] + y[5] + y[7]) * 0.55;
  }
  return [outL, outR];
}
const wet = reverb(send), mix = bus();
let peak = 0;
const lowCut = [svf(), svf()];
for (let s = 0; s < N; s++) {
  const t = s / SR, fade = clamp(t / 0.05) * (1 - ramp(t, END - 1.6, END - 0.05));
  for (const c of [0, 1]) {
    const v = lowCut[c](music[c][s] + drums[c][s] + fx[c][s] + wet[c][s] * 0.8, 28, 0.7).high;
    mix[c][s] = Math.tanh(v * 1.75) * fade;
    peak = Math.max(peak, Math.abs(mix[c][s]));
  }
}
const first = Math.round(START * SR), M = N - first;
const pcm = Buffer.alloc(44 + M * 4), gain = 0.87 / peak;
pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + M * 4, 4); pcm.write("WAVEfmt ", 8); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(2, 22);
pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 4, 28); pcm.writeUInt16LE(4, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(M * 4, 40);
for (let s = 0; s < M; s++) for (const c of [0, 1]) pcm.writeInt16LE(Math.round(clamp(mix[c][s + first] * gain, -1, 1) * 32767), 44 + s * 4 + c * 2);
writeFileSync(process.argv[2] ?? "soundtrack.wav", pcm);
