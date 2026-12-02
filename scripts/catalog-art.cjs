// Procedural wallpapers for the bundled catalog. Every scene is deterministic so manifest hashes stay stable.
const { PNG } = require('pngjs');

const hex = value => [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16) / 255);
const clamp = (x, lo = 0, hi = 1) => (x < lo ? lo : x > hi ? hi : x);
const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const add = (a, b, t = 1) => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
const screen = (a, b, t = 1) => mix(a, [1 - (1 - a[0]) * (1 - b[0]), 1 - (1 - a[1]) * (1 - b[1]), 1 - (1 - a[2]) * (1 - b[2])], t);
const glow = (x, y, cx, cy, r) => Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r));
const fract = x => x - Math.floor(x);

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x, y, seed) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 982451653);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noiseField(seed) {
  const noise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
    const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  const fbm = (x, y, octaves = 5) => {
    let sum = 0, amp = 0.5, norm = 0;
    for (let i = 0; i < octaves; i += 1) {
      sum += amp * noise(x, y);
      norm += amp;
      x = x * 2.03 + 17.1;
      y = y * 2.03 + 9.7;
      amp *= 0.5;
    }
    return sum / norm;
  };
  return { noise, fbm };
}

function stars(x, y, seed, density, size) {
  const scale = 1 / size;
  const gx = Math.floor(x * scale), gy = Math.floor(y * scale);
  const h = hash2(gx, gy, seed);
  if (h > density) return 0;
  const cx = (gx + 0.2 + 0.6 * hash2(gx, gy, seed + 1)) / scale;
  const cy = (gy + 0.2 + 0.6 * hash2(gx, gy, seed + 2)) / scale;
  const r = size * (0.04 + 0.08 * hash2(gx, gy, seed + 3));
  return Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r)) * (0.4 + 0.6 * hash2(gx, gy, seed + 4));
}

function ridge(fbm, x, base, amp, freq, offset) {
  return base - amp * (fbm(x * freq + offset, offset * 0.37, 5) - 0.35);
}

// Four-point sparkle, the signature mark of the dream series: a concave star, its outline and a halo.
function sparkle(x, y, cx, cy, s) {
  const dx = Math.abs(x - cx) / s, dy = Math.abs(y - cy) / s;
  if (dx > 3 || dy > 3) return { fill: 0, rim: 0, halo: 0 };
  const d = Math.sqrt(dx) + Math.sqrt(dy);
  return { fill: smooth(1.04, 0.96, d), rim: Math.exp(-(((d - 1) / 0.05) ** 2)), halo: Math.exp(-(dx * dx + dy * dy) * 1.5) };
}

const twinkleList = (rand, n, x0, x1, y0, y1, s0, s1) =>
  Array.from({ length: n }, () => [x0 + rand() * (x1 - x0), y0 + rand() * (y1 - y0), s0 + rand() * (s1 - s0), 0.5 + rand() * 0.5]);

// Light themes pass a mix blend, since screening onto near-white is invisible.
function twinkles(c, x, y, list, tint, blend = screen) {
  for (const [tx, ty, s, a] of list) {
    if (Math.abs(x - tx) > s * 3 || Math.abs(y - ty) > s * 3) continue;
    const k = sparkle(x, y, tx, ty, s);
    c = blend(c, tint, clamp((k.fill * 0.9 + k.halo * 0.3) * a));
  }
  return c;
}

function voronoi(x, y, seed) {
  const gx = Math.floor(x), gy = Math.floor(y);
  let d1 = 9, d2 = 9, id = 0;
  for (let j = -1; j <= 1; j += 1) {
    for (let i = -1; i <= 1; i += 1) {
      const cx = gx + i, cy = gy + j;
      const d = Math.hypot(x - cx - hash2(cx, cy, seed), y - cy - hash2(cx, cy, seed + 1));
      if (d < d1) { d2 = d1; d1 = d; id = hash2(cx, cy, seed + 2); } else if (d < d2) d2 = d;
    }
  }
  return { id, edge: d2 - d1 };
}

const film = t => [0.5 + 0.5 * Math.cos(t), 0.5 + 0.5 * Math.cos(t + 2.1), 0.5 + 0.5 * Math.cos(t + 4.2)];

// palette order: accent, background, panel, foreground, muted, border, selection
const scenes = [
  // 01 石墨夜读: window light falling across a slate wall, a reading lamp, drifting dust
  ({ P, fbm, rand }) => {
    const motes = Array.from({ length: 80 }, () => [0.08 + rand() * 0.8, 0.08 + rand() * 0.8, 0.0012 + rand() * 0.0035, 0.3 + rand() * 0.7]);
    const warm = mix(P.accent, [1, 0.86, 0.62], 0.55);
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(-0.2, 1.3, y * 0.7 + x * 0.25));
      c = mix(c, P.bg, (fbm(x * 2.5, y * 2.5) - 0.5) * 0.5);
      c = mix(c, P.panel, (fbm(x * 40, y * 40, 3) - 0.5) * 0.12);
      const u = (x - 0.12 - (y - 0.1) * 0.5) / 0.58, v = (y - 0.1) / 0.66;
      // Penumbra widens with distance from the window, and the patch fades towards its far edge.
      const blur = 0.03 + 0.06 * clamp(v);
      const inWin = smooth(-blur, blur, u) * smooth(1 + blur, 1 - blur, u) * smooth(-0.04, 0.04, v) * smooth(1.06, 0.9, v);
      const bar = Math.max(Math.exp(-(((u - 0.5) / (0.02 + blur * 0.4)) ** 2)), Math.exp(-(((v - 0.48) / (0.026 + blur * 0.4)) ** 2)));
      const dapple = 0.6 + 0.4 * smooth(0.35, 0.7, fbm(x * 5 + 2, y * 5));
      c = screen(c, warm, inWin * (1 - bar * 0.85) * dapple * (0.2 - 0.08 * clamp(v)));
      c = screen(c, mix(P.sel, P.accent, 0.4), glow(x, y, 0.3, 0.18, 0.62) * 0.42);
      for (const [mx, my, mr, a] of motes) {
        if (Math.abs(x - mx) > mr * 4 || Math.abs(y - my) > mr * 4) continue;
        c = screen(c, warm, glow(x, y, mx, my, mr) * a * (0.15 + 0.6 * inWin));
      }
      const vignette = smooth(1.3, 0.35, Math.hypot((x - 0.89) * 0.75, y - 0.5));
      return mix([c[0] * 0.5, c[1] * 0.5, c[2] * 0.5], c, vignette);
    };
  },
  // 02 珍珠页边: thin-film pearl sheen on fibrous paper with a margin rule
  ({ P, fbm }) => (x, y) => {
    let c = mix([1, 1, 1], P.bg, smooth(0, 1.1, y * 0.8 + x * 0.15));
    const t = fbm(x * 0.9 + fbm(x * 1.7, y * 1.7) * 0.9, y * 0.9) * 6 + x * 0.6;
    const film = [0.5 + 0.5 * Math.cos(t), 0.5 + 0.5 * Math.cos(t + 2.1), 0.5 + 0.5 * Math.cos(t + 4.2)];
    c = mix(c, mix(film, [1, 1, 1], 0.55), smooth(0.35, 0.85, fbm(x * 0.7 + 3, y * 0.7 + 1)) * 0.24);
    c = mix(c, P.sel, smooth(0.55, 0.9, fbm(x * 1.3 + 7, y * 1.3)) * 0.25);
    c = mix(c, P.border, (fbm(x * 260, y * 18, 2) - 0.5) * 0.08 + (fbm(x * 120, y * 120, 2) - 0.5) * 0.06);
    c = mix(c, mix(P.accent, [0.85, 0.35, 0.35], 0.4), Math.exp(-(((x - 0.2) / 0.0011) ** 2)) * 0.24);
    const rule = Math.exp(-(((fract(y * 22) - 0.5) / 0.018) ** 2)) * smooth(0.12, 0.2, y) * smooth(1.78, 1.3, x);
    return mix(c, P.border, rule * 0.07);
  },
  // 03 极光悬浮: rayed aurora curtains, green at the foot and violet above, over twin ridges
  ({ P, fbm, noise }) => (x, y) => {
    let c = mix([P.bg[0] * 0.45, P.bg[1] * 0.5, P.bg[2] * 0.65], mix(P.panel, P.sel, 0.3), smooth(0, 1, y));
    c = add(c, [0.9, 0.95, 1], (stars(x, y, 3, 0.3, 0.011) * 0.9 + stars(x, y, 33, 0.06, 0.04) * 0.5) * (1 - y));
    for (let k = 0; k < 3; k += 1) {
      const foot = 0.42 + k * 0.06 + 0.07 * Math.sin(x * (1.9 + k * 0.5) + k * 1.7) + 0.08 * (fbm(x * 1.2 + k * 5, k * 3) - 0.5);
      const d = foot - y;
      if (d < -0.06) continue;
      const base = Math.exp(-((Math.min(d, 0) / 0.012) ** 2));
      const rise = d > 0 ? Math.exp(-d / (0.16 + 0.1 * noise(x * 3 + k, 0))) : 1;
      const rays = 0.55 + 0.45 * Math.pow(noise(x * 38 + k * 11, y * 0.8 + k), 1.6);
      const fade = smooth(-0.1, 0.4, x) * smooth(1.9, 1.25, x);
      const tint = mix(mix(P.accent, [0.55, 1, 0.8], 0.3), k === 2 ? P.sel : [0.75, 0.45, 1], smooth(0.04, 0.28, d));
      c = screen(c, tint, base * rise * rays * fade * (0.85 - k * 0.2));
    }
    const hill = ridge(fbm, x, 0.82, 0.14, 1.5, 2);
    if (y > hill) {
      c = mix([0.015, 0.03, 0.04], [0.05, 0.09, 0.1], smooth(hill, 1, y) * 0.5);
      c = screen(c, P.accent, Math.exp(-(y - hill) / 0.004) * 0.22);
    }
    if (y > ridge(fbm, x, 0.93, 0.08, 2.3, 9)) c = [0.01, 0.018, 0.022];
    return c;
  },
  // 04 午夜窄栏: crescent moon in a starfield with thin cloud bands
  ({ P, fbm }) => (x, y) => {
    let c = mix([P.bg[0] * 0.7, P.bg[1] * 0.7, P.bg[2] * 0.75], P.sel, smooth(0.2, 1.3, y) * 0.7);
    c = add(c, [0.85, 0.9, 1], stars(x, y, 4, 0.3, 0.01) + stars(x, y, 44, 0.08, 0.03) * 0.6);
    const mx = 0.36, my = 0.27, r = 0.065;
    const disc = smooth(r + 0.003, r - 0.003, Math.hypot(x - mx, y - my));
    const bite = smooth(r - 0.004, r + 0.004, Math.hypot(x - mx - 0.03, y - my + 0.018));
    c = screen(c, P.accent, glow(x, y, mx, my, 0.22) * 0.35);
    c = mix(c, [0.93, 0.95, 1], disc * bite);
    const cloud = smooth(0.55, 0.8, fbm(x * 1.2, y * 7));
    return mix(c, P.border, cloud * 0.35 * smooth(0.3, 0.7, y));
  },
  // 05 抹茶卡片: layered paper-cut matcha hills with cast shadows under a pale sun
  ({ P, fbm }) => {
    const tones = [mix(P.sel, P.bg, 0.45), P.sel, mix(P.sel, P.accent, 0.35), mix(P.sel, P.accent, 0.62), mix(P.accent, [0.2, 0.3, 0.2], 0.2)];
    return (x, y) => {
      let c = mix(mix(P.panel, [1, 1, 1], 0.3), P.bg, smooth(0, 0.6, y));
      c = screen(c, [1, 0.97, 0.85], glow(x, y, 0.42, 0.28, 0.16) * 0.45);
      c = mix(c, mix(P.sel, [1, 0.98, 0.9], 0.45), smooth(0.074, 0.07, Math.hypot(x - 0.42, y - 0.28)) * 0.85);
      for (let i = 0; i < tones.length; i += 1) {
        const h = 0.5 + i * 0.1 - 0.18 * (fbm(x * (0.9 + i * 0.35) + i * 4.1, i * 1.3, 4) - 0.5);
        if (y > h) {
          const t = tones[i];
          c = mix(t, [t[0] * 0.93, t[1] * 0.93, t[2] * 0.93], smooth(h, h + 0.25, y));
          c = screen(c, [1, 1, 1], Math.exp(-(y - h) / 0.0025) * 0.18);
        } else {
          c = mix(c, [c[0] * 0.8, c[1] * 0.83, c[2] * 0.8], Math.exp(-(h - y) / 0.012) * 0.5);
        }
      }
      return mix(c, P.border, (fbm(x * 150, y * 150, 2) - 0.5) * 0.08);
    };
  },
  // 06 玫瑰雾面: rose haze with drifting bokeh
  ({ P, fbm, rand }) => {
    const dots = Array.from({ length: 34 }, () => [rand() * 1.78, rand(), 0.02 + rand() ** 2 * 0.12, 0.15 + rand() * 0.35]);
    return (x, y) => {
      let c = mix(P.panel, P.sel, smooth(0.1, 1.2, y + 0.3 * (1.78 - x) / 1.78));
      c = mix(c, [1, 1, 1], smooth(0.5, 0.8, fbm(x * 1.5, y * 1.5)) * 0.4);
      for (const [bx, by, br, a] of dots) {
        const d = Math.hypot(x - bx, y - by);
        const disc = smooth(br, br * 0.85, d);
        const rim = Math.exp(-(((d - br * 0.9) / (br * 0.08)) ** 2));
        c = screen(c, [1, 0.94, 0.96], disc * a * 0.6 + rim * a * 0.4);
      }
      return mix(c, P.accent, glow(x, y, 0.3, 0.3, 0.5) * 0.08);
    };
  },
  // 07 北欧静音: layered mountain ridges in cold haze
  ({ P, fbm }) => (x, y) => {
    let c = mix(mix(P.sel, P.accent, 0.35), P.bg, smooth(0.55, 0, y));
    c = screen(c, P.accent, glow(x, y, 0.38, 0.32, 0.08) * 0.6 + glow(x, y, 0.38, 0.32, 0.4) * 0.12);
    for (let i = 0; i < 5; i += 1) {
      const h = ridge(fbm, x, 0.48 + i * 0.1, 0.18 - i * 0.015, 1.2 + i * 0.5, i * 7.3);
      if (y > h) {
        const tone = mix(mix(P.sel, P.accent, 0.2), P.bg, (i + 1) / 5);
        c = mix(tone, [tone[0] * 0.9, tone[1] * 0.9, tone[2] * 0.92], smooth(h, h + 0.3, y));
      }
    }
    return c;
  },
  // 08 拿铁纸感: warm latte swirl on paper
  ({ P, fbm }) => (x, y) => {
    const dx = x - 0.4, dy = y - 0.5;
    const r = Math.hypot(dx, dy), a = Math.atan2(dy, dx);
    const swirl = Math.sin(a * 2 + r * 9 + fbm(x * 2, y * 2) * 3);
    let c = mix(P.panel, P.bg, smooth(0, 1, y));
    const cup = smooth(0.75, 0.2, r);
    c = mix(c, P.sel, cup * (0.35 + 0.25 * swirl));
    c = mix(c, P.accent, cup * smooth(0.6, 1, swirl) * 0.18);
    return mix(c, P.border, (fbm(x * 140, y * 140, 2) - 0.5) * 0.12);
  },
  // 09 紫罗兰焦点: a violet focus orb with orbit arcs
  ({ P, fbm }) => (x, y) => {
    let c = mix(P.bg, P.panel, smooth(0, 1.4, x * 0.4 + y * 0.6));
    c = mix(c, P.sel, smooth(0.5, 0.85, fbm(x * 1.3, y * 1.3)) * 0.4);
    const ox = 0.4, oy = 0.36;
    c = screen(c, P.sel, glow(x, y, ox, oy, 0.45) * 0.7);
    c = screen(c, P.accent, glow(x, y, ox, oy, 0.12) * 0.8);
    c = screen(c, [1, 1, 1], glow(x, y, ox, oy, 0.035));
    for (const [rx, ry, t] of [[0.32, 0.12, 0.25], [0.52, 0.2, -0.35]]) {
      const cs = Math.cos(t), sn = Math.sin(t);
      const px = (x - ox) * cs + (y - oy) * sn, py = -(x - ox) * sn + (y - oy) * cs;
      const e = Math.abs(Math.hypot(px / rx, py / ry) - 1);
      c = screen(c, P.accent, Math.exp(-((e / 0.012) ** 2)) * 0.35);
    }
    return c;
  },
  // 10 海面横幅: horizon band with a lit sea
  ({ P, fbm, noise }) => (x, y) => {
    const horizon = 0.46;
    if (y < horizon) {
      let c = mix(P.bg, mix(P.sel, P.accent, 0.4), smooth(0, horizon, y));
      c = mix(c, P.border, smooth(0.6, 0.8, fbm(x * 1.5, y * 9)) * 0.4);
      return screen(c, P.accent, glow(x, y, 0.3, horizon, 0.25) * 0.4);
    }
    const t = (y - horizon) / (1 - horizon);
    let c = mix(mix(P.sel, P.accent, 0.25), P.bg, smooth(0, 0.9, t));
    const wave = noise(x * (14 / (t + 0.08)), y * (180 / (t + 0.25)));
    c = add(c, P.accent, (wave - 0.5) * 0.12 * (1 - t * 0.6));
    const glint = Math.exp(-(((x - 0.3) / (0.04 + t * 0.2)) ** 2)) * smooth(0.55, 0.85, wave) * (1 - t);
    return screen(c, [1, 1, 0.95], glint * 0.7);
  },
  // 11 日落余温: sinking sun behind dark hills
  ({ P, fbm }) => (x, y) => {
    const top = [0.16, 0.09, 0.16];
    let c = mix(top, mix(P.accent, [0.92, 0.45, 0.35], 0.35), smooth(0.05, 0.62, y));
    const sx = 0.32, sy = 0.56;
    c = screen(c, P.accent, glow(x, y, sx, sy, 0.35) * 0.6);
    c = mix(c, [1, 0.88, 0.7], smooth(0.062, 0.058, Math.hypot(x - sx, y - sy)));
    const cloud = smooth(0.58, 0.78, fbm(x * 1.2, y * 10));
    c = mix(c, mix(P.sel, P.accent, 0.5), cloud * 0.5 * smooth(0.6, 0.15, y));
    for (let i = 0; i < 3; i += 1) {
      const h = ridge(fbm, x, 0.66 + i * 0.1, 0.1, 1.4 + i * 0.7, 3 + i * 5);
      if (y > h) c = mix(mix(P.sel, P.bg, 0.4 + i * 0.25), P.bg, smooth(h, h + 0.4, y) * 0.6);
    }
    return c;
  },
  // 12 墨线编辑: faint topographic ink lines on near-black
  ({ P, fbm }) => (x, y) => {
    let c = mix(P.bg, P.panel, smooth(0, 1.6, x * 0.5 + y * 0.5));
    const h = fbm(x * 1.1, y * 1.1, 4) * 14;
    const line = Math.exp(-(((fract(h) - 0.5) / 0.035) ** 2));
    const major = Math.exp(-(((fract(h / 5) - 0.5) / 0.01) ** 2));
    const calm = 1 - 0.7 * smooth(0.3, 0, Math.hypot((x - 1.1) * 0.8, y - 0.42));
    c = add(c, P.muted, (line * 0.07 + major * 0.1) * calm);
    return screen(c, P.accent, glow(x, y, 0.15, 0.1, 0.4) * 0.06);
  },
  // 13 樱花浅窗: a blossoming branch from the corner, sharp mid-ground petals and blurred near petals
  ({ P, fbm, rand }) => {
    const segments = [], flowers = [];
    const grow = (x0, y0, angle, length, width, depth) => {
      const x1 = x0 + Math.cos(angle) * length, y1 = y0 + Math.sin(angle) * length;
      segments.push([x0, y0, x1, y1, width, width * 0.68]);
      if (depth <= 0 || length < 0.04) { flowers.push([x1, y1, 0.024 + rand() * 0.014, rand() * 6]); return; }
      grow(x1, y1, angle + (rand() - 0.5) * 0.5, length * 0.8, width * 0.7, depth - 1);
      if (rand() < 0.8) grow(x1, y1, angle + (rand() < 0.5 ? -1 : 1) * (0.45 + rand() * 0.5), length * 0.6, width * 0.6, depth - 2);
      for (let i = 0; i < 3; i += 1) if (rand() < 0.65) flowers.push([x1 + (rand() - 0.5) * 0.07, y1 + (rand() - 0.5) * 0.07, 0.018 + rand() * 0.016, rand() * 6]);
    };
    grow(-0.06, 0.04, 0.34, 0.3, 0.024, 6);
    const petal = (spread, count, size, soft, alpha) => Array.from({ length: count }, () => [spread(), size[0] + rand() * size[1], rand() * Math.PI, soft, alpha * (0.7 + rand() * 0.3)]);
    const far = petal(() => [rand() < 0.7 ? rand() * 0.9 : rand() * 1.78, rand()], 34, [0.008, 0.012], 0.1, 0.75);
    const near = petal(() => [rand() < 0.5 ? rand() * 0.5 : 1.3 + rand() * 0.48, 0.55 + rand() * 0.45], 7, [0.04, 0.05], 0.9, 0.32);
    const drawPetals = (c, x, y, list) => {
      for (const [[px, py], s, rot, soft, a] of list) {
        const dx = x - px, dy = y - py;
        if (Math.abs(dx) > s * 2.6 || Math.abs(dy) > s * 2.6) continue;
        const u = (dx * Math.cos(rot) + dy * Math.sin(rot)) / s;
        const v = (-dx * Math.sin(rot) + dy * Math.cos(rot)) / (s * 0.62);
        const notch = Math.exp(-(((u - 1) / 0.25) ** 2) - (v / 0.25) ** 2);
        const shape = smooth(1 + soft, 1 - Math.min(soft, 0.9), u * u + v * v) * (1 - notch);
        c = mix(c, mix(P.accent, [1, 0.93, 0.95], clamp((u + 1) * 0.3)), shape * a);
      }
      return c;
    };
    const bark = mix([0.3, 0.2, 0.22], P.fg, 0.3);
    return (x, y) => {
      let c = mix(P.bg, [1, 1, 1], smooth(0, 1, y) * 0.6);
      c = mix(c, P.sel, smooth(0.5, 0.85, fbm(x * 1.2, y * 1.2)) * 0.45);
      c = screen(c, [1, 0.98, 0.96], glow(x, y, 1.2, 0.2, 0.5) * 0.4);
      c = drawPetals(c, x, y, far);
      let wood = 0;
      for (const [x0, y0, x1, y1, w0, w1] of segments) {
        if (x < Math.min(x0, x1) - 0.02 || x > Math.max(x0, x1) + 0.02 || y < Math.min(y0, y1) - 0.02 || y > Math.max(y0, y1) + 0.02) continue;
        const vx = x1 - x0, vy = y1 - y0;
        const t = clamp(((x - x0) * vx + (y - y0) * vy) / (vx * vx + vy * vy));
        const half = (w0 + (w1 - w0) * t) / 2;
        wood = Math.max(wood, smooth(half + 0.0008, half - 0.0008, Math.hypot(x - x0 - vx * t, y - y0 - vy * t)));
      }
      c = mix(c, bark, wood * 0.88);
      for (const [fx, fy, fs, rot] of flowers) {
        const dx = x - fx, dy = y - fy;
        if (Math.abs(dx) > fs * 1.2 || Math.abs(dy) > fs * 1.2) continue;
        const r = Math.hypot(dx, dy) / fs, lobe = Math.abs(Math.cos((Math.atan2(dy, dx) + rot) * 2.5));
        const edge = (0.62 + 0.38 * lobe) * (1 - 0.16 * Math.pow(lobe, 40));
        const bloom = mix(mix([1, 0.94, 0.96], P.accent, 0.3 + 0.45 * r), [0.82, 0.32, 0.45], smooth(0.3, 0.16, r) * 0.7);
        c = mix(c, bloom, smooth(edge + 0.05, edge - 0.05, r));
      }
      return drawPetals(c, x, y, near);
    };
  },
  // 14 林间遮罩: misty conifer layers with light shafts
  ({ P, fbm, rand }) => {
    const layers = Array.from({ length: 4 }, (_, i) => Array.from({ length: 34 - i * 5 }, () => [rand() * 1.9 - 0.06, 0.38 + i * 0.12 + rand() * 0.1, 0.18 + rand() * 0.1]));
    return (x, y) => {
      let c = mix(mix(P.sel, P.accent, 0.3), P.bg, smooth(0.1, 0.9, y) * 0.6);
      const shaft = Math.pow(Math.max(0, Math.sin((x + y * 0.55) * 8)), 8) * smooth(0.9, 0.1, y) * smooth(1.4, 0.2, x);
      c = screen(c, P.accent, shaft * 0.12);
      layers.forEach((trees, i) => {
        let inside = 0;
        for (const [tx, ty, slope] of trees) {
          if (y < ty) continue;
          const half = (y - ty) * slope * (1 + 0.15 * Math.sin((y - ty) * 140));
          inside = Math.max(inside, smooth(half + 0.002, half - 0.002, Math.abs(x - tx)));
        }
        const ground = y > 0.72 + i * 0.07 ? 1 : 0;
        const tone = mix(mix(P.sel, P.muted, 0.2), [0.03, 0.05, 0.035], (i + 1) / 4);
        c = mix(c, tone, Math.max(inside, ground));
        c = mix(c, P.border, smooth(0.45, 0.7, fbm(x * 2 + i, y * 6)) * 0.12);
      });
      return c;
    };
  },
  // 15 银白表格: quiet silver grid with a diagonal sheen
  ({ P }) => (x, y) => {
    let c = mix([1, 1, 1], P.bg, smooth(0, 1.6, x * 0.6 + y));
    const minor = (v, s) => Math.exp(-(((fract(v / s) - 0.5) * s / 0.0009) ** 2) / 4);
    const gx = Math.max(minor(x + 0.0125, 0.025), minor(y + 0.0125, 0.025));
    const gX = Math.max(minor(x + 0.0625, 0.125), minor(y + 0.0625, 0.125));
    c = mix(c, P.border, gx * 0.35 + gX * 0.45);
    const sheen = Math.exp(-(((x - y * 1.2 - 0.6) / 0.25) ** 2));
    c = mix(c, [1, 1, 1], sheen * 0.35);
    return mix(c, P.accent, glow(x, y, 0.2, 0.2, 0.35) * 0.08);
  },
  // 16 石墨玻璃: frosted glass tiles over soft colour fields
  ({ P, fbm }) => {
    const tiles = [[0.12, 0.16, 0.42, 0.42], [0.36, 0.48, 0.38, 0.36], [1.2, 0.12, 0.44, 0.3], [1.05, 0.58, 0.5, 0.32]];
    const field = (x, y, f) => {
      let c = P.bg;
      c = screen(c, P.sel, glow(x, y, 0.35, 0.4, 0.42) * 1.2);
      c = screen(c, P.accent, glow(x, y, 1.3, 0.3, 0.3) * 0.55);
      c = screen(c, mix(P.sel, [0.4, 0.5, 0.7], 0.5), glow(x, y, 1.0, 0.85, 0.35) * 0.7);
      return mix(c, P.bg, (fbm(x * f, y * f, 3) - 0.5) * 0.6);
    };
    return (x, y) => {
      let c = field(x, y, 3);
      for (const [tx, ty, tw, th] of tiles) {
        const qx = Math.abs(x - tx - tw / 2) - tw / 2 + 0.03, qy = Math.abs(y - ty - th / 2) - th / 2 + 0.03;
        const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 0.03;
        const inside = smooth(0.002, -0.002, d);
        if (inside > 0) c = mix(c, mix(field(x * 0.97 + 0.02, y * 0.97, 0.8), [1, 1, 1], 0.08), inside);
        c = screen(c, P.accent, Math.exp(-((d / 0.0025) ** 2)) * 0.25);
      }
      return c;
    };
  },
  // 17 珍珠低干扰: an almost-flat pearl gradient with one quiet arc
  ({ P, fbm }) => (x, y) => {
    let c = mix([1, 1, 1], P.bg, smooth(0, 1.2, y + x * 0.2));
    c = mix(c, P.sel, smooth(0.62, 0.9, fbm(x * 0.8, y * 0.8, 3)) * 0.25);
    const arc = Math.exp(-(((Math.hypot(x + 0.2, y - 1.4) - 1.25) / 0.003) ** 2));
    return mix(c, P.accent, arc * 0.12);
  },
  // 18 极光阅读: a restrained aurora mirrored in a still lake
  ({ P, fbm, noise }) => (x, y) => {
    const shore = 0.7;
    const mirrored = y > shore;
    // The lake is a vertically compressed reflection with horizontal ripple displacement.
    const ripple = mirrored ? noise(x * 7, y * 160) - 0.5 : 0;
    const sx = x + ripple * 0.012 * (y - shore) * 6;
    const sy = mirrored ? shore - (y - shore) * 1.5 : y;
    let c = mix([P.bg[0] * 0.5, P.bg[1] * 0.55, P.bg[2] * 0.6], P.panel, smooth(0, 1, sy));
    c = add(c, [0.9, 0.95, 1], stars(sx, sy, 18, 0.22, 0.011) * 0.7 * (1 - sy));
    const foot = 0.3 + 0.05 * Math.sin(sx * 2.4 + 1) + 0.05 * (fbm(sx * 1.2, 2) - 0.5);
    const d = foot - sy;
    if (d > -0.05) {
      const base = Math.exp(-((Math.min(d, 0) / 0.01) ** 2));
      const rise = d > 0 ? Math.exp(-d / 0.13) : 1;
      const rays = 0.6 + 0.4 * Math.pow(noise(sx * 34, sy * 0.8), 1.6);
      const tint = mix(mix(P.accent, P.sel, 0.3), [0.6, 0.5, 0.95], smooth(0.05, 0.25, d));
      c = screen(c, tint, base * rise * rays * 0.68 * smooth(-0.1, 0.5, sx) * smooth(1.9, 1.3, sx));
    }
    if (sy > ridge(fbm, sx, shore - 0.025, 0.07, 2.2, 11)) c = [0.012, 0.03, 0.032];
    if (mirrored) {
      c = mix(c, P.bg, 0.4 + 0.12 * ripple);
      c = screen(c, [1, 1, 1], Math.pow(ripple + 0.5, 10) * 0.05);
      c = screen(c, P.accent, Math.exp(-(y - shore) / 0.003) * 0.08);
    }
    return c;
  },
  // 19 午夜玻璃: blue-violet glass bokeh at night
  ({ P, rand }) => {
    const dots = Array.from({ length: 30 }, () => [rand() * 1.78, rand(), 0.03 + rand() ** 2 * 0.13, rand()]);
    return (x, y) => {
      let c = mix([P.bg[0] * 0.8, P.bg[1] * 0.8, P.bg[2] * 0.8], P.sel, smooth(-0.2, 1.4, x * 0.3 + y * 0.7) * 0.6);
      for (const [bx, by, br, hue] of dots) {
        const d = Math.hypot(x - bx, y - by);
        const tint = mix(P.accent, [0.75, 0.55, 1], hue);
        c = screen(c, tint, smooth(br, br * 0.8, d) * 0.16 + Math.exp(-(((d - br * 0.95) / (br * 0.08)) ** 2)) * 0.1);
      }
      return screen(c, P.accent, glow(x, y, 0.3, 0.3, 0.5) * 0.15);
    };
  },
  // 20 北欧浅读: pale fjord with reflected ridges
  ({ P, fbm, noise }) => (x, y) => {
    const shore = 0.62;
    const sy = y < shore ? y : shore - (y - shore) * 1.2;
    let c = mix([1, 1, 1], P.sel, smooth(0, shore, sy));
    for (let i = 0; i < 3; i += 1) {
      const h = ridge(fbm, x, 0.42 + i * 0.07, 0.16 - i * 0.03, 1.3 + i * 0.6, 4 + i * 6);
      if (sy > h) c = mix(mix(P.sel, P.accent, 0.25 + i * 0.2), P.sel, smooth(h, shore, sy) * 0.5);
    }
    c = mix(c, [1, 1, 1], smooth(0.5, 0.75, fbm(x * 1.5, y * 6)) * 0.35 * smooth(0.25, 0.55, y));
    if (y > shore) c = mix(c, mix(P.bg, P.sel, 0.5), 0.35 + 0.08 * (noise(x * 8, y * 140) - 0.5));
    return c;
  },

  // Dream series (21-40): a hero motif on the right, a calm reading field on the left and centre.

  // 21 奶油杏仁: whipped-cream cloud banks under a soft sun, an outlined sparkle
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 26, 0.95, 1.75, 0.08, 0.6, 0.004, 0.011);
    const warm = [1, 0.93, 0.8];
    return (x, y) => {
      let c = mix(mix(P.panel, [1, 1, 1], 0.5), P.sel, smooth(0.05, 1.1, y + (1.78 - x) * 0.08));
      c = mix(c, mix(P.accent, warm, 0.6), glow(x, y, 1.32, 0.34, 0.4) * 0.35);
      c = mix(c, [1, 0.97, 0.9], smooth(0.1, 0.095, Math.hypot(x - 1.32, y - 0.34)) * 0.9);
      for (let k = 0; k < 4; k += 1) {
        const h = 0.58 + k * 0.11 + 0.05 * Math.sin(x * (2.2 + k) + k * 1.3) - 0.09 * (fbm(x * 2 + k * 4, k * 2.1, 4) - 0.5);
        if (y > h) {
          const tone = mix(mix(P.panel, [1, 1, 1], 0.3), mix(P.sel, P.accent, 0.12 + k * 0.08), k / 3);
          c = mix(tone, [tone[0] * 0.96, tone[1] * 0.94, tone[2] * 0.91], smooth(h, h + 0.2, y));
          c = screen(c, warm, Math.exp(-(y - h) / 0.006) * 0.35);
        } else {
          c = mix(c, [c[0] * 0.95, c[1] * 0.93, c[2] * 0.91], Math.exp(-(h - y) / 0.02) * 0.25);
        }
      }
      const s = sparkle(x, y, 1.55, 0.36, 0.1);
      c = mix(c, mix(P.accent, [1, 1, 1], 0.25), s.rim * 0.85);
      c = mix(c, [1, 0.98, 0.94], s.fill * 0.5);
      return twinkles(c, x, y, tw, mix(P.accent, [1, 1, 1], 0.35), mix);
    };
  },
  // 22 珊瑚海洋: underwater light, caustics, coral fans and rising bubbles
  ({ P, fbm, rand }) => {
    const bubbles = Array.from({ length: 50 }, () => [1.0 + rand() * 0.75, rand(), 0.003 + rand() ** 2 * 0.02]);
    const coral = mix(P.accent, [1, 0.45, 0.4], 0.3);
    return (x, y) => {
      let c = mix(mix(P.sel, P.accent, 0.12), P.bg, smooth(0, 0.95, y));
      c = screen(c, [0.8, 1, 1], Math.pow(Math.abs(Math.sin(fbm(x * 3, y * 3 + 3, 3) * 14)), 40) * smooth(0.3, 0, y) * 0.12);
      const ray = Math.pow(Math.max(0, Math.sin((x - y * 0.35) * 11 + fbm(x * 2, 1) * 4)), 6) * smooth(0.9, 0.05, y);
      c = screen(c, mix(P.sel, [0.7, 1, 1], 0.5), ray * 0.18);
      c = screen(c, coral, glow(x, y, 1.35, 0.85, 0.4) * 0.35);
      const reef = ridge(fbm, x, 0.76, 0.1, 1.6, 5);
      // Rounded coral mounds dotted with polyps, rising only on the right.
      const mound = reef - smooth(0.5, 1.1, x) * (0.05 + 0.09 * Math.abs(Math.sin(x * 9 + 1)) * (0.6 + 0.6 * fbm(x * 3, 7)));
      if (y > mound) {
        const polyps = smooth(0.55, 0.75, fbm(x * 60, y * 60, 2));
        c = mix(mix(coral, P.bg, 0.15 + 0.5 * smooth(mound, reef + 0.1, y)), [1, 0.8, 0.7], polyps * 0.2);
        c = screen(c, coral, Math.exp(-(y - mound) / 0.004) * 0.5);
      }
      if (y > reef) c = mix(mix(P.panel, coral, 0.12), P.bg, smooth(reef, 1, y) * 0.8);
      for (const [bx, by, br] of bubbles) {
        if (Math.abs(x - bx) > br * 1.5 || Math.abs(y - by) > br * 1.5) continue;
        const d = Math.hypot(x - bx, y - by) / br;
        c = screen(c, [0.85, 1, 1], Math.exp(-(((d - 0.9) / 0.12) ** 2)) * 0.5 + glow(x, y, bx - br * 0.35, by - br * 0.35, br * 0.25) * 0.6);
      }
      return c;
    };
  },
  // 23 海盐冰透: a faceted ice cluster with salt-grain glints on pale sky
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 30, 0.9, 1.75, 0.1, 0.9, 0.004, 0.012);
    return (x, y) => {
      let c = mix([1, 1, 1], P.sel, smooth(-0.1, 1.2, y + x * 0.15));
      c = mix(c, P.bg, smooth(0.5, 0.8, fbm(x * 1.4, y * 1.4)) * 0.4);
      const r = Math.hypot((x - 1.38) * 0.9, y - 0.56) + 0.12 * (fbm(x * 3, y * 3) - 0.5);
      const mass = smooth(0.42, 0.36, r);
      if (mass > 0) {
        const v = voronoi(x * 9, y * 9, 23);
        const facet = mix(mix([1, 1, 1], P.sel, 0.4 + 0.5 * v.id), P.accent, smooth(0.3, 0.05, r) * 0.25 + v.id * 0.08);
        const lit = 0.85 + 0.3 * (v.id - 0.5) + 0.2 * smooth(0.4, 0, r);
        const ice = mix([facet[0] * lit, facet[1] * lit, facet[2] * lit], [1, 1, 1], Math.exp(-v.edge / 0.012) * 0.8);
        c = mix(c, screen(ice, P.sel, 0.3), mass * 0.75);
        c = mix(c, [1, 1, 1], Math.exp(-v.edge / 0.006) * mass * 0.5);
      }
      c = mix(c, [1, 1, 1], glow(x, y, 1.3, 0.45, 0.2) * 0.4);
      c = mix(c, [1, 1, 1], clamp(stars(x, y, 23, 0.25, 0.012) * 0.8));
      return twinkles(c, x, y, tw, P.accent, (a, b, t) => mix(a, b, t * 0.7));
    };
  },
  // 24 极光赛博: synthwave sun and neon perspective grid under a cyan-magenta aurora
  ({ P, fbm, noise }) => {
    const magenta = mix(P.sel, [1, 0.3, 0.85], 0.6);
    const h = 0.62, sunX = 1.25, sunR = 0.2;
    return (x, y) => {
      if (y > h) {
        const t = y - h, z = 1 / t;
        let c = mix(mix(P.panel, magenta, 0.15), P.bg, smooth(0, 0.3, t));
        const u = (x - sunX) * z * 2;
        const lineU = Math.exp(-((((0.5 - Math.abs(fract(u) - 0.5)) / (z * 2)) / 0.0013) ** 2));
        const w = z * 0.6;
        const lineW = Math.exp(-((((0.5 - Math.abs(fract(w) - 0.5)) * 0.6 / (w * w)) / 0.0013) ** 2));
        c = screen(c, P.accent, (lineU + lineW) * smooth(0.004, 0.08, t) * 0.9);
        return screen(c, magenta, Math.exp(-t / 0.025) * 0.7);
      }
      let c = mix([P.bg[0] * 0.6, P.bg[1] * 0.6, P.bg[2] * 0.7], mix(P.sel, magenta, 0.45), smooth(0.1, h, y));
      c = add(c, [0.9, 0.95, 1], stars(x, y, 24, 0.25, 0.012) * 0.8 * (1 - y / h));
      const d = Math.hypot(x - sunX, y - h);
      if (d < sunR + 0.004) {
        const k = (y - (h - sunR * 0.5)) / (sunR * 0.5);
        const cut = k > 0 ? smooth(0.08 + k * 0.5, 0.04 + k * 0.5, fract(k * 4)) : 1;
        c = mix(c, mix([1, 0.9, 0.4], magenta, smooth(h - sunR, h, y)), smooth(sunR + 0.003, sunR - 0.003, d) * cut);
      }
      c = screen(c, magenta, glow(x, y, sunX, h, 0.35) * 0.35);
      for (let k = 0; k < 2; k += 1) {
        const foot = 0.3 + k * 0.08 + 0.06 * Math.sin(x * (2.1 + k * 0.6) + k * 2) + 0.06 * (fbm(x * 1.3 + k * 4, k) - 0.5);
        const dd = foot - y;
        if (dd < -0.05) continue;
        const base = Math.exp(-((Math.min(dd, 0) / 0.012) ** 2));
        const rise = dd > 0 ? Math.exp(-dd / 0.15) : 1;
        const rays = 0.55 + 0.45 * Math.pow(noise(x * 36 + k * 9, y * 0.8), 1.6);
        c = screen(c, mix(P.accent, magenta, smooth(0.02, 0.22, dd)), base * rise * rays * smooth(0.2, 0.8, x) * 0.7);
      }
      const s = sparkle(x, y, 1.6, 0.2, 0.065);
      return screen(c, P.accent, s.rim * 0.9 + s.halo * 0.25);
    };
  },
  // 25 樱花水晶: pink crystal shards rising on the right with drifting petals
  ({ P, fbm, rand }) => {
    const shards = Array.from({ length: 11 }, () => [1.12 + rand() * 0.56, 0.8 + rand() * 0.18, -Math.PI / 2 + (rand() - 0.5) * 1.0, 0.28 + rand() * 0.38, 0.04 + rand() * 0.04]);
    const petals = Array.from({ length: 34 }, () => [rand() * 1.78, rand(), 0.007 + rand() * 0.012, rand() * Math.PI, 0.4 + rand() * 0.5]);
    return (x, y) => {
      let c = mix(mix(P.panel, [1, 1, 1], 0.4), P.sel, smooth(0, 1.2, y + 0.2 * Math.sin(x)));
      c = mix(c, [1, 1, 1], smooth(0.5, 0.8, fbm(x * 1.3, y * 1.3)) * 0.35);
      c = mix(c, P.accent, glow(x, y, 1.4, 0.6, 0.35) * 0.18);
      for (const [bx, by, a, L, W] of shards) {
        const mx = bx + Math.cos(a) * L * 0.5, my = by + Math.sin(a) * L * 0.5;
        const dx = x - mx, dy = y - my;
        const u = (dx * Math.cos(a) + dy * Math.sin(a)) / (L * 0.5), v = (-dx * Math.sin(a) + dy * Math.cos(a)) / W;
        const d = Math.abs(u) + Math.abs(v);
        if (d > 1.1) continue;
        let col = mix(v > 0 ? mix(P.sel, [1, 1, 1], 0.55) : mix(P.accent, P.sel, 0.45), [1, 1, 1], smooth(0.2, 1, -u) * 0.3);
        col = mix(col, [1, 1, 1], Math.exp(-((v / 0.05) ** 2)) * 0.5);
        col = mix(col, film(u * 6), Math.exp(-(((d - 0.94) / 0.05) ** 2)) * 0.25);
        c = mix(c, col, smooth(1.015, 0.985, d) * 0.92);
      }
      for (const [px, py, s, rot, al] of petals) {
        const dx = x - px, dy = y - py;
        if (Math.abs(dx) > s * 2 || Math.abs(dy) > s * 2) continue;
        const u = (dx * Math.cos(rot) + dy * Math.sin(rot)) / s, v = (-dx * Math.sin(rot) + dy * Math.cos(rot)) / (s * 0.6);
        c = mix(c, mix(P.accent, [1, 0.92, 0.95], 0.45), smooth(1.1, 0.9, u * u + v * v) * al);
      }
      return c;
    };
  },
  // 26 薄荷森系: misty pale-trunk forest, mint haze and leaf bokeh
  ({ P, fbm, rand }) => {
    const trunks = Array.from({ length: 4 }, (_, layer) => Array.from({ length: 9 - layer }, () => [rand() * 1.9 - 0.06, 0.005 + rand() * 0.008 + layer * 0.005]));
    const leaves = Array.from({ length: 40 }, () => [rand() * 1.78, rand() * 0.6, 0.01 + rand() ** 2 * 0.05, rand()]);
    return (x, y) => {
      let c = mix(mix(P.panel, [1, 1, 1], 0.5), P.sel, smooth(0, 1, y));
      c = screen(c, [1, 1, 0.92], glow(x, y, 1.45, 0.1, 0.5) * 0.6);
      trunks.forEach((list, layer) => {
        const tone = mix(mix(P.accent, P.fg, 0.15 + layer * 0.15), c, (1 - (layer + 1) / 5) * 0.85);
        for (const [tx, w] of list) {
          const inside = smooth(w + 0.0015, w - 0.0015, Math.abs(x - tx - 0.01 * Math.sin(y * 6 + tx * 10)));
          if (inside > 0) c = mix(c, tone, inside);
        }
        c = mix(c, [1, 1, 1], smooth(0.5, 0.75, fbm(x * 2 + layer, y * 3)) * 0.15);
      });
      const ground = 0.86 + 0.03 * Math.sin(x * 3) + 0.03 * (fbm(x * 2, 4) - 0.5);
      if (y > ground) c = mix(c, mix(P.sel, P.accent, 0.3), smooth(ground, ground + 0.08, y) * 0.8);
      const shaft = Math.pow(Math.max(0, Math.sin((x - y * 0.5) * 9)), 8) * smooth(0.95, 0.1, y) * smooth(0.5, 1.4, x);
      c = mix(c, [1, 1, 0.94], shaft * 0.25);
      for (const [lx, ly, lr, hue] of leaves) {
        if (Math.abs(x - lx) > lr || Math.abs(y - ly) > lr) continue;
        c = mix(c, mix(P.accent, [1, 1, 1], 0.5 + hue * 0.3), smooth(lr, lr * 0.8, Math.hypot(x - lx, y - ly)) * 0.22);
      }
      return c;
    };
  },
  // 27 紫夜限定: violet nebula around a radiant filled sparkle
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 40, 0, 1.78, 0, 1, 0.003, 0.009);
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(0, 1.3, x * 0.4 + y * 0.5));
      const n = fbm(x * 1.6 + fbm(x * 2, y * 2) * 1.2, y * 1.6);
      c = screen(c, P.sel, smooth(0.4, 0.8, n) * 0.9);
      c = screen(c, mix(P.accent, [1, 0.5, 0.9], 0.4), smooth(0.55, 0.85, fbm(x * 3 + 5, y * 3)) * 0.45 * glow(x, y, 1.3, 0.45, 0.7));
      c = add(c, [0.9, 0.9, 1], stars(x, y, 27, 0.25, 0.01) * 0.8);
      const s = sparkle(x, y, 1.42, 0.4, 0.11);
      c = screen(c, P.accent, s.halo * 0.6 + glow(x, y, 1.42, 0.4, 0.35) * 0.25);
      c = mix(c, [1, 0.97, 1], s.fill);
      return twinkles(c, x, y, tw, [1, 0.9, 1]);
    };
  },
  // 28 日落橘粉: sunset cloudscape lit from below, an outlined sparkle and a golden waveform
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 18, 1.0, 1.75, 0.3, 0.85, 0.004, 0.012);
    const sx = 1.42, sy = 0.68;
    const cloud = (x, y) => fbm(x * 1.8, y * 3.2 + fbm(x * 2, y * 2) * 0.6);
    return (x, y) => {
      let c = mix([0.2, 0.08, 0.16], mix(P.accent, [1, 0.5, 0.4], 0.3), smooth(0, 0.75, y));
      c = mix(c, [1, 0.75, 0.55], smooth(0.55, 0.85, y) * 0.5);
      c = screen(c, [1, 0.7, 0.45], glow(x, y, sx, sy, 0.45) * 0.7);
      c = mix(c, [1, 0.95, 0.85], smooth(0.05, 0.04, Math.hypot(x - sx, y - sy)));
      const n = cloud(x, y);
      const dens = smooth(0.5, 0.7, n) * smooth(0.05, 0.3, y) * smooth(0.95, 0.6, y);
      if (dens > 0) {
        const underside = clamp(0.5 + (cloud(x, y + 0.01) - n) * -15);
        const body = mix(mix(P.sel, [0.35, 0.12, 0.2], 0.4), [1, 0.62, 0.45], underside * clamp(glow(x, y, sx, sy, 0.9) + 0.2));
        c = mix(c, body, dens * 0.9);
      }
      const s = sparkle(x, y, 1.58, 0.3, 0.08);
      c = screen(c, [1, 0.9, 0.75], s.rim * 0.9 + s.halo * 0.2);
      const wave = 0.91 + 0.015 * Math.sin(x * 23) * Math.sin(x * 4.1) * smooth(0.6, 1.4, x);
      c = screen(c, [1, 0.8, 0.5], Math.exp(-(((y - wave) / 0.0025) ** 2)) * smooth(0.5, 1.2, x) * 0.8);
      return twinkles(c, x, y, tw, [1, 0.9, 0.75]);
    };
  },
  // 29 红白科幻: white sci-fi tunnel converging right with red light strips
  ({ P }) => (x, y) => {
    const vx = 1.25, vy = 0.46, dx = x - vx, dy = y - vy;
    const r = Math.max(Math.abs(dx) / 1.1, Math.abs(dy) / 0.62) + 1e-4;
    const depth = Math.log(r) * 5, ring = fract(depth);
    let c = mix([1, 1, 1], P.bg, smooth(0.05, 1, r) * 0.7);
    const seamWidth = Math.min(0.3, 0.0075 / r);
    const seam = Math.exp(-((Math.min(ring, 1 - ring) / seamWidth) ** 2));
    c = mix(c, mix(P.border, P.muted, 0.35), seam * 0.5 * smooth(0.02, 0.12, r));
    const corner = Math.exp(-(((Math.abs(dx) / 1.1 - Math.abs(dy) / 0.62) / 0.0025) ** 2));
    c = mix(c, P.muted, corner * 0.25 * smooth(0.03, 0.15, r));
    const lit = (((Math.floor(depth) % 3) + 3) % 3) === 0 ? 1 : 0;
    const strip = lit * Math.exp(-(((ring - 0.2) / Math.min(0.3, 0.012 / r)) ** 2)) * smooth(0.04, 0.15, r);
    c = mix(c, P.accent, strip * 0.85);
    c = mix(c, mix(P.sel, [1, 1, 1], 0.3), Math.exp(-(((ring - 0.2) / Math.min(0.6, 0.05 / r)) ** 2)) * lit * 0.4 * smooth(0.04, 0.15, r));
    c = mix(c, [1, 1, 1], glow(x, y, vx, vy, 0.08) * 0.9);
    return mix(c, P.accent, glow(x, y, vx, vy, 0.25) * 0.12);
  },
  // 30 葡萄甜酷: glossy grape metaballs with candy-pink highlights
  ({ P, rand }) => {
    const tw = twinkleList(rand, 20, 0.8, 1.75, 0.05, 0.95, 0.004, 0.01);
    const balls = Array.from({ length: 8 }, () => [1.0 + rand() * 0.7, 0.15 + rand() * 0.72, 0.05 + rand() * 0.08]);
    const field = (x, y) => { let f = 0; for (const [bx, by, br] of balls) f += (br * br) / ((x - bx) ** 2 + (y - by) ** 2 + 1e-5); return f; };
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(0, 1.4, x * 0.5 + y * 0.4));
      c = screen(c, P.sel, glow(x, y, 1.3, 0.5, 0.6) * 0.6);
      const f = field(x, y);
      const inside = smooth(0.92, 1.08, f);
      if (inside > 0) {
        const e = 0.002, gx = (field(x + e, y) - f) / e, gy = (field(x, y + e) - f) / e;
        const len = Math.hypot(gx, gy) + 1e-6, nx = -gx / len, ny = -gy / len;
        const rimness = smooth(3, 1, f);
        let body = mix(mix(P.sel, [0.45, 0.1, 0.5], 0.3), P.accent, 0.22 + smooth(-0.6, 0.8, nx * 0.5 - ny * 0.6) * 0.4 * rimness);
        body = mix(body, [0.12, 0.03, 0.16], smooth(1.5, 12, f) * 0.15);
        body = screen(body, [1, 0.9, 1], Math.pow(clamp(-0.5 * nx - 0.85 * ny), 14) * rimness * 0.9);
        body = screen(body, P.accent, Math.exp(-(((f - 1) / 0.12) ** 2)) * 0.5);
        c = mix(c, body, inside);
      }
      return twinkles(c, x, y, tw, mix(P.accent, [1, 1, 1], 0.5));
    };
  },
  // 31 灵感小宇宙: ringed planet, a small moon and a nebula wash
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 30, 0, 1.78, 0, 1, 0.003, 0.009);
    const cx = 1.36, cy = 0.5, R = 0.18, tilt = -0.32, cs = Math.cos(tilt), sn = Math.sin(tilt);
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(0, 1.4, x * 0.3 + y * 0.6));
      c = screen(c, P.sel, smooth(0.45, 0.85, fbm(x * 1.5 + fbm(x * 3, y * 3), y * 1.5)) * 0.8);
      c = add(c, [0.9, 0.95, 1], stars(x, y, 31, 0.3, 0.009) * 0.9 + stars(x, y, 131, 0.06, 0.035) * 0.5);
      c = screen(c, P.accent, glow(x, y, cx, cy, 0.5) * 0.2);
      const px = (x - cx) * cs + (y - cy) * sn, py = -(x - cx) * sn + (y - cy) * cs;
      const er = Math.hypot(px, py / 0.26) / R;
      const ringMask = smooth(1.32, 1.38, er) * smooth(2.1, 2.02, er) * (0.55 + 0.45 * Math.sin(er * 38)) * (er > 1.68 && er < 1.74 ? 0.2 : 1);
      const ringCol = mix(P.accent, [1, 0.92, 0.85], 0.4);
      const d = Math.hypot(x - cx, y - cy) / R;
      if (py < 0) c = mix(c, ringCol, ringMask * 0.75);
      if (d < 1.02) {
        const nx = (x - cx) / R, ny = (y - cy) / R, nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        const light = clamp(-nx * 0.55 - ny * 0.45 + nz * 0.7);
        const bands = fbm(py / R * 6 + fbm(px / R * 2, py / R * 2) * 0.8, 3, 4);
        let body = mix(mix(P.sel, P.accent, 0.35), mix(P.accent, [1, 0.85, 0.75], 0.4), bands);
        body = [body[0] * (0.15 + 0.95 * light), body[1] * (0.15 + 0.95 * light), body[2] * (0.15 + 0.95 * light)];
        body = screen(body, P.accent, Math.exp(-(((d - 0.98) / 0.03) ** 2)) * 0.5);
        c = mix(c, body, smooth(1.0, 0.99, d));
      }
      if (py >= 0) c = mix(c, ringCol, ringMask * 0.85);
      const md = Math.hypot(x - 1.05, y - 0.22);
      c = mix(c, mix([0.85, 0.88, 0.95], P.muted, smooth(0.5, 0.75, fbm(x * 40, y * 40, 3)) * 0.4), smooth(0.026, 0.024, md));
      return twinkles(c, x, y, tw, [0.95, 0.97, 1]);
    };
  },
  // 32 银月冰晶: a cratered silver moon over frost creeping in from the lower edge
  ({ P, fbm, rand }) => {
    const flakes = twinkleList(rand, 45, 0.2, 1.78, 0, 1, 0.003, 0.008);
    return (x, y) => {
      let c = mix([P.bg[0] * 0.7, P.bg[1] * 0.7, P.bg[2] * 0.8], P.panel, smooth(0, 1.1, y));
      c = add(c, [0.9, 0.95, 1], stars(x, y, 32, 0.2, 0.011) * 0.7 * (1 - y));
      const mx = 1.38, my = 0.34, mr = 0.16, d = Math.hypot(x - mx, y - my);
      c = screen(c, P.accent, glow(x, y, mx, my, 0.45) * 0.3 + glow(x, y, mx, my, 0.22) * 0.25);
      if (d < mr + 0.004) {
        const craters = smooth(0.45, 0.7, fbm(x * 9, y * 9, 4)) * 0.18 + (fbm(x * 30, y * 30, 3) - 0.5) * 0.08;
        const limb = 1 - 0.25 * (d / mr) ** 3;
        const surface = mix([0.94, 0.96, 1], P.muted, craters);
        c = mix(c, [surface[0] * limb, surface[1] * limb, surface[2] * limb], smooth(mr + 0.002, mr - 0.002, d));
      }
      const reach = Math.max(smooth(0.62, 1.0, y), smooth(1.3, 1.78, x) * smooth(0.5, 1, y)) * (0.7 + 0.6 * fbm(x * 2, y * 2));
      const veins = 1 - Math.abs(fbm(x * 14, y * 14, 5) * 2 - 1);
      c = screen(c, mix(P.accent, [1, 1, 1], 0.4), smooth(0.93, 0.98, veins) * smooth(0.6, 1.0, reach) * 0.25);
      c = mix(c, mix(P.sel, P.accent, 0.3), smooth(0.7, 1.1, reach) * 0.18);
      return twinkles(c, x, y, flakes, [0.95, 0.98, 1]);
    };
  },
  // 33 新中式宋锦: brocade lattice, a gold rosette medallion and seigaiha waves
  ({ P }) => {
    const gold = mix(P.accent, [1, 0.9, 0.6], 0.2);
    const line = (dist, w) => Math.exp(-((dist / w) ** 2));
    const seigaiha = (x, y, s) => {
      const R = s * 0.62, rowH = s * 0.5;
      for (let j = Math.floor((y + R) / rowH); j >= Math.floor((y - R) / rowH); j -= 1) {
        const off = j & 1 ? s * 0.5 : 0;
        const cx = Math.round((x - off) / s) * s + off;
        const d = Math.hypot(x - cx, y - j * rowH);
        if (d < R) return d / R;
      }
      return 1;
    };
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(0, 1.3, x * 0.4 + y * 0.4));
      const u = x * 7, v = y * 7;
      const lat = Math.max(line((0.5 - Math.abs(fract(u + v) - 0.5)) * 0.1, 0.0012), line((0.5 - Math.abs(fract(u - v) - 0.5)) * 0.1, 0.0012));
      const cell = Math.hypot(fract(u) - 0.5, fract(v) - 0.5);
      const octo = line((cell - 0.3) / 7, 0.0012);
      c = mix(c, gold, (lat * 0.18 + octo * 0.22) * smooth(0.2, 1.0, x));
      const mx = 1.38, my = 0.46, R = 0.27;
      const dx = x - mx, dy = y - my, r = Math.hypot(dx, dy) / R, a = Math.atan2(dy, dx);
      if (r < 1.05) {
        c = mix(c, mix(P.sel, P.bg, 0.2), smooth(0.99, 0.97, r) * 0.85);
        const petal = 0.56 + 0.12 * Math.cos(a * 12);
        const inner = 0.28 + 0.04 * Math.cos(a * 8);
        let g = Math.max(line((r - 0.97) * R, 0.002), line((r - 0.9) * R, 0.0012), line((r - petal) * R, 0.0015), line((r - inner) * R, 0.0015));
        g = Math.max(g, line(Math.sin(a * 12) * r * R * 0.5, 0.0012) * smooth(inner, inner + 0.02, r) * smooth(petal, petal - 0.02, r));
        g = Math.max(g, line(fract(r * 10) * R * 0.1, 0.001) * smooth(petal + 0.02, petal + 0.05, r) * smooth(0.9, 0.88, r) * 0.5);
        c = mix(c, gold, g);
        c = mix(c, gold, smooth(0.1, 0.08, r) * 0.9);
      }
      if (y > 0.78) {
        const sg = seigaiha(x, y, 0.07);
        const rings = line((0.5 - Math.abs(fract(sg * 4) - 0.5)) * 0.07 * 0.62 / 4, 0.0011);
        c = mix(c, mix(P.panel, P.bg, 0.3), smooth(0.78, 0.8, y) * 0.6);
        c = mix(c, gold, rings * 0.55 * smooth(0.78, 0.82, y));
      }
      return mix(c, gold, stars(x, y, 33, 0.12, 0.02) * 0.4);
    };
  },
  // 34 青柠竞速: carbon weave, lime speed streaks and a glowing racing arc
  ({ P, rand }) => {
    const streaks = Array.from({ length: 80 }, () => [rand(), rand() * 1.5, 0.2 + rand() * 0.6, 0.0008 + rand() * 0.0025, 0.3 + rand() * 0.7, rand()]);
    const tw = twinkleList(rand, 10, 1.1, 1.75, 0.15, 0.6, 0.006, 0.014);
    return (x, y) => {
      let c = mix(P.bg, P.panel, smooth(0, 1.4, x * 0.5 + y * 0.3));
      c = mix(c, P.panel, (0.5 + 0.5 * Math.sin((x + y) * 420) * Math.sin((x - y) * 420)) * 0.12);
      c = screen(c, P.accent, glow(x, y, 1.45, 0.5, 0.5) * 0.12);
      for (const [sy, x0, len, th, b, hue] of streaks) {
        if (Math.abs(y - sy) > th * 4) continue;
        const along = smooth(x0, x0 + len * 0.25, x) * smooth(x0 + len, x0 + len * 0.55, x);
        c = screen(c, mix(P.accent, [1, 1, 1], hue * 0.5), Math.exp(-(((y - sy) / th) ** 2)) * along * b * 0.55 * smooth(0.3, 1.0, x));
      }
      const arc = 0.84 - 0.55 * Math.exp(-(((x - 1.35) / 0.45) ** 2));
      const slope = 0.55 * 2 * (x - 1.35) / 0.2025 * Math.exp(-(((x - 1.35) / 0.45) ** 2));
      const ad = (y - arc) / Math.sqrt(1 + slope * slope);
      c = screen(c, P.accent, (Math.exp(-((ad / 0.003) ** 2)) * 0.9 + Math.exp(-((ad / 0.03) ** 2)) * 0.25) * smooth(0.6, 1.1, x));
      return twinkles(c, x, y, tw, mix(P.accent, [1, 1, 1], 0.5));
    };
  },
  // 35 水墨银月: ink-wash mountain layers, mist bands and a silver moon
  ({ P, fbm, rand }) => {
    const birds = Array.from({ length: 5 }, () => [1.0 + rand() * 0.35, 0.18 + rand() * 0.14, 0.007 + rand() * 0.006]);
    return (x, y) => {
      let c = mix(P.bg, mix(P.panel, P.muted, 0.25), smooth(0.95, 0.15, y) * 0.8);
      const mx = 1.42, my = 0.24, d = Math.hypot(x - mx, y - my);
      c = screen(c, P.accent, glow(x, y, mx, my, 0.3) * 0.22);
      c = mix(c, mix([0.93, 0.93, 0.92], P.muted, smooth(0.45, 0.7, fbm(x * 10, y * 10, 4)) * 0.3), smooth(0.082, 0.078, d));
      for (let i = 0; i < 4; i += 1) {
        const h = 0.42 + i * 0.13 - (0.2 - i * 0.03) * Math.pow(fbm(x * (1.3 + i * 0.5) + i * 5.1, i * 2.3, 5), 1.6);
        if (y > h) {
          const wash = Math.exp(-(y - h) / (0.07 + i * 0.02)) * (0.75 + 0.5 * (fbm(x * 18 + i, y * 50, 3) - 0.5));
          const ink = mix([0.02, 0.02, 0.025], P.panel, 0.6 - i * 0.18);
          c = mix(c, ink, clamp(wash * (0.55 + i * 0.12)));
        }
        c = mix(c, mix(P.muted, P.panel, 0.4), smooth(0.55, 0.8, fbm(x * 1.8 + i * 3, y * 7)) * 0.18 * smooth(h - 0.1, h + 0.1, y));
      }
      for (const [bx, by, s] of birds) {
        const dx = x - bx, dy = y - by;
        if (Math.abs(dx) > s || Math.abs(dy) > s) continue;
        c = mix(c, [0.03, 0.03, 0.03], Math.exp(-(((dy + Math.abs(dx) * 0.5 - s * 0.15 * Math.sin(Math.abs(dx) / s * 3)) / 0.0012) ** 2)) * 0.8);
      }
      return mix(c, P.muted, (fbm(x * 160, y * 160, 2) - 0.5) * 0.06);
    };
  },
  // 36 流金晚霞: golden sun on a sea of clouds with radiating rays
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 14, 1.05, 1.7, 0.1, 0.45, 0.004, 0.011);
    const h = 0.52, sx = 1.3;
    return (x, y) => {
      let c = mix([0.12, 0.08, 0.06], mix(P.accent, [1, 0.55, 0.25], 0.4), smooth(0, h, y));
      const ang = Math.atan2(y - h, x - sx);
      const rays = Math.pow(0.5 + 0.5 * Math.sin(ang * 26 + fbm(ang * 3, 1) * 6), 4) * glow(x, y, sx, h, 0.8) * smooth(h + 0.02, h - 0.1, y);
      c = screen(c, [1, 0.8, 0.5], rays * 0.25);
      c = screen(c, [1, 0.85, 0.55], glow(x, y, sx, h, 0.35) * 0.8);
      c = mix(c, [1, 0.97, 0.88], smooth(0.045, 0.04, Math.hypot(x - sx, y - h)));
      c = screen(c, [1, 0.85, 0.6], Math.exp(-(((y - h) / 0.004) ** 2)) * Math.exp(-Math.abs(x - sx) / 0.5) * 0.6);
      if (y > h) {
        const t = y - h, z = 0.3 / (t + 0.02);
        const n = fbm((x - sx) * z * 0.6 + 3, z * 0.8, 5);
        const lit = mix(mix(P.sel, [0.3, 0.18, 0.1], 0.3), [1, 0.8, 0.5], glow(x, y, sx, h, 0.6) * 0.9 + 0.1);
        const tone = [lit[0] * (0.55 + 0.6 * n), lit[1] * (0.55 + 0.6 * n), lit[2] * (0.55 + 0.6 * n)];
        c = mix(c, tone, smooth(0, 0.04, t) * (0.6 + 0.4 * smooth(0.42, 0.62, n)));
      }
      return twinkles(c, x, y, tw, [1, 0.9, 0.7]);
    };
  },
  // 37 星河蓝调: a diagonal Milky Way with dust lanes over a hill and a lone pine
  ({ P, fbm }) => {
    const nx = 0.58, ny = 0.81;
    return (x, y) => {
      let c = mix([P.bg[0] * 0.6, P.bg[1] * 0.6, P.bg[2] * 0.7], P.panel, smooth(0, 1, y) * 0.6);
      const dist = (x - 0.95) * nx + (y - 0.45) * ny, along = (x - 0.95) * ny - (y - 0.45) * nx;
      const band = Math.exp(-((dist / 0.17) ** 2));
      const milk = band * (0.5 + 0.7 * fbm(along * 3, dist * 8));
      c = screen(c, mix(P.accent, [1, 0.88, 0.8], fbm(along * 2 + 5, dist * 4)), milk * 0.55);
      c = mix(c, P.bg, smooth(0.55, 0.72, fbm(along * 6 + fbm(along * 3, dist * 9) * 0.8, dist * 14)) * Math.exp(-((dist / 0.07) ** 2)) * 0.6);
      c = add(c, [0.9, 0.95, 1], (stars(x, y, 37, 0.35, 0.008) + stars(x, y, 137, 0.08, 0.03) * 0.6) * (0.7 + band * 1.5));
      const sd = Math.abs((y - 0.15) - (x - 0.62) * 0.4) / Math.sqrt(1.16);
      c = screen(c, [0.95, 0.97, 1], Math.exp(-((sd / 0.0012) ** 2)) * smooth(0.62, 0.86, x) * smooth(0.9, 0.86, x) * 0.9);
      const hill = ridge(fbm, x, 0.88, 0.07, 1.4, 6);
      if (y > hill) c = mix([0.01, 0.015, 0.03], [0.03, 0.04, 0.07], smooth(hill, 1, y));
      c = screen(c, P.accent, Math.exp(-Math.abs(y - hill) / 0.004) * 0.12);
      const pineX = 1.4, top = hill - 0.2;
      if (y > top && y < hill + 0.01) {
        const half = (y - top) * 0.22 * (0.75 + 0.25 * Math.abs(Math.sin((y - top) * 90)));
        c = mix(c, [0.01, 0.015, 0.03], Math.max(smooth(half + 0.0015, half - 0.0015, Math.abs(x - pineX)), smooth(0.004, 0.003, Math.abs(x - pineX))));
      }
      return c;
    };
  },
  // 38 琉璃晨雾: iridescent glass ribbons flowing through lavender morning mist
  ({ P, fbm, rand }) => {
    const tw = twinkleList(rand, 18, 0.9, 1.75, 0.1, 0.9, 0.004, 0.01);
    return (x, y) => {
      let c = mix([1, 1, 1], P.sel, smooth(-0.2, 1.2, y + 0.2 * x));
      c = mix(c, [1, 1, 1], smooth(0.5, 0.8, fbm(x * 1.2, y * 2)) * 0.35);
      for (let k = 0; k < 5; k += 1) {
        const cy = 0.22 + k * 0.14 + 0.12 * Math.sin(x * (1.6 + k * 0.3) + k * 1.9) + 0.05 * (fbm(x + k, k) - 0.5);
        const w = 0.028 + 0.018 * Math.sin(x * 2 + k * 3);
        const d = (y - cy) / w;
        if (Math.abs(d) > 1.3) continue;
        const fade = smooth(0.2, 0.9, x);
        const col = mix(mix(film(x * 2 + k + d * 0.8), [1, 1, 1], 0.45), P.accent, 0.15);
        c = mix(c, col, smooth(1.02, 0.96, Math.abs(d)) * 0.38 * fade);
        c = mix(c, [1, 1, 1], Math.exp(-(((Math.abs(d) - 0.97) / 0.06) ** 2)) * 0.45 * fade);
      }
      return twinkles(c, x, y, tw, P.accent, (a, b, t) => mix(a, b, t * 0.6));
    };
  },
  // 39 蜜桃汽水: a translucent citrus slice in peach soda with rising bubbles
  ({ P, fbm, rand }) => {
    const bubbles = Array.from({ length: 70 }, () => [0.7 + rand() * 1.08, rand(), 0.003 + rand() ** 2 * 0.025]);
    const cx = 1.4, cy = 0.5, R = 0.21;
    return (x, y) => {
      let c = mix(mix(P.panel, [1, 1, 1], 0.3), P.sel, smooth(-0.1, 1.1, y + 0.15 * x));
      c = mix(c, mix(P.accent, P.sel, 0.6), glow(x, y, cx, cy, 0.45) * 0.25);
      const r = Math.hypot(x - cx, y - cy) / R;
      if (r < 1.02) {
        const a = Math.atan2(y - cy, x - cx);
        const seg = fract(a / (Math.PI * 2) * 10);
        const membrane = Math.exp(-(((Math.min(seg, 1 - seg) * r * R * 0.63) / 0.0025) ** 2));
        let slice = mix(mix(P.accent, [1, 0.72, 0.5], 0.4), [1, 0.9, 0.8], (fbm(x * 40, y * 40, 3) - 0.3) * 0.4 + smooth(0.8, 0.2, r) * 0.25);
        slice = mix(slice, [1, 0.96, 0.92], Math.max(membrane * smooth(0.1, 0.2, r), smooth(0.08, 0.05, r)) * 0.85);
        slice = mix(slice, [1, 0.97, 0.94], smooth(0.84, 0.87, r));
        slice = mix(slice, mix(P.accent, [0.95, 0.45, 0.3], 0.3), smooth(0.92, 0.94, r));
        c = mix(c, slice, smooth(1.0, 0.985, r) * 0.88);
      }
      for (const [bx, by, br] of bubbles) {
        if (Math.abs(x - bx) > br * 1.4 || Math.abs(y - by) > br * 1.4) continue;
        const d = Math.hypot(x - bx, y - by) / br;
        c = mix(c, [1, 1, 1], clamp(Math.exp(-(((d - 0.9) / 0.12) ** 2)) * 0.6 + glow(x, y, bx - br * 0.35, by - br * 0.35, br * 0.25) * 0.8));
      }
      return c;
    };
  },
  // 40 霓虹雨夜: blurred neon city bokeh, rain streaks, droplets and a neon frame
  ({ P, rand }) => {
    const bokeh = Array.from({ length: 40 }, () => [rand() * 1.78, 0.2 + rand() * 0.7, 0.02 + rand() ** 2 * 0.09, rand()]);
    const drops = Array.from({ length: 60 }, () => [0.6 + rand() * 1.18, rand(), 0.004 + rand() ** 2 * 0.012]);
    const blue = mix(P.sel, [0.3, 0.6, 1], 0.5);
    return (x, y) => {
      let c = mix([P.bg[0] * 0.8, P.bg[1] * 0.8, P.bg[2] * 0.9], P.panel, smooth(0, 1, y));
      for (const [bx, by, br, hue] of bokeh) {
        const d = Math.hypot(x - bx, y - by);
        if (d > br * 1.3) continue;
        const tint = hue < 0.45 ? P.accent : hue < 0.8 ? blue : [1, 0.75, 0.4];
        c = screen(c, tint, smooth(br, br * 0.8, d) * 0.22 + Math.exp(-(((d - br * 0.95) / (br * 0.07)) ** 2)) * 0.1);
      }
      const xr = x + y * 0.12, col = Math.floor(xr * 90), local = fract(xr * 90) - 0.5, h1 = hash2(col, 0, 40);
      if (h1 < 0.4) {
        const f = fract(y * 1.5 + h1 * 10);
        c = screen(c, [0.75, 0.8, 0.95], Math.exp(-((local / 0.08) ** 2)) * smooth(0, 0.02, f) * smooth(0.16, 0.1, f) * 0.18);
      }
      const qx = Math.abs(x - 1.4) - 0.24 + 0.04, qy = Math.abs(y - 0.4) - 0.2 + 0.04;
      const sd = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 0.04;
      const flicker = x > 1.55 && y < 0.3 ? 0.35 : 1;
      c = screen(c, P.accent, (Math.exp(-((sd / 0.003) ** 2)) * 0.95 + Math.exp(-((sd / 0.035) ** 2)) * 0.3) * flicker);
      for (const [dx0, dy0, dr] of drops) {
        if (Math.abs(x - dx0) > dr * 1.3 || Math.abs(y - dy0) > dr * 1.3) continue;
        const d = Math.hypot(x - dx0, y - dy0) / dr;
        c = mix(c, [c[0] * 0.6, c[1] * 0.6, c[2] * 0.7], smooth(1, 0.9, d) * 0.5);
        c = screen(c, [1, 1, 1], glow(x, y, dx0, dy0 + dr * 0.45, dr * 0.3) * 0.5 + glow(x, y, dx0 - dr * 0.3, dy0 - dr * 0.35, dr * 0.18) * 0.6);
      }
      return c;
    };
  }
];

// Rotated-grid 4x supersampling: cleaner edges than an ordered 2x2 grid at the same cost.
const RGSS = [[0.375, 0.125], [0.875, 0.375], [0.125, 0.625], [0.625, 0.875]];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16 - 0.5);

function ditherAt(mode, px, py) {
  if (mode === 'bayer') return BAYER[(py & 3) * 4 + (px & 3)];
  if (mode === 'random') return hash2(px, py, 7) - 0.5;
  return 0;
}

function render(index, palette, width, height, { dither = 'bayer', samples = RGSS } = {}) {
  const [accent, bg, panel, fg, muted, border, sel] = palette.map(hex);
  const P = { accent, bg, panel, fg, muted, border, sel };
  const { noise, fbm } = noiseField(1000 + index * 7919);
  const shade = scenes[index]({ P, fbm, noise, rand: random(424242 + index * 31) });
  const aspect = width / height;
  const data = Buffer.alloc(width * height * 4);
  const n = samples.length;
  // Floyd-Steinberg only flips a rounding where the true colour sits between two levels, so flat and
  // textured areas stay compressible while gradients lose their 8-bit bands.
  const diffuse = dither === 'diffuse';
  let errNow = new Float32Array((width + 2) * 3), errNext = new Float32Array((width + 2) * 3);
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      let r = 0, g = 0, b = 0;
      for (const [sx, sy] of samples) {
        const c = shade(((px + sx) / width) * aspect, (py + sy) / height);
        r += c[0]; g += c[1]; b += c[2];
      }
      const i = (py * width + px) * 4;
      const want = [clamp(r / n) * 255, clamp(g / n) * 255, clamp(b / n) * 255];
      if (diffuse) {
        const e = (px + 1) * 3;
        for (let ch = 0; ch < 3; ch += 1) {
          const value = want[ch] + errNow[e + ch];
          const out = Math.max(0, Math.min(255, Math.round(value)));
          const err = value - out;
          data[i + ch] = out;
          errNow[e + 3 + ch] += err * 7 / 16;
          errNext[e - 3 + ch] += err * 3 / 16;
          errNext[e + ch] += err * 5 / 16;
          errNext[e + 3 + ch] += err * 1 / 16;
        }
      } else {
        const d = ditherAt(dither, px, py);
        for (let ch = 0; ch < 3; ch += 1) data[i + ch] = Math.max(0, Math.min(255, Math.round(want[ch] + d)));
      }
      data[i + 3] = 255;
    }
    [errNow, errNext] = [errNext, errNow];
    errNext.fill(0);
  }
  return data;
}

function downscale(data, width, height, factor) {
  const w = Math.floor(width / factor), h = Math.floor(height / factor);
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sum = [0, 0, 0];
      for (let dy = 0; dy < factor; dy += 1) {
        for (let dx = 0; dx < factor; dx += 1) {
          const i = ((y * factor + dy) * width + x * factor + dx) * 4;
          sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2];
        }
      }
      const o = (y * w + x) * 4, n = factor * factor;
      out[o] = Math.round(sum[0] / n); out[o + 1] = Math.round(sum[1] / n); out[o + 2] = Math.round(sum[2] / n); out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

function encodeRgbPng(width, height, data) {
  const png = new PNG({ width, height, colorType: 2, inputHasAlpha: true });
  data.copy(png.data, 0, 0, width * height * 4);
  return PNG.sync.write(png, { colorType: 2, inputHasAlpha: true, deflateLevel: 9 });
}

module.exports = { render, downscale, encodeRgbPng, sceneCount: scenes.length, RGSS };
