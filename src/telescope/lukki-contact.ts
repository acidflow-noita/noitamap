// The marker worker must stay independent of Telescope's full engine tables.
// Mirror the small subset of pyramid.rs used by lukki_contact.rs. All three
// rainforest biomes use the same bands. Room overrides live in the caller.
const f = Math.fround;
// PERM_CLASSIC and PERM_CUSTOM, in the same order as the Wasm resolver.
const noise = Uint8Array.from(atob('l6CJW1oPgw3JX2A1wukH4YwkZx5FjghjJfAVChe+BpT3eOpLABrFPl7828t1IwsgObEhWO2VOFeuFH2Iq6hEr0qlR4aLMBumTZKe51Nv5Xo804Xm3GlcKTcu9Sj0Zo82QRk/oQHYUEnRTIS70FkSqcjEh4J0vJ9WpGRtxq26A0A02eL6fHsFyiaTdn7/UlXUz8474y8QOhG2vRwq37eq1Xf4mAIsmqNG3Zllm6crrAmBFif9E2Jsbk9x4OiyuXBo2vZh5Psi8sHu0pAMv7Oi8VEzkev5Du9rMcDWH7XHap24VMywc3kyLX8Elv6K7M1d3nJDHRhI842Aw05C1z2ctBd9oTRndUYl92XLqXx+LHuY7pEtq3L9CsCIBJ35HiNIrz9NWrUQYG+FaEuiXThC8AgyVOUx0q3vjQFXEgLGjznhoDrZqM71zMcGSTwU5tPpXshYCUqbIQ/bguLKU+wqrKXaN94ua2KabUPEsn+eDfNBT6b4GeBzUEQzuIDo0Jd6GtRpK7PV65SSWQ7DHE5wTPovGPuMbLq+5Kq3iye89PaEMHeQtIqGwVK2eHlW3NEDW/GVVc2WcdgfZCmksdaZ5yZHua5hyR1fB1w2/r92It2DC6Nj6lHjk5ywEY5FDG4+G/8Awjt08vwTFbs1z4FAhz0op+1m32qfxb3XiSQgFgU='), c => c.charCodeAt(0));
const coverage = Float32Array.from({ length: 256 }, (_, i) => {
  const c = f(i * f(1 / 255));
  return f(f(c + c + c) / 3);
});
const material = 256, wood = material + 34, water = material + 56, darkness = material + 70, inherited = 0x8000, outside = 0xffff;

// A cell is a gray byte or an explicit material ID above the gray range.
export function lukkiCell(rgb: number) {
  if (rgb === (rgb & 255) * 0x010101) return rgb & 255;
  switch (rgb) {
    case 0x708040: return material + 334;
    case 0xaf8040: return material + 333;
    case 0x413f24: return wood;
    case 0x2f554c: return water;
    case 0x563e66: return darkness;
    default: return 0; // spawn trigger
  }
}

// A four-neighbour vote can cross a region seam only at a chunk's
// first or last column or row. Chunk n starts at trunc(n * 512 / 10).
function edge(v: number) {
  const n = (v * 10 + 9) & 511;
  return n < 10 || n >= 502;
}

export function lukkiSeam(x: number, y: number) {
  return edge(x) || edge(y);
}

const painted = (v: number) => v >= material && v < inherited;
function vote(a: number, b: number, c: number, d: number) {
  if (painted(b) && a === b) return b;
  if (painted(c) && (c === a || c === b)) return c;
  if (painted(d) && (d === a || d === b || d === c)) return d;
  if (painted(a)) return a;
  if (painted(b)) return b;
  if (painted(c)) return c;
  return painted(d) ? d : 0;
}

// A blank sample inherits from its own toroidal source before the engine
// copies the surrounding chunks. Keep zero coverage and tag the decision.
export function lukkiSeamCell(data: Uint8Array, width: number, offset: number) {
  const row = width * 3, start = row * 4, end = data.length;
  if (!row || offset < start || offset % 3 || offset >= end || end % row) return outside;
  const x = offset % row;
  const read = (i: number) => lukkiCell(data[i] << 16 | data[i + 1] << 8 | data[i + 2]);
  return inherited | vote(
    read(offset - 3 + (x === 0 ? row : 0)),
    read(offset + 3 - (x + 3 === row ? row : 0)),
    read(offset - row + (offset - row < start ? end - start : 0)),
    read(offset + row - (offset + row >= end ? end - start : 0)));
}

function sample(grid: Uint16Array, x: number, y: number) {
  if ((x | y) < 0 || x >= 32 || y >= 32) return outside;
  const k = x + 32 * y, v = grid[k];
  if (v >= inherited && v !== outside) return v & ~inherited;
  if (v || !x || !y || x === 31 || y === 31) return v;
  return vote(grid[k - 1], grid[k + 1], grid[k - 32], grid[k + 32]);
}

function corner(x: number, y: number, i: number, j: number) {
  const t = f(f(0.5 - f(x * x)) - f(y * y));
  if (t < 0) return 0;
  const g = noise[(noise[j & 255] + i) & 255] & 7;
  const a = g < 4 ? x : y, b = g < 4 ? y : x, tt = f(t * t);
  return f(f((g & 1 ? -a : a) + (g & 2 ? -2 : 2) * b) * f(tt * tt));
}

function simplex(x: number, y: number) {
  const s = f(f(x + y) * 0.3660253882408142);
  const u = f(x + s), v = f(y + s);
  // The game's skew floor steps down even at zero and negative integers.
  const i = Math.trunc(u) - (u <= 0 ? 1 : 0), j = Math.trunc(v) - (v <= 0 ? 1 : 0);
  const offset = 0.21132487058639526, t = f((i + j) * offset);
  const a = f(x - f(i - t)), b = f(y - f(j - t));
  const dx = +(a > b), dy = 1 - dx;
  const n0 = corner(a, b, i, j);
  const n1 = corner(f(f(a - dx) + offset), f(f(b - dy) + offset), i + dx, j + dy);
  const n2 = corner(f(f(a - 1) + 2 * offset), f(f(b - 1) + 2 * offset), i + 1, j + 1);
  return f(f(f(n0 + n1) + n2) * 40);
}

const vx = [-1, 1, 0, 0, -1, -1, 1, 1], vy = [0, 0, -1, 1, -1, 1, -1, 1];
const lerp = (a: number, b: number, t: number) => f(f(f(b - a) * t) + a);
function fade(t: number) {
  const a = f(f(6 * t) - 15);
  const b = f(f(a * t) + 10);
  return f(f(f(b * t) * t) * t);
}
function point(i: number, x: number, y: number, gradient: boolean) {
  const h = noise[256 + (i & 255)];
  return gradient ? f(x * vx[h & 7] + y * vy[h & 7]) : f(h / 255);
}

function perlin(x: number, y: number, gradient = false) {
  const i = Math.floor(x), j = Math.floor(y);
  const a = noise[256 + (i & 255)] + j, b = noise[256 + ((i + 1) & 255)] + j;
  const u = f(x - i), v = f(y - j), dy = fade(v);
  const left = lerp(point(a, u, v, gradient), point(a + 1, u, f(v - 1), gradient), dy);
  const right = lerp(point(b, f(u - 1), v, gradient), point(b + 1, f(u - 1), f(v - 1), gradient), dy);
  const value = lerp(left, right, fade(u));
  return gradient ? value : f(value - 0.5) * 2;
}

const fraction = (v: number) => f(v - Math.floor(v));
const wrap = (v: number) => v - Math.floor(f(v * f(1 / 71))) * 71;
function waterPatch(x: number, y: number) {
  // The rare water band, between lush soil and sand, uses a boxed polka
  // test. Preserve the native float32 hashes from scene_bands::polka.
  const u = f(x * 0.0214286), v = f(y * 0.0214286);
  const a = wrap(Math.floor(u)) + 26, b = wrap(Math.floor(v)) + 161;
  const base = f(f(b * b) * f(a * a));
  if (fraction(f(base * 0.00101319863460958)) >= 0.157143) return false;
  const radius = f(f(f(0.864286 - 0.0428571) * fraction(f(base * 0.0012450161157175899))) + 0.0428571);
  const s = f(2 / radius);
  const axis = (t: number, h: number) => {
    const d = f(f(f(s - 2) * fraction(f(base * h))) + f(f(fraction(t) * s) - f(s - 1)));
    return f(d * d);
  };
  const dx = axis(u, 0.0010513747110962868), dy = axis(v, 0.0015553311677649617);
  const z = f(1 - f(f(dx * dx) + f(dy * dy)));
  return f(f(z * z) * z) > 0.371429;
}

const smooth = (t: number) => f(f(3 - 2 * t) * f(t * t));
const cov = (c: number) => c < material ? coverage[c] : +(c < inherited || c === outside);

// Shared by the point-contact and trap tests. The warp takes shifted
// grid pixels while the density term uses the absolute world position.
export function wangLookup(sx: number, sy: number, scale: number, out: { u: number; v: number }) {
  const gx = f((sx + 0.5) * 0.1), gy = f((sy + 0.5) * 0.1);
  const amp = f(f(simplex(f(sx * 0.13715), f(sy * 0.13717)) * f(0.45)) + f(0.1));
  const px = f(sx * f(1 / 9)), py = f(sy * f(1 / 9));
  const dx = f(perlin(px, py) * f(amp * scale));
  const dy = f(perlin(py, px, true) * f(f(f(f(1 - amp) * f(0.33)) + f(0.111)) * scale));
  const u = f(f(dx + fraction(gx)) + Math.floor(gx)), v = f(f(dy + fraction(gy)) + Math.floor(gy));
  out.u = u;
  out.v = v;
}

export function wangDensity(x: number, y: number, c: number) {
  const warp = f(perlin(f(x * 0.035), f(y * 0.07)) * 15.5);
  const n = simplex(f(f(x + warp) * f(0.0489275)), f(f(y + warp) * f(0.0489275)));
  const t = f(c - 0.5) * 0.5;
  const d = f(f(n * f(f(f(t * t) * f(5.35)) * f(0.95))) + c);
  return Math.max(0.5, d);
}

const lookup = { u: 0, v: 0 };

/** Point test in world pixels. The origin of the 32x32 sample window is
 * unwrapped so parallel worlds keep their own noise phase. */
export function lukkiSolid(grid: Uint16Array, left: number, top: number, x: number, y: number, center: number) {
  const sx = x + center, sy = y + 7168;
  const base = sample(grid, Math.floor((sx + 5) / 10) - left, Math.floor((sy + 5) / 10) - top);
  if (base === outside) return true;
  const scale = base === wood ? f(0.01) : 1;
  wangLookup(sx, sy, scale, lookup);
  const { u, v } = lookup;
  const i = Math.floor(u) - left, j = Math.floor(v) - top;
  if ((i | j) < 0 || i >= 31 || j >= 31) return true;
  const k = i + j * 32, fx = smooth(fraction(u)), fy = smooth(fraction(v));
  const c = lerp(lerp(cov(grid[k]), cov(grid[k + 1]), fx), lerp(cov(grid[k + 32]), cov(grid[k + 33]), fx), fy);
  if (c < (base === wood ? 0.25 : 0.5)) return false;
  const m = sample(grid, i + (fx >= 0.5 ? 1 : 0), j + (fy >= 0.5 ? 1 : 0));
  if (m >= material) return m !== water && m !== darkness;
  const d = wangDensity(x, y, c);
  return d >= 0.7 && d < 1.65 && (d < 0.86 || d >= 1.2 || !waterPatch(x, y));
}
