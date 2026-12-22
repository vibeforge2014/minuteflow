/**
 * 宣传片的粒子引擎（WebGL2，零依赖）。
 *
 * 全片只有一批粒子：每一帧由「形态 A、形态 B、迁移进度」推导，没有逐粒子状态，
 * 所以同一个 t 永远画出同一帧。管线：多个子帧累加（动态模糊）→ 辉光 → 合成。
 */
export const COLS = 960, ROWS = 600;
export const KIND = { terrain: 0, dust: 1, image: 2, rings: 3, shell: 4 };
const FOCAL = 1600; // 相机距画面 1600 时，世界单位与 1080p 像素一一对应
export const SPECTRUM_ROWS = 2048;

const CAMERA = `
uniform mat4 uView;
uniform vec2 uFocus;   // 对焦距离、光圈
vec4 project(vec3 v) { return vec4(v.x * ${FOCAL}.0 / 960.0, v.y * ${FOCAL}.0 / 540.0, 0.0, -v.z); }
float blurAt(float d) { return min(46.0, abs(d - uFocus.x) / max(d, 1.0) * uFocus.y); }
`;

const FIELD_VS = `#version 300 es
precision highp float;
precision highp sampler2D;
${CAMERA}
struct Shape { vec3 p; vec4 c; float s; float square; };
uniform float uTime, uMorph, uHead, uAlpha, uSwirl, uPunch;
uniform int uKindA, uKindB;
uniform mat4 uModelA, uModelB;
uniform vec4 uSizeA, uSizeB;     // 宽、高、圆角、LOD
uniform float uAmplitude;        // 地形起伏
uniform vec3 uVoices;            // 三位发言人的响度
uniform vec3 uTone[3];
uniform sampler2D uSpectrum, uTexA, uTexB;
out vec4 vColor;
out float vSquare;
out float vGlow;

// 整数哈希（PCG）：sin 哈希在连续编号上会聚成条纹。
float hash(float n) { uint v = floatBitsToUint(n) * 747796405u + 2891336453u; v = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u; return float((v >> 22u) ^ v) / 4294967295.0; }
const float TAU = 6.2831853;
const float WINDOW_GAIN = 1.22;

Shape terrain(vec2 uv, vec2 cell, float h1, float h2) {
  float side = uv.x * 2.0 - 1.0, depth = 1.0 - uv.y;
  vec4 voice = textureLod(uSpectrum, vec2(pow(abs(side), 0.85), (uHead - depth * 118.0 + 0.5) / ${SPECTRUM_ROWS}.0), 0.0);
  float e = voice.a, swell = 0.035 * sin(side * 9.0 + uTime * 0.7) * sin(depth * 11.0 - uTime * 0.9);
  Shape o;
  o.p = vec3(side * 2500.0, -250.0 + (e + swell) * uAmplitude, 620.0 - depth * 4300.0);
  float lit = smoothstep(0.03, 0.42, e);
  vec3 rest = vec3(0.42, 0.34, 0.29);
  o.c.rgb = mix(rest, voice.a > 0.012 ? voice.rgb / voice.a : rest, lit);
  o.c.rgb = mix(o.c.rgb, vec3(1.0, 0.95, 0.9), smoothstep(0.6, 1.1, e) * 0.45);
  o.c.a = smoothstep(1.0, 0.5, abs(side)) * smoothstep(1.0, 0.6, depth) * mix(0.26, 0.8, lit) * mix(1.0, 0.34, depth);
  o.s = 3.0 + lit * 3.4;
  if (mod(cell.x, 2.0) > 0.5 || mod(cell.y, 2.0) > 0.5) {   // 其余粒子是浮在地形上方的微尘
    o.p.y += h1 * h1 * 620.0 + 20.0;
    o.p.x += sin(uTime * 0.4 + h2 * 20.0) * 30.0;
    o.c.a *= h2 < 0.05 ? 0.55 : 0.0;
    o.s = 2.6;
  }
  o.square = 0.0;
  return o;
}

Shape dust(float h1, float h2, float h3) {
  Shape o;
  o.p = vec3((h1 - 0.5) * 4200.0, (h2 - 0.5) * 2000.0, 500.0 - h3 * 3200.0);
  o.p += 90.0 * vec3(sin(uTime * 0.5 + h2 * 17.0), cos(uTime * 0.42 + h3 * 21.0), sin(uTime * 0.36 + h1 * 13.0));
  float k = hash(h1 * 91.7);
  o.c = vec4(mix(uTone[k < 0.6 ? 0 : k < 0.8 ? 1 : 2], vec3(0.95, 0.86, 0.78), h2 * 0.5), h3 < 0.2 ? 0.85 : 0.04);
  o.s = 2.4 + h1 * 4.6;
  o.square = 0.0;
  return o;
}

Shape picture(vec2 uv, mat4 model, vec4 size, sampler2D tex) {
  Shape o;
  vec2 local = (uv - 0.5) * size.xy;
  o.p = (model * vec4(local.x, -local.y, 0.0, 1.0)).xyz;
  o.c = textureLod(tex, uv, size.w);
  vec2 corner = max(abs(local) - size.xy * 0.5 + size.z, 0.0);
  o.c.a *= step(length(corner), size.z + 0.01);
  if (size.z > 0.0) o.c.rgb *= WINDOW_GAIN;
  o.s = max(size.x / ${COLS}.0, size.y / ${ROWS}.0) * 1.16;
  o.square = 1.0;
  return o;
}

Shape rings(vec2 uv, float h1, float h2) {
  Shape o;
  float who = floor(uv.x * 3.0);
  int k = int(who);
  float theta = fract(uv.x * 3.0) * TAU + uv.y * 0.2;
  float layer = floor(uv.y * 30.0) / 30.0;
  float level = k == 0 ? uVoices.x : k == 1 ? uVoices.y : uVoices.z;
  float spin = uTime * (0.5 + who * 0.12);
  float wave = sin(theta * (5.0 + who * 2.0) + spin * 2.0 + layer * 5.0) * 0.55
    + sin(theta * (11.0 + who) - spin * 3.1 + layer * 9.0) * 0.3 + sin(theta * 23.0 + spin * 5.0) * 0.15 * level;
  float radius = 118.0 + layer * 112.0 + wave * (7.0 + 42.0 * level) * (0.35 + layer);
  float lift = (layer - 0.5) * 90.0 + sin(theta * 3.0 + spin * 1.6 + layer * 6.0) * (14.0 + 46.0 * level);
  vec3 q = vec3(cos(theta) * radius, sin(theta) * radius, lift);
  float a = 0.42 * sin(uTime * 0.6 + who * 2.1), b = 0.55 * cos(uTime * 0.5 + who * 1.3);
  q.yz = mat2(cos(a), sin(a), -sin(a), cos(a)) * q.yz;
  q.xz = mat2(cos(b), sin(b), -sin(b), cos(b)) * q.xz;
  o.p = q + vec3((who - 1.0) * 590.0, 60.0, 0.0);
  o.c = vec4(mix(uTone[k], vec3(1.0, 0.95, 0.9), 0.35 * level * smoothstep(0.4, 1.0, abs(wave))), (0.05 + 0.2 * level) * (0.5 + layer * 0.6));
  o.s = 1.9 + 1.0 * level;
  if (h2 < 0.012) { o.p += normalize(q) * h1 * 150.0; o.c.a = 0.5 * (0.3 + level); o.s = 3.2; }
  o.square = 0.0;
  return o;
}

Shape shell(vec2 uv, float h1, float h2, float h3) {
  Shape o;
  vec3 centre = vec3(0.0, 90.0, 0.0);
  if (h3 < 0.8) {
    float lat = (floor(uv.y * 90.0) + 0.5) / 90.0;
    float y = 1.0 - 2.0 * lat, r = sqrt(1.0 - y * y), phi = uv.x * TAU + uTime * 0.22;
    vec3 n = vec3(cos(phi) * r, y, sin(phi) * r);
    float ripple = sin(n.x * 7.0 + uTime * 1.5) * sin(n.y * 9.0 - uTime * 1.2) * 5.0;
    o.p = centre + n * (352.0 + ripple + uPunch * 26.0);
    vec3 v = normalize(mat3(uView) * n);
    float rim = pow(1.0 - abs(v.z), 2.4);
    o.c = vec4(mix(uTone[0], vec3(1.0, 0.86, 0.76), rim * 0.6), 0.025 + rim * 0.34 + uPunch * 0.05);
    o.s = 2.1;
  } else {
    // 球里是还在起伏的声线：声音没有离开过。
    float k = floor(h1 * 3.0), lane = floor(h2 * 4.0), x = fract(uv.x * 7.0 + h2) * 2.0 - 1.0;
    float gate = exp(-x * x * 4.5);
    float wave = sin(x * (9.0 + k * 3.0 + lane) + uTime * (3.0 + k * 0.6) + k * 2.1 + lane * 0.5) * (0.6 + 0.4 * sin(uTime * 4.1 + k * 2.0));
    o.p = centre + vec3(x * 268.0, wave * gate * (72.0 + lane * 14.0) + pow(hash(h1 * 53.0) - 0.5, 3.0) * 26.0, (k - 1.0) * 60.0 + lane * 9.0);
    o.c = vec4(mix(uTone[int(k)], vec3(1.0, 0.95, 0.9), 0.2), 0.16 * smoothstep(1.0, 0.6, abs(x)));
    o.s = 2.2;
  }
  o.square = 0.0;
  return o;
}

Shape shape(int kind, vec2 uv, vec2 cell, vec3 h, mat4 model, vec4 size, sampler2D tex) {
  if (kind == 0) return terrain(uv, cell, h.x, h.y);
  if (kind == 1) return dust(h.x, h.y, h.z);
  if (kind == 2) return picture(uv, model, size, tex);
  if (kind == 3) return rings(uv, h.x, h.y);
  return shell(uv, h.x, h.y, h.z);
}

void main() {
  float id = float(gl_VertexID);
  vec2 cell = vec2(mod(id, ${COLS}.0), floor(id / ${COLS}.0));
  vec2 uv = (cell + 0.5) / vec2(${COLS}.0, ${ROWS}.0);
  vec3 h = vec3(hash(id + 1.0), hash(id * 1.37 + 7.0), hash(id * 0.73 + 19.0));
  Shape o = shape(uKindA, uv, cell, h, uModelA, uSizeA, uTexA);
  float air = 0.0;
  if (uMorph > 0.0) {
    Shape b = shape(uKindB, uv, cell, h, uModelB, uSizeB, uTexB);
    float delay = h.x * 0.5 + abs(uv.x - 0.5) * 0.6 + (1.0 - uv.y) * 0.2;
    float t = clamp(uMorph * 2.0 - delay, 0.0, 1.0);
    float s = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    air = sin(3.14159265 * s);
    vec3 p = mix(o.p, b.p, s);
    vec3 flow = vec3(
      sin(p.y * 0.006 + uTime * 0.9 + h.x * 2.4) + 0.5 * sin(p.z * 0.011 - uTime * 1.1),
      cos(p.x * 0.0055 - uTime * 0.8 + h.y * 2.4) + 0.5 * cos(p.z * 0.013 + uTime),
      sin(p.x * 0.007 + p.y * 0.005 + uTime * 0.7));
    p += flow * air * mix(20.0, 150.0, h.y) * uSwirl;
    p.z += air * h.x * h.x * 620.0 * uSwirl;
    float visible = step(0.02, max(o.c.a, b.c.a));
    vec4 flying = vec4(mix(mix(o.c.rgb, b.c.rgb, s), uTone[0] * 1.15, air * (0.25 + 0.45 * h.x)), mix(o.c.a, b.c.a, s));
    // 图像形态的粒子是密铺的：起飞后要大幅变淡，否则几十万粒叠在一起会糊成白光。
    flying.a = max(flying.a * (1.0 - air * 0.9), air * mix(0.045, 0.24, step(h.z, 0.12)) * visible);
    o.p = p;
    o.c = flying;
    o.s = mix(o.s, b.s, s) * (1.0 + air * 0.5);
    o.square = mix(o.square, b.square, s) * (1.0 - smoothstep(0.02, 0.2, air));
  }
  vec3 v = (uView * vec4(o.p, 1.0)).xyz;
  float d = -v.z;
  float size = o.s * ${FOCAL}.0 / max(d, 1.0);
  float coc = blurAt(d) * (1.0 - o.square * 0.7);
  float full = size + coc;
  float keep = size / full;
  o.c.a *= mix(keep * keep, 1.0, 0.03) * smoothstep(60.0, 260.0, d) * uAlpha;
  vColor = o.c;
  vSquare = o.square;
  vGlow = 1.0 - o.square;
  gl_PointSize = clamp(full, 1.0, 90.0);
  gl_Position = d < 60.0 || o.c.a < 0.0012 ? vec4(2.0, 2.0, 2.0, 1.0) : project(v);
}`;

const FIELD_FS = `#version 300 es
precision highp float;
in vec4 vColor; in float vSquare; in float vGlow;
uniform float uWeight;
out vec4 color;
void main() {
  float a = vColor.a * mix(smoothstep(0.5, 0.28, length(gl_PointCoord - 0.5)), 1.0, vSquare);
  color = vec4(vColor.rgb * a, a * (1.0 - 0.8 * vGlow));
}`;

const QUAD_VS = `#version 300 es
precision highp float;
${CAMERA}
uniform mat4 uModel;
uniform vec4 uSize;
out vec2 vUv; out float vDepth;
void main() {
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vUv = q;
  vec3 v = (uView * uModel * vec4((q.x - 0.5) * uSize.x, (0.5 - q.y) * uSize.y, 0.0, 1.0)).xyz;
  vDepth = -v.z;
  gl_Position = project(v);
}`;

const QUAD_FS = `#version 300 es
precision highp float;
in vec2 vUv; in float vDepth;
uniform vec2 uFocus;
uniform vec4 uSize;            // 宽、高、圆角、是否带窗口描边
uniform sampler2D uTex;
uniform float uAlpha, uSheen, uDim;
uniform vec4 uPaneA, uPaneB;   // uv 矩形
uniform vec2 uReveal;          // 两栏各自点亮到的位置
uniform vec4 uMark; uniform float uMarkOn;
uniform float uOff;            // 目标外的压暗
out vec4 color;
float blurAt(float d) { return min(46.0, abs(d - uFocus.x) / max(d, 1.0) * uFocus.y); }
float box(vec2 p, vec4 r, float soft) {
  vec2 a = smoothstep(r.xy - soft, r.xy + soft, p) * (1.0 - smoothstep(r.zw - soft, r.zw + soft, p));
  return a.x * a.y;
}
void main() {
  float coc = blurAt(vDepth) * 0.42;
  vec2 pixel = coc / (uSize.xy * ${FOCAL}.0 / vDepth);
  vec4 c = vec4(0.0);
  if (coc < 0.6) c = texture(uTex, vUv);
  else {
    float lod = log2(max(1.0, coc * 0.34 * 2.0 * vDepth / ${FOCAL}.0));
    for (int i = 0; i < 24; i++) {
      float r = sqrt((float(i) + 0.5) / 24.0), a = float(i) * 2.39996;
      c += textureLod(uTex, clamp(vUv + vec2(cos(a), sin(a)) * r * pixel, 0.0005, 0.9995), lod);
    }
    c /= 24.0;
  }
  float lit = max(box(vUv, vec4(uPaneA.xy, uPaneA.z, min(uPaneA.w, uReveal.x)), 0.012), box(vUv, vec4(uPaneB.xy, uPaneB.z, min(uPaneB.w, uReveal.y)), 0.012));
  c.rgb *= mix(1.0, mix(0.34, 1.12, lit), uDim);
  if (uSize.w > 0.0) c.rgb *= 1.22;   // 与粒子成像时的 WINDOW_GAIN 一致
  float mark = box(vUv, uMark, 0.0025);
  c.rgb = mix(c.rgb * mix(1.0, 0.5, uOff * (1.0 - mark)), c.rgb * 1.12 + vec3(0.2, 0.082, 0.045), mark * uMarkOn);
  vec2 local = (vUv - 0.5) * uSize.xy;
  vec2 q = abs(local) - uSize.xy * 0.5 + uSize.z;
  float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uSize.z;
  float aa = max(fwidth(dist), 0.001);
  float inside = 1.0 - smoothstep(-aa, 0.0, dist);
  float rim = smoothstep(-2.2, -0.6, dist) * inside * uSize.w;
  c.rgb += rim * vec3(0.3, 0.24, 0.2);
  float s = vUv.x * 0.8 + vUv.y * 0.35 - uSheen;
  c.rgb += exp(-s * s * 260.0) * vec3(1.0, 0.78, 0.66) * 0.14 * uSize.w;
  float a = c.a * inside * uAlpha;
  color = vec4(c.rgb * a, a);
}`;

// 从结论飞向原话的一束粒子
const LINK_VS = `#version 300 es
precision highp float;
${CAMERA}
uniform vec3 uFrom, uTo, uTint;
uniform float uTime, uProgress, uFade;
out vec4 vColor; out float vSquare; out float vGlow;
// 整数哈希（PCG）：sin 哈希在连续编号上会聚成条纹。
float hash(float n) { uint v = floatBitsToUint(n) * 747796405u + 2891336453u; v = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u; return float((v >> 22u) ^ v) / 4294967295.0; }
void main() {
  float id = float(gl_VertexID);
  float h1 = hash(id + 3.0), h2 = hash(id * 1.7 + 5.0), h3 = hash(id * 0.61 + 11.0);
  float u = fract(h1 + uTime * 0.32 * (0.7 + 0.6 * h2));
  float head = smoothstep(0.0, 1.0, uProgress) * 1.04;
  vec3 c1 = uFrom + vec3(180.0, 250.0, 260.0), c2 = uTo + vec3(-260.0, 250.0, 240.0);
  float w = 1.0 - u;
  vec3 p = w * w * w * uFrom + 3.0 * w * w * u * c1 + 3.0 * w * u * u * c2 + u * u * u * uTo;
  float open = sin(3.14159 * u);
  float a = h2 * 6.2831853 + u * 9.0 - uTime * 2.0;
  p += vec3(0.0, cos(a), sin(a)) * open * (4.0 + 20.0 * h3 * h3);
  float lead = exp(-pow((u - head) * 16.0, 2.0)) * step(uProgress, 0.995);
  vec3 v = (uView * vec4(p, 1.0)).xyz;
  float d = -v.z;
  vColor = vec4(mix(uTint, vec3(1.0, 0.93, 0.86), h3 * 0.5 + lead * 0.5), step(u, head) * (0.3 + 0.7 * lead) * uFade * (0.25 + 0.75 * open));
  vSquare = 0.0; vGlow = 1.0;
  gl_PointSize = (2.2 + 2.8 * h3 * h3 + lead * 3.0) * ${FOCAL}.0 / d + blurAt(d) * 0.3;
  gl_Position = project(v);
}`;

const SCREEN_VS = `#version 300 es
out vec2 vUv;
void main() { vec2 q = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); vUv = q; gl_Position = vec4(q * 2.0 - 1.0, 0.0, 1.0); }`;

const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uTex; uniform vec2 uStep; uniform float uThreshold; out vec4 color;
void main() {
  vec3 sum = vec3(0.0); float total = 0.0;
  for (int i = -12; i <= 12; i++) {
    float w = exp(-float(i * i) / 60.0);
    vec3 c = texture(uTex, vUv + uStep * float(i)).rgb;
    c = max(c - uThreshold, 0.0);
    sum += min(c, vec3(4.0)) * w; total += w;
  }
  color = vec4(sum / total, 1.0);
}`;

const COPY_FS = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uTex; uniform float uWeight; out vec4 color;
void main() { color = texture(uTex, vUv) * uWeight; }`;

const FINAL_FS = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uTex, uBloomA, uBloomB;
uniform float uBloom, uFade, uSeed; uniform vec4 uGlow; uniform float uFlash;
out vec4 color;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uSeed) * 43758.5453); }
void main() {
  vec2 p = (vUv - 0.5) * vec2(1.7778, 1.0);
  vec4 scene = texture(uTex, vUv);
  float g = length(p - uGlow.xy) / uGlow.z;
  vec3 back = vec3(0.039, 0.033, 0.029) + vec3(0.42, 0.17, 0.1) * uGlow.w * exp(-g * g * 2.2);
  vec3 c = back * (1.0 - clamp(scene.a, 0.0, 1.0)) + scene.rgb;
  c += (texture(uBloomA, vUv).rgb * 0.55 + texture(uBloomB, vUv).rgb * 0.75) * uBloom;
  c += vec3(1.0, 0.6, 0.45) * uFlash * exp(-dot(p, p) * 3.0);
  vec3 over = max(c - 0.78, 0.0);
  c = min(c, 0.78) + 0.22 * (1.0 - exp(-over / 0.22));      // 高光柔和收肩，界面原色不变
  c *= 1.0 - 0.38 * smoothstep(0.45, 1.15, length(p));
  c *= uFade;
  c += (hash(gl_FragCoord.xy) + hash(gl_FragCoord.yx + 7.0) - 1.0) / 255.0;   // 抖动，避免暗部断层
  color = vec4(c, 1.0);
}`;

/* —— 矩阵（列主序） —— */
export function multiply(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  }
  return o;
}
export function place({ x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, scale = 1 } = {}) {
  const [cx, sx, cy, sy, cz, sz] = [Math.cos(rx), Math.sin(rx), Math.cos(ry), Math.sin(ry), Math.cos(rz), Math.sin(rz)];
  const X = new Float32Array([1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1]);
  const Y = new Float32Array([cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1]);
  const Z = new Float32Array([cz * scale, sz * scale, 0, 0, -sz * scale, cz * scale, 0, 0, 0, 0, scale, 0, x, y, z, 1]);
  return multiply(Z, multiply(Y, X));
}
export function apply(m, [x, y, z = 0]) {
  return [0, 1, 2].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]);
}
export function lookAt(eye, target, roll) {
  const sub = (a, b) => a.map((v, i) => v - b[i]);
  const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const z = norm(sub(eye, target));
  const x0 = norm(cross([0, 1, 0], z)), y0 = cross(z, x0);
  const c = Math.cos(roll), s = Math.sin(roll);
  const x = x0.map((v, i) => v * c + y0[i] * s), y = y0.map((v, i) => v * c - x0[i] * s);
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}
/** 世界坐标 → 1920×1080 画面坐标。 */
export function toScreen(view, p) {
  const v = apply(view, p);
  const k = FOCAL / -v[2];
  return { x: 960 + v[0] * k, y: 540 - v[1] * k, scale: k };
}

const IDENTITY = place();

export class Engine {
  constructor(canvas, tones) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    if (!gl || !gl.getExtension("EXT_color_buffer_float")) throw new Error("需要支持浮点渲染的 WebGL2");
    gl.getExtension("OES_texture_float_linear");
    this.gl = gl;
    this.tones = new Float32Array(tones.flat());
    this.vao = gl.createVertexArray();
    this.programs = {
      field: this.link(FIELD_VS, FIELD_FS), quad: this.link(QUAD_VS, QUAD_FS), link: this.link(LINK_VS, FIELD_FS),
      blur: this.link(SCREEN_VS, BLUR_FS), copy: this.link(SCREEN_VS, COPY_FS), final: this.link(SCREEN_VS, FINAL_FS)
    };
    this.sub = this.target(1920, 1080);
    this.sum = this.target(1920, 1080);
    this.bloom = [0, 1].map((i) => [this.target(480 >> i * 1, 270 >> i * 1), this.target(480 >> i * 1, 270 >> i * 1)]);
    this.blank = this.texture(null);
  }
  link(vs, fs) {
    const { gl } = this, program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source); gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const at = {};
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const { name, type } = gl.getActiveUniform(program, i);
      at[name.replace("[0]", "")] = { loc: gl.getUniformLocation(program, name), type };
    }
    return { program, at };
  }
  use(name, values) {
    const { gl } = this, { program, at } = this.programs[name];
    gl.useProgram(program);
    let unit = 0;
    for (const key in at) {
      const { loc, type } = at[key], v = values[key];
      if (v === undefined) throw new Error(`${name}.${key} 未赋值`);
      if (type === gl.SAMPLER_2D) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v); gl.uniform1i(loc, unit++); }
      else if (type === gl.FLOAT) gl.uniform1f(loc, v);
      else if (type === gl.INT) gl.uniform1i(loc, v);
      else if (type === gl.FLOAT_VEC2) gl.uniform2fv(loc, v);
      else if (type === gl.FLOAT_VEC3) gl.uniform3fv(loc, v);
      else if (type === gl.FLOAT_VEC4) gl.uniform4fv(loc, v);
      else gl.uniformMatrix4fv(loc, false, v);
    }
  }
  target(w, h) {
    const { gl } = this, tex = gl.createTexture(), fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }
  /** 图片或画布 → 带 mipmap 的贴图。 */
  texture(source) {
    const { gl } = this, tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (source) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }
  setSpectrum(pixels, bands) {
    const { gl } = this;
    this.spectrum = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.spectrum);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bands, SPECTRUM_ROWS, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  }

  /** scenes：同一帧内若干子时刻的场景描述；look：合成参数。 */
  render(scenes, look) {
    const { gl } = this;
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, 1920, 1080);
    gl.clearColor(0, 0, 0, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sum.fbo); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    for (const scene of scenes) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sub.fbo); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const eye = { uView: scene.view, uFocus: scene.focus };
      const quads = () => { for (const q of scene.quads) { this.use("quad", { ...eye, ...q }); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); } };
      if (!scene.quadsOnTop) quads();
      const { a, b } = scene.field;
      if (scene.field.alpha > 0.002) {
        this.use("field", {
          ...eye, uTime: scene.time, uMorph: scene.field.morph, uHead: scene.head, uAlpha: scene.field.alpha, uSwirl: scene.field.swirl ?? 1, uPunch: scene.punch,
          uKindA: a.kind, uKindB: b.kind, uModelA: a.model ?? IDENTITY, uModelB: b.model ?? IDENTITY, uSizeA: a.size ?? [1, 1, 0, 0], uSizeB: b.size ?? [1, 1, 0, 0],
          uAmplitude: scene.amplitude, uVoices: scene.voices, uTone: this.tones, uSpectrum: this.spectrum, uTexA: a.tex ?? this.blank, uTexB: b.tex ?? this.blank, uWeight: 1
        });
        gl.drawArrays(gl.POINTS, 0, COLS * ROWS);
      }
      if (scene.quadsOnTop) quads();
      if (scene.link) { this.use("link", { ...eye, ...scene.link, uTime: scene.time, uWeight: 1 }); gl.drawArrays(gl.POINTS, 0, 9000); }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sum.fbo);
      gl.blendFunc(gl.ONE, gl.ONE);
      this.use("copy", { uTex: this.sub.tex, uWeight: 1 / scenes.length }); gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
    let source = this.sum.tex;
    this.bloom.forEach(([x, y], i) => {
      gl.viewport(0, 0, x.w, x.h);
      const spread = i ? 2.2 : 1;
      gl.bindFramebuffer(gl.FRAMEBUFFER, x.fbo); this.use("blur", { uTex: source, uStep: [spread / x.w, 0], uThreshold: i ? 0 : look.threshold }); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, y.fbo); this.use("blur", { uTex: x.tex, uStep: [0, spread / x.h], uThreshold: 0 }); gl.drawArrays(gl.TRIANGLES, 0, 3);
      source = y.tex;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, 1920, 1080);
    this.use("final", { uTex: this.sum.tex, uBloomA: this.bloom[0][1].tex, uBloomB: this.bloom[1][1].tex, uBloom: look.bloom, uFade: look.fade, uSeed: look.seed, uGlow: look.glow, uFlash: look.flash });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
