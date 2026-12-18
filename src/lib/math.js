// Small math / colour helpers shared by the render loop, UI and 3D stage.

export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const seg = (t, a, b) => clamp((t - a) / (b - a));
export const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t), 3);
export const easeOutQuart = (t) => 1 - Math.pow(1 - clamp(t), 4);
export const easeInOutCubic = (t) => {
  t = clamp(t);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};
export const easeOutBack = (t, s = 1.70158) => {
  t = clamp(t);
  const u = t - 1;
  return 1 + (s + 1) * u * u * u + s * u * u;
};
export const DEG2RAD = Math.PI / 180;

/** Piecewise-linear lookup across an array of evenly-spaced values. */
export function sampleCurve(values, x) {
  const last = values.length - 1;
  if (x <= 0) return values[0];
  if (x >= last) return values[last];
  const i = Math.floor(x);
  return lerp(values[i], values[i + 1], x - i);
}

/** Lerp a pose {x, y, h, rz}. */
export function lerpPose(a, b, t) {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    h: lerp(a.h, b.h, t),
    rz: lerp(a.rz, b.rz, t),
  };
}

export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]) {
  const c = (v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function mixHex(a, b, t) {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return rgbToHex([lerp(A[0], B[0], t), lerp(A[1], B[1], t), lerp(A[2], B[2], t)]);
}

/** Park–Miller LCG, seeded with 7 for the pixel dissolve fields. */
export function parkMiller(seed = 7) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/** Stage colour by T, as specified in section 6. */
export function stageColour(T) {
  if (T < 0.45) return '#DED5C4';
  if (T <= 1) return '#F6F3EE';
  if (T <= 2.3) return mixHex('#F6F3EE', '#EEE8DC', easeOutCubic(seg(T, 1, 1.15)));
  if (T < 2.35) return '#EEE8DC';
  if (T < 8.45) return '#17130A';
  return '#E7DFD2';
}
