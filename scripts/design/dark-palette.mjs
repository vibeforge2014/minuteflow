/**
 * 深色模式配色推导：把浅色主题里的字面色值映射为深色等价色。
 *
 * 在 OKLCH 空间里按「用途」处理，而不是简单反相：
 *  - surface（背景/边框）：浅色表面 → 暖调深色表面，层级关系保持（越亮的浅色表面 → 越深的深色表面）
 *  - ink（文字/图标）：深色文字 → 暖白文字，对比度按亮度反向拉开
 *  - accent（高彩度色）：保留色相，略提亮度、略降彩度，避免在深底上刺眼
 *  - shadow（投影）：一律改为更深、更不透明的黑，深色界面靠阴影分层要更重
 * 透明度原样保留；纯白高光（rgba(255,255,255,a)）与强调按钮上的白字不变。
 */

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));

function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
function linearToSrgb(c) { return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; }

export function rgbToOklch([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map((v) => srgbToLinear(v / 255));
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return [L, Math.hypot(A, B), (Math.atan2(B, A) * 180 / Math.PI + 360) % 360];
}

export function oklchToRgb([L, C, H]) {
  const a = C * Math.cos(H * Math.PI / 180);
  const b = C * Math.sin(H * Math.PI / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ];
  return rgb.map((v) => Math.round(clamp(linearToSrgb(v)) * 255));
}

export function parseColor(input) {
  const text = input.trim().toLowerCase();
  if (text === "white") return [255, 255, 255, 1];
  if (text === "black") return [0, 0, 0, 1];
  let match = text.match(/^#([0-9a-f]{3,8})$/);
  if (match) {
    let hex = match[1];
    if (hex.length <= 4) hex = [...hex].map((c) => c + c).join("");
    const values = hex.match(/../g).map((pair) => parseInt(pair, 16));
    return [values[0], values[1], values[2], values.length === 4 ? values[3] / 255 : 1];
  }
  match = text.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean).map((part) => part.endsWith("%") ? parseFloat(part) / 100 : parseFloat(part));
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  return null;
}

const format = ([r, g, b], alpha) => alpha >= 1 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${+alpha.toFixed(3)})`;

/** 根据 CSS 属性名判断色值用途。 */
export function roleForProperty(prop) {
  if (/shadow|filter/.test(prop)) return "shadow";
  if (/^(color|fill|stroke|caret-color|text-decoration|-webkit-text-fill-color)/.test(prop)) return "ink";
  return "surface";
}

/**
 * @param {string} literal 浅色主题里的字面色值
 * @param {"surface"|"ink"|"shadow"} role
 * @returns {string|null} 深色值；null 表示保持原样
 */
export function darkVariant(literal, role) {
  const parsed = parseColor(literal);
  if (!parsed) return null;
  const [r, g, b, alpha] = parsed;
  // 半透明白作为「毛玻璃表面」（导航条、次级按钮、胶囊）时换成暖调深色玻璃；
  // 低透明度的白是叠在强调色上的高光，与白字一样保持不变。
  if (r === 255 && g === 255 && b === 255 && alpha < 1 && alpha >= 0.5 && role === "surface") {
    return format([38, 34, 31], alpha);
  }
  if (r === 255 && g === 255 && b === 255 && (alpha < 1 || role === "ink")) return null;
  const [L, C, H] = rgbToOklch([r, g, b]);

  if (role === "shadow") {
    if (L > 0.75) return null; // 浅色发光圈（焦点环之类）保持
    if (C > 0.06) return format(oklchToRgb([clamp(L + 0.06), C * 0.9, H]), Math.min(1, alpha * 1.6)); // 彩色光晕：保留色相
    return format([0, 0, 0], Math.min(0.85, alpha * 2.4 + 0.08));
  }

  const chromatic = C >= 0.045;
  if (chromatic && L >= 0.72 && role === "surface") {
    // 浅色调表面/描边（淡珊瑚底、浅红描边）：变成同色相的深色调，而不是发亮的粉色
    const nextL = L >= 0.94 ? 0.26 : clamp(0.36 + (0.94 - L) * 0.4, 0.3, 0.5);
    return format(oklchToRgb([nextL, Math.min(C * 0.75, 0.07), H]), alpha);
  }
  if (chromatic && L < 0.88) {
    // 强调色/状态色：保留色相，深底上略提亮、略降彩度
    const nextL = role === "ink" ? clamp(Math.max(L, 0.72) + 0.04, 0, 0.88) : clamp(L + 0.05, 0.45, 0.78);
    return format(oklchToRgb([nextL, C * 0.9, H]), alpha);
  }
  if (role === "ink") {
    // 文字：亮度反向，深色文字 → 暖白
    const nextL = clamp(1.04 - L * 0.62, 0.55, 0.96);
    return format(oklchToRgb([nextL, Math.min(C, 0.02), chromatic ? H : 60]), alpha);
  }
  // 表面/边框。深色界面里「越抬升越亮」：白卡片 > 页面底色 > 侧栏/凹陷区，
  // 因此近白表面按原亮度同向映射到 0.19–0.24；更灰的边框/控件底映射为更亮的分隔线；
  // 本来就是深色的元素（提示气泡等）保持深色，只略微抬起。
  const nextL = L >= 0.94
    ? 0.19 + (L - 0.94) * 0.85
    : L >= 0.45
      ? clamp(0.26 + (0.94 - L) * 0.9, 0.26, 0.6)
      : clamp(L + 0.06, 0.2, 0.45);
  const nextC = chromatic ? Math.min(C * 0.55, 0.05) : Math.min(C, 0.012);
  return format(oklchToRgb([nextL, nextC, chromatic ? H : 60]), alpha);
}
