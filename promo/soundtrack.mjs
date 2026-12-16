// 宣传片配乐与音效：纯程序合成（无外部素材，无版权问题），与画面的转场时刻逐一对齐。
//   node promo/soundtrack.mjs out.wav [时长秒]
// 事件写在“故事时间轴”上，与 index.html 的场景时刻一致；STORY_CUTS 必须与 index.html 的 CUTS 相同。
import { writeFileSync } from "node:fs";

const STORY_CUTS = [[0, 9.3], [12.5, 53]];
const SR = 48000;
const out = process.argv[2] ?? "soundtrack.wav";
const filmDur = Number(process.argv[3] ?? STORY_CUTS.reduce((a, [s, e]) => a + e - s, 0));
const N = Math.ceil(filmDur * SR);
const dryL = new Float32Array(N), dryR = new Float32Array(N);
const sendL = new Float32Array(N), sendR = new Float32Array(N);

/** 故事时间 → 成片时间；落在被剪掉区间里的事件返回 null。 */
function film(st) {
  let acc = 0;
  for (const [s, e] of STORY_CUTS) {
    if (st >= s && st <= e) return acc + st - s;
    acc += e - s;
  }
  return null;
}
let seed = 1234567;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const noise = () => rnd() * 2 - 1;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));

/** 往总线写一个声音：fn(t 秒, i 序号) → 单声道样本；pan -1..1；rev 为混响送出量。 */
function place(storyT, dur, fn, { gain = 1, pan = 0, rev = 0.2 } = {}) {
  const ft = film(storyT);
  if (ft == null) return;
  const s0 = Math.floor(ft * SR), n = Math.floor(dur * SR);
  const gl = gain * Math.cos(((pan + 1) * Math.PI) / 4), gr = gain * Math.sin(((pan + 1) * Math.PI) / 4);
  for (let i = 0; i < n && s0 + i < N; i++) {
    if (s0 + i < 0) continue;
    const v = fn(i / SR, i);
    dryL[s0 + i] += v * gl; dryR[s0 + i] += v * gr;
    sendL[s0 + i] += v * gl * rev; sendR[s0 + i] += v * gr * rev;
  }
}
/** Chamberlin 状态变量滤波器。 */
function svf() {
  let low = 0, band = 0;
  return (x, fc, q = 0.7) => {
    const f = 2 * Math.sin((Math.PI * Math.min(fc, SR / 6)) / SR);
    low += f * band; const high = x - low - q * band; band += f * high;
    return { low, band, high };
  };
}
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

/* ── 底层铺垫：温暖的锯齿和弦，随段落起伏 ── */
const CHORDS = [[45, 57, 60, 64, 67, 71], [41, 57, 60, 64, 65, 69], [48, 55, 60, 64, 67, 71], [43, 55, 59, 62, 67, 69]];
// 强度曲线（成片时间）
const INT = [[0, 0], [1.2, 0.25], [4.6, 0.45], [5.0, 0.15], [6.2, 0.4], [15, 0.55], [16.5, 0.85], [21, 0.7], [22.3, 1], [33.5, 1], [38.5, 0.8], [43, 0.9], [44.5, 0.75], [48, 0.55], [filmDur, 0]];
const intensity = (t) => {
  let i = 0; while (i < INT.length - 2 && t > INT[i + 1][0]) i++;
  const [a, va] = INT[i], [b, vb] = INT[i + 1];
  const p = clamp((t - a) / (b - a));
  return va + (vb - va) * (0.5 - 0.5 * Math.cos(Math.PI * p));
};
{
  const BAR = 3.2;
  const phases = new Float64Array(64);
  const fl = svf(), fr = svf();
  for (let s = 0; s < N; s++) {
    const t = s / SR;
    const ci = Math.floor(t / BAR), within = t / BAR - ci;
    const xf = clamp((within - 0.85) / 0.15);
    const env = intensity(t);
    if (env <= 0.0001) continue;
    let l = 0, r = 0;
    for (const [idx, w] of [[ci, 1 - xf], [ci + 1, xf]]) {
      if (w <= 0) continue;
      let k = (idx % 2) * 18; // 按和弦序号奇偶分配振荡器，跨小节时相位连续
      const chord = CHORDS[idx % CHORDS.length];
      chord.forEach((m, n) => {
        for (const det of [-0.08, 0, 0.08]) {
          const ph = (phases[k] += hz(m + det) / SR) % 1; phases[k] = ph;
          const v = (2 * ph - 1) * w * (n === 0 ? 1.4 : 0.55);
          if (det < 0) l += v; else if (det > 0) r += v; else { l += v * 0.6; r += v * 0.6; }
          k++;
        }
      });
    }
    const cut = 380 + env * 1500 + 220 * Math.sin(t * 0.7);
    const L = fl(l, cut, 0.9).low, R = fr(r, cut, 0.9).low;
    const g = 0.022 * env;
    dryL[s] += L * g; dryR[s] += R * g;
    sendL[s] += L * g * 0.5; sendR[s] += R * g * 0.5;
  }
}

/* ── 开场：随声波起伏的呼吸声与低频嗡鸣 ── */
{
  const f = svf();
  place(0.3, 4.95, (t) => {
    const st = t + 0.3;
    const sp = Math.abs(Math.sin(st * 5.1) * Math.sin(st * 2.3 + 1.1)) * 0.75 + Math.abs(Math.sin(st * 9.7 + 0.4)) * 0.25;
    const grow = clamp((st - 1) / 1.2) * (1 + clamp((st - 4.4) / 0.8) * 1.5);
    const breath = f(noise(), 600 + sp * 1600, 1.2).band * 0.35;
    const hum = Math.sin(2 * Math.PI * 110 * st) * 0.25 + Math.sin(2 * Math.PI * 220.5 * st) * 0.12;
    return (breath + hum) * (0.25 + sp * 0.75) * grow * 0.5;
  }, { gain: 0.5, rev: 0.4 });
}

/* ── 音效库 ── */
function impact(st, size = 1) {
  const f = svf();
  place(st, 2.2, (t) => {
    const boom = Math.sin(2 * Math.PI * (38 + 90 * Math.exp(-t * 9)) * t) * Math.exp(-t * 2.2);
    const crack = f(noise(), 2400, 0.8).low * Math.exp(-t * 28);
    return (boom * 0.9 + crack * 0.5) * size;
  }, { gain: 0.75, rev: 0.45 });
}
function whoosh(st, dur, { up = true, gain = 0.35, pan = 0 } = {}) {
  const f = svf();
  place(st, dur, (t) => {
    const p = t / dur;
    const env = Math.sin(Math.PI * (up ? p ** 1.6 : 1 - (1 - p) ** 1.6)) ** 2;
    const fc = up ? 300 + 5200 * p ** 2 : 5000 - 4600 * p;
    return f(noise(), fc, 0.5).band * env;
  }, { gain, pan, rev: 0.35 });
}
function riser(st, dur) {
  const f = svf();
  let ph = 0;
  place(st, dur, (t) => {
    const p = t / dur;
    ph += (180 + 1400 * p ** 2.2) / SR;
    const tone = Math.sin(2 * Math.PI * ph) * 0.4 + Math.sin(4 * Math.PI * ph * 1.003) * 0.15;
    return (tone + f(noise(), 800 + 7000 * p * p, 0.6).band * 0.8) * p ** 2.5;
  }, { gain: 0.38, rev: 0.3 });
}
function tick(st, pitch = 3200, gain = 0.12, pan = 0) {
  place(st, 0.05, (t) => Math.sin(2 * Math.PI * pitch * t) * Math.exp(-t * 140), { gain, pan, rev: 0.1 });
}
function kick(st, gain = 0.5) {
  place(st, 0.45, (t) => Math.tanh(1.6 * Math.sin(2 * Math.PI * (44 + 80 * Math.exp(-t * 30)) * t)) * Math.exp(-t * 7), { gain, rev: 0.02 });
}
function hat(st, gain = 0.05, pan = 0) {
  const f = svf();
  place(st, 0.08, (t) => f(noise(), 9000, 0.4).high * Math.exp(-t * 60), { gain, pan, rev: 0.05 });
}
function bell(st, midi, gain = 0.2, pan = 0) {
  const f0 = hz(midi);
  place(st, 4, (t) => Math.sin(2 * Math.PI * f0 * t + 2.2 * Math.exp(-t * 2.5) * Math.sin(2 * Math.PI * f0 * 3.5 * t)) * Math.exp(-t * 1.4), { gain, pan, rev: 0.6 });
}
function tock(st, gain = 0.22) {
  place(st, 0.2, (t) => Math.sin(2 * Math.PI * (820 + 300 * Math.exp(-t * 60)) * t) * Math.exp(-t * 30), { gain, rev: 0.25 });
}

/* ── 按分镜下音 ── */
const TB = 5.2;
whoosh(TB - 0.9, 1.0, { gain: 0.3 });
impact(TB, 0.8);
// 每个字落定的一声轻响：时刻与 index.html 的 landTime 同一公式
for (let i = 0; i < 92; i++) {
  const land = TB + 0.42 + i * 0.024 + 0.85;
  if (i % 2 === 0) tick(land, 2600 + rnd() * 1800, 0.07, (rnd() - 0.5) * 0.8);
}
// 纪要：高亮、飞卡
for (let i = 0; i < 3; i++) { whoosh(12.7 + i * 0.32, 0.45, { gain: 0.1, pan: -0.4 }); }
for (let i = 0; i < 3; i++) { whoosh(13.45 + i * 0.42, 0.7, { gain: 0.18, pan: 0.5 }); tick(13.45 + i * 0.42 + 0.55, 1800, 0.12, 0.5); }
tock(15.25, 0.18);
// 节拍：从纪要开始进入律动
for (let t = 12.5; t < 41.7; t += 0.5) {
  const inE = t >= 25.5 && t < 37.2;
  if (t > 18.3 && t < 19.4) continue; // 揭幕前留白
  kick(t, inE ? 0.5 : 0.34);
  if (t >= 19.5) hat(t + 0.25, inE ? 0.07 : 0.045, 0.3);
}
// 揭幕
whoosh(17.9, 0.8, { gain: 0.35 });
impact(18.6, 1);
whoosh(20.2, 1.4, { up: false, gain: 0.1, pan: 0.6 }); // 玻璃反光扫过
// 潜入录音条
riser(23.7, 1.75);
impact(25.5, 0.9);
// 五项能力
for (const b of [27.85, 30.2, 32.55, 34.9]) { whoosh(b - 0.3, 0.45, { gain: 0.16 }); tock(b, 0.2); }
impact(33.3, 0.45); tick(33.3, 1500, 0.25); // 核验印章
for (let i = 0; i < 7; i++) bell(34.9 + 0.55 + i * 0.07, [81, 84, 86, 88, 91, 93, 96][i], 0.035, -0.6 + i * 0.2);
// 视图环
whoosh(36.7, 1.0, { gain: 0.32 });
impact(37.0, 0.6);
for (let i = 0; i < 6; i++) whoosh(37.2 + i * 0.35, 0.35, { up: false, gain: 0.06 * (1 - i / 6), pan: i % 2 ? 0.6 : -0.6 });
riser(41.0, 1.1);
// 隐私边界
impact(42.1, 0.7);
whoosh(42.15, 0.95, { up: false, gain: 0.12 });
tick(43.75, 900, 0.35); tick(43.77, 2400, 0.18); // 锁扣合
// 收成图标
whoosh(45.6, 0.75, { gain: 0.28 });
impact(47.05, 0.75);
[[69, 0], [76, 0.08], [81, 0.16], [83, 0.3], [85, 0.46]].forEach(([m, d], i) => bell(47.05 + d, m, 0.11, -0.4 + i * 0.2));

/* ── 混响（Schroeder：并联梳状 + 串联全通）与母带 ── */
function reverb(input, offs) {
  const combs = [1557, 1617, 1491, 1422].map((d) => ({ buf: new Float32Array(d + offs), i: 0, fb: 0.82, lp: 0 }));
  const aps = [225, 556].map((d) => ({ buf: new Float32Array(d + offs), i: 0 }));
  const o = new Float32Array(N);
  for (let s = 0; s < N; s++) {
    let acc = 0;
    for (const c of combs) {
      const y = c.buf[c.i];
      c.lp = y * 0.7 + c.lp * 0.3;
      c.buf[c.i] = input[s] + c.lp * c.fb;
      c.i = (c.i + 1) % c.buf.length;
      acc += y;
    }
    for (const a of aps) {
      const y = a.buf[a.i];
      const v = -acc * 0.5 + y;
      a.buf[a.i] = acc + y * 0.5;
      a.i = (a.i + 1) % a.buf.length;
      acc = v;
    }
    o[s] = acc * 0.25;
  }
  return o;
}
const wetL = reverb(sendL, 0), wetR = reverb(sendR, 23);
let peak = 0;
const mixL = new Float32Array(N), mixR = new Float32Array(N);
for (let s = 0; s < N; s++) {
  const t = s / SR;
  const fade = clamp(t / 0.05) * clamp((filmDur - t) / 1.2);
  mixL[s] = Math.tanh((dryL[s] + wetL[s]) * 1.2) * fade;
  mixR[s] = Math.tanh((dryR[s] + wetR[s]) * 1.2) * fade;
  peak = Math.max(peak, Math.abs(mixL[s]), Math.abs(mixR[s]));
}
const norm = 0.89 / (peak || 1);
const buf = Buffer.alloc(44 + N * 4);
buf.write("RIFF", 0); buf.writeUInt32LE(36 + N * 4, 4); buf.write("WAVE", 8);
buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
buf.write("data", 36); buf.writeUInt32LE(N * 4, 40);
for (let s = 0; s < N; s++) {
  buf.writeInt16LE(Math.round(clamp(mixL[s] * norm, -1, 1) * 32767), 44 + s * 4);
  buf.writeInt16LE(Math.round(clamp(mixR[s] * norm, -1, 1) * 32767), 46 + s * 4);
}
writeFileSync(out, buf);
console.log(`音轨：${out}（${filmDur.toFixed(1)}s，峰值归一 ${norm.toFixed(2)}×）`);
