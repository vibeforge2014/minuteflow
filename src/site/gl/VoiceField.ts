/**
 * 粒子声场（WebGL2，零依赖）：同一批粒子的两种形态——
 *
 *   形态 A「声谱地形」：横向是频率（低频居中、两侧对称），纵深是时间，高度与颜色来自声谱；
 *   形态 B「图像」：每个粒子落到目标矩形里属于自己的像素，拼出真实截图或品牌标志。
 *
 * morph（0–1）决定粒子走到哪一步。位置完全由顶点着色器按粒子编号推导，没有逐粒子状态：
 * 滚动可以任意倒放、跳转，CPU 每帧只上传一两行声谱。
 * 帧率持续偏低时自动减少粒子数，不影响形态。
 */
import { BANDS, ROWS_PER_SECOND, SyntheticMeeting } from "./spectrum";
import type { SpectrumSource, Tone } from "./spectrum";

const HISTORY = 256;

const VERTEX = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform vec2 uGrid;
uniform vec2 uView;
uniform float uDpr;
uniform float uTime;
uniform float uMorph;
uniform float uKeep;
uniform float uHead;
uniform vec4 uRect;
uniform vec3 uTerrain;   // 远端 y、近端 y、振幅（px）
uniform float uBarHeight;
uniform float uRadius;
uniform float uLod;
uniform float uImageReady;
uniform float uDark;
uniform vec3 uBase;
uniform vec3 uBarColor;
uniform vec3 uEmber;
uniform vec3 uPointer;   // x、y（px）、强度
uniform vec3 uPulse;     // x、y（px）、已过秒数
uniform sampler2D uSpectrum;
uniform sampler2D uImage;

out vec4 vColor;
out float vSquare;
out float vGlow;

const float FAR = 2.7;
const float SPAN = 118.0;

float hash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }

void main() {
  float id = float(gl_VertexID);
  float column = mod(id, uGrid.x);
  float row = floor(id / uGrid.x);
  vec2 uv = (vec2(column, row) + 0.5) / uGrid;
  float h1 = hash(id + 1.0);
  float h2 = hash(id * 1.37 + 7.0);

  // —— 形态 A：声谱地形 ——
  float side = uv.x * 2.0 - 1.0;
  float depth = 1.0 - uv.y;
  float z = mix(1.0, FAR, depth);
  float k = (uTerrain.y - uTerrain.x) / (1.0 - 1.0 / FAR);
  float horizon = uTerrain.y - k;
  vec2 ground = vec2(uView.x * 0.5 + side * uView.x * 0.86 / z, horizon + k / z);

  vec4 voice = textureLod(uSpectrum, vec2(pow(abs(side), 0.85), (uHead - depth * SPAN + 0.5) / ${HISTORY}.0), 0.0);
  float energy = voice.a;
  float reach = length(ground - uPointer.xy);
  energy += exp(-reach * reach / 16000.0) * 0.42 * uPointer.z * (0.7 + 0.3 * sin(uTime * 7.0 - reach * 0.05));
  float ring = length((ground - uPulse.xy) * vec2(1.0, 1.7)) - uPulse.z * 760.0;
  energy += exp(-ring * ring / 3600.0) * exp(-uPulse.z * 1.9) * 0.8;
  float swell = 0.05 * sin(side * 7.0 + uTime * 0.7) * sin(depth * 9.0 - uTime * 0.9);
  vec2 a = ground - vec2(0.0, (energy + swell) * uTerrain.z / z);

  float edge = smoothstep(1.0, 0.55, abs(side)) * smoothstep(1.0, 0.62, depth) * smoothstep(0.0, 0.05, depth);
  float lit = smoothstep(0.03, 0.42, energy);
  vec3 tone = voice.a > 0.012 ? voice.rgb / max(voice.a, 0.001) : uBase;
  vec3 colorA = mix(uBase, clamp(tone, 0.0, 1.0), lit);
  colorA = mix(colorA, vec3(1.0, 0.95, 0.9), smoothstep(0.7, 1.2, energy) * 0.4 * uDark);
  float alphaA = edge * mix(mix(0.34, 0.26, uDark), 0.95, lit);
  float sizeA = (1.25 + lit * 1.35) * (1.5 / z + 0.28);

  // —— 形态 B：目标图像 ——
  vec2 inside = uv * uRect.zw;
  vec2 b = uRect.xy + inside;
  float bar = step(inside.y, uBarHeight);
  vec2 imageUv = vec2(uv.x, (inside.y - uBarHeight) / max(1.0, uRect.w - uBarHeight));
  vec4 texel = textureLod(uImage, imageUv, uLod);
  vec4 colorB = mix(vec4(uBase, 0.0), texel, uImageReady);
  colorB = mix(colorB, vec4(uBarColor, 1.0), bar);
  vec2 corner = max(abs(inside - uRect.zw * 0.5) - uRect.zw * 0.5 + uRadius, 0.0);
  colorB.a *= step(length(corner), uRadius);
  float sizeB = max(uRect.z / uGrid.x, uRect.w / uGrid.y) * 1.12;

  // —— 迁移：中间先动、两侧跟上，途中卷起湍流并向镜头鼓起 ——
  float stays = step(h2, uKeep);
  float delay = h1 * 0.5 + abs(side) * 0.3 + depth * 0.2;
  float t = clamp(uMorph * 2.0 - delay, 0.0, 1.0) * (1.0 - stays);
  float s = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
  float air = sin(3.14159265 * s);
  vec2 position = mix(a, b, s);
  vec2 flow = vec2(
    sin(position.y * 0.0085 + uTime * 0.55 + h1 * 2.2) + 0.5 * sin(position.x * 0.017 - uTime * 0.8),
    cos(position.x * 0.0075 - uTime * 0.5 + h2 * 2.2) + 0.5 * cos(position.y * 0.019 + uTime * 0.7)
  );
  position += flow * air * mix(26.0, 118.0, h2);
  float bulge = air * (h1 * h1 * 0.75 - 0.08);
  position += (position - uView * vec2(0.5, 0.46)) * bulge;

  // 已成形的图像仍是粒子：指针经过会被拨开。
  vec2 away = position - uPointer.xy;
  float push = exp(-dot(away, away) / 2600.0) * uPointer.z * s;
  position += normalize(away + 0.001) * push * (18.0 + 26.0 * h1);

  // 起飞的粒子被点亮成余烬色，落位时才显出自己那一格像素。
  vec4 flying = vec4(mix(colorA, uEmber, air * (0.35 + 0.5 * h1)), max(alphaA, air * (0.3 + 0.6 * h2) * step(0.02, colorB.a)));
  vColor = mix(flying, colorB, smoothstep(0.62, 1.0, s));
  vSquare = smoothstep(0.86, 1.0, s) * (1.0 - min(1.0, push * 3.0));
  vGlow = uDark * (1.0 - smoothstep(0.6, 1.0, s)) * 0.42;
  float size = mix(sizeA, sizeB, s) * (1.0 + bulge * 2.4);
  gl_PointSize = max(1.0, size * uDpr);
  gl_Position = vColor.a < 0.004
    ? vec4(2.0, 2.0, 2.0, 1.0)
    : vec4(position / uView * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in vec4 vColor;
in float vSquare;
in float vGlow;
uniform float uAlpha;
out vec4 outColor;

void main() {
  float round = smoothstep(0.5, 0.32, length(gl_PointCoord - 0.5));
  float alpha = vColor.a * mix(round, 1.0, vSquare) * uAlpha;
  // 预乘输出：深色下地形粒子部分叠加发光，成像后回到普通混合。
  outColor = vec4(vColor.rgb * alpha, alpha * (1.0 - vGlow));
}`;

type Rgb = [number, number, number];

export interface FieldPalette {
  dark: boolean;
  base: Rgb;
  bar: Rgb;
  tones: Record<Tone, Rgb>;
}

export interface FieldLayout {
  /** 目标图像矩形（相对画布，CSS px）。 */
  rect: { x: number; y: number; width: number; height: number };
  barHeight?: number;
  radius?: number;
  terrain: { far: number; near: number; amplitude: number };
}

export interface FieldOptions {
  columns: number;
  rows: number;
  /** 始终留在地形里的粒子比例。 */
  keep?: number;
  onSpeaker?: (tone: Tone) => void;
  onLost?: () => void;
}

const MIN_COLUMNS = 170;

const uniformNames = [
  "uGrid", "uView", "uDpr", "uTime", "uMorph", "uKeep", "uHead", "uRect", "uTerrain", "uBarHeight", "uRadius",
  "uLod", "uImageReady", "uDark", "uBase", "uBarColor", "uEmber", "uPointer", "uPulse", "uSpectrum", "uImage", "uAlpha"
] as const;

/** 首选独立或集成 GPU；软件渲染会拖慢整页，直接回退到静态版。 */
const contextOptions: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  premultipliedAlpha: true,
  failIfMajorPerformanceCaveat: true
};

let supported: boolean | undefined;

export function supportsVoiceField() {
  if (supported === undefined) {
    const probe = document.createElement("canvas").getContext("webgl2", contextOptions);
    supported = !!probe && probe.getParameter(probe.MAX_VERTEX_TEXTURE_IMAGE_UNITS) >= 2;
    probe?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return supported;
}

export class VoiceField {
  morph = 0;
  alpha = 1;
  pointer = { x: 0, y: 0, strength: 0 };
  source: SpectrumSource = new SyntheticMeeting();

  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly spectrum: WebGLTexture;
  private readonly image: WebGLTexture;
  private readonly uniforms: Record<(typeof uniformNames)[number], WebGLUniformLocation | null>;
  private readonly line = new Float32Array(BANDS);
  private readonly pixels = new Uint8Array(BANDS * 4);
  private columns: number;
  private rows: number;
  private written = 0;
  private pending = 0;
  private time = 0;
  private pulseAge = 99;
  private pulsePoint = { x: 0, y: 0 };
  private slowFrames = 0;
  private imageWidth = 1;
  private imageReady = 0;
  private imageRequest = 0;
  private lastTone: Tone | null = null;
  private width = 1;
  private height = 1;
  private ratio = 1;
  private disposed = false;
  private layout: FieldLayout = {
    rect: { x: 0, y: 0, width: 1, height: 1 },
    terrain: { far: 0, near: 1, amplitude: 1 }
  };
  private palette: FieldPalette;

  constructor(private readonly canvas: HTMLCanvasElement, palette: FieldPalette, private readonly options: FieldOptions) {
    const gl = canvas.getContext("webgl2", contextOptions);
    if (!gl || gl.isContextLost()) throw new Error("WebGL2 不可用");
    this.gl = gl;
    this.palette = palette;
    this.columns = options.columns;
    this.rows = options.rows;
    this.program = this.link();
    this.uniforms = Object.fromEntries(
      uniformNames.map((name) => [name, gl.getUniformLocation(this.program, name)])
    ) as typeof this.uniforms;
    this.vao = gl.createVertexArray()!;
    this.spectrum = this.createTexture(gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, BANDS, HISTORY, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.image = this.createTexture(gl.LINEAR_MIPMAP_LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    // 首帧就是一片已经在流动的地形，而不是从平地慢慢长出来。
    for (let i = 0; i < HISTORY; i += 1) this.writeRow();
    canvas.addEventListener("webglcontextlost", this.handleLost);
  }

  setPalette(palette: FieldPalette) {
    this.palette = palette;
  }

  setLayout(layout: FieldLayout) {
    this.layout = layout;
  }

  resize(width: number, height: number, ratio: number) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.ratio = ratio;
    this.canvas.width = Math.round(this.width * ratio);
    this.canvas.height = Math.round(this.height * ratio);
  }

  async setImage(url: string) {
    const request = ++this.imageRequest;
    const element = new Image();
    element.src = url;
    try {
      await element.decode();
    } catch {
      return; // 截图没取到时粒子仍会聚拢，随后由页面里的 <img> 接手。
    }
    if (this.disposed || request !== this.imageRequest || this.gl.isContextLost()) return;
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, this.image);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, element);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.imageWidth = element.naturalWidth;
    this.imageReady = 1;
  }

  /** 从一点荡开一圈涟漪。 */
  pulse(x: number, y: number) {
    this.pulsePoint = { x, y };
    this.pulseAge = 0;
  }

  frame(dt: number) {
    if (this.disposed || this.gl.isContextLost()) return;
    const step = Math.min(dt, 0.1);
    this.time += step;
    this.pulseAge += step;
    this.pending += step * ROWS_PER_SECOND;
    while (this.pending >= 1) {
      this.pending -= 1;
      this.writeRow();
    }
    this.adapt(dt);
    this.draw();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const { gl } = this;
    this.canvas.removeEventListener("webglcontextlost", this.handleLost);
    gl.deleteTexture(this.spectrum);
    gl.deleteTexture(this.image);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }

  private handleLost = () => {
    this.options.onLost?.();
  };

  private adapt(dt: number) {
    // 后台恢复的长帧不算慢；连续约一秒低于 40 帧才降一档。
    if (dt > 0.2) return;
    this.slowFrames = dt > 1 / 40 ? this.slowFrames + 1 : Math.max(0, this.slowFrames - 2);
    if (this.slowFrames < 36 || this.columns <= MIN_COLUMNS) return;
    this.slowFrames = 0;
    this.columns = Math.max(MIN_COLUMNS, Math.round(this.columns * 0.78));
    this.rows = Math.max(100, Math.round(this.rows * 0.78));
  }

  private writeRow() {
    const { gl } = this;
    const tone = this.source.next(this.line);
    if (tone !== this.lastTone) {
      this.lastTone = tone;
      this.options.onSpeaker?.(tone);
    }
    const color = this.palette.tones[tone];
    // 颜色按能量预乘，发言人交接处插值时不会混出脏色。
    for (let band = 0; band < BANDS; band += 1) {
      const energy = this.line[band];
      this.pixels[band * 4] = color[0] * energy * 255;
      this.pixels[band * 4 + 1] = color[1] * energy * 255;
      this.pixels[band * 4 + 2] = color[2] * energy * 255;
      this.pixels[band * 4 + 3] = energy * 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.spectrum);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, this.written % HISTORY, BANDS, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels);
    this.written += 1;
  }

  private draw() {
    const { gl, uniforms: u, layout, palette } = this;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.alpha <= 0.001) return;
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.image);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.spectrum);
    gl.uniform1i(u.uSpectrum, 0);
    gl.uniform1i(u.uImage, 1);
    gl.uniform2f(u.uGrid, this.columns, this.rows);
    gl.uniform2f(u.uView, this.width, this.height);
    gl.uniform1f(u.uDpr, this.ratio);
    gl.uniform1f(u.uTime, this.time);
    gl.uniform1f(u.uMorph, this.morph);
    gl.uniform1f(u.uKeep, this.options.keep ?? 0);
    // 比最新一行晚一行，行间插值始终有数据可用。
    gl.uniform1f(u.uHead, ((this.written - 2 + this.pending) % HISTORY) + HISTORY);
    gl.uniform4f(u.uRect, layout.rect.x, layout.rect.y, layout.rect.width, layout.rect.height);
    gl.uniform3f(u.uTerrain, layout.terrain.far, layout.terrain.near, layout.terrain.amplitude);
    gl.uniform1f(u.uBarHeight, layout.barHeight ?? 0);
    gl.uniform1f(u.uRadius, layout.radius ?? 0);
    gl.uniform1f(u.uLod, Math.max(0, Math.log2(this.imageWidth / this.columns)));
    gl.uniform1f(u.uImageReady, this.imageReady);
    gl.uniform1f(u.uDark, palette.dark ? 1 : 0);
    gl.uniform3fv(u.uBase, palette.base);
    gl.uniform3fv(u.uBarColor, palette.bar);
    gl.uniform3fv(u.uEmber, palette.tones.a);
    gl.uniform3f(u.uPointer, this.pointer.x, this.pointer.y, this.pointer.strength);
    gl.uniform3f(u.uPulse, this.pulsePoint.x, this.pulsePoint.y, this.pulseAge);
    gl.uniform1f(u.uAlpha, this.alpha);
    gl.drawArrays(gl.POINTS, 0, this.columns * this.rows);
  }

  private createTexture(minFilter: number) {
    const { gl } = this;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private link() {
    const { gl } = this;
    const program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = (gl.getAttachedShaders(program) ?? []).map((shader) => gl.getShaderInfoLog(shader)).join("\n");
      gl.deleteProgram(program);
      throw new Error(`粒子声场着色器未能启用：${log}`);
    }
    return program;
  }
}
