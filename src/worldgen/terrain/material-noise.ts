/**
 * Adapted from noita-telescope-vm/js/engine_resolve/perlin_noise.js and carve_noise.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { PERM_CUSTOM } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { carveSimplex2D, ComputeMagicValueFromDoubles } from './simplex';

export { carveSimplex2D };

const F = Math.fround;
const perm = Uint8Array.from(PERM_CUSTOM);
const dx = [-1, 1, 0, 0, -1, -1, 1, 1], dy = [0, 0, -1, 1, -1, 1, -1, 1];
const gx = new Int8Array(512), gy = new Int8Array(512), unit = new Float32Array(512);
for (let i = 0; i < 512; i++) {
  const value = perm[i & 255];
  gx[i] = dx[value & 7];
  gy[i] = dy[value & 7];
  unit[i] = value / 255;
}

function fade(t: number) {
  const p = F(F(F(F(t * 6) - 15) * t) + 10);
  return F(F(F(p * t) * t) * t);
}

const blend = (a: number, b: number, t: number) => F(F(F(b - a) * t) + a);
const dot = (i: number, x: number, y: number) => F(F(gy[i] * y) + F(gx[i] * x));

function perlin(x: number, y: number, values: boolean) {
  x = F(x);
  y = F(y);
  const ix = Math.floor(x), iy = Math.floor(y);
  const a = F(x - ix), b = F(y - iy), ax = F(a - 1), by = F(b - 1);
  const p0 = perm[ix & 255], p1 = perm[(ix + 1) & 255];
  const y0 = iy & 255, y1 = (iy + 1) & 255;
  const fy = fade(b);
  const left = blend(values ? unit[p0 + y0] : dot(p0 + y0, a, b),
    values ? unit[p0 + y1] : dot(p0 + y1, a, by), fy);
  const right = blend(values ? unit[p1 + y0] : dot(p1 + y0, ax, b),
    values ? unit[p1 + y1] : dot(p1 + y1, ax, by), fy);
  const result = blend(left, right, fade(a));
  return values ? F(F(result - .5) * 2) : result;
}

export const perlin2D = (x: number, y: number) => perlin(x, y, false);
export const valueNoisePerlinPerm2D = (x: number, y: number) => perlin(x, y, true);

function hash(n: number) {
  const value = F(F(Math.sin(n)) * 43758.546875);
  return F(value - Math.floor(value));
}

function weight(t: number, cell: number, smooth: boolean) {
  const s = F(F(3 - F(t * 2)) * F(t * t));
  return smooth ? s : cell & 1 ? blend(t, s, t) : blend(s, t, t);
}

// Adjacent pixels share the same four rounded lattice values. Keep one
// cell for each frequency so alternating profiles don't evict one another.
const cell = () => ({ n: NaN, h0: 0, h1: 0, h57: 0, h58: 0 });
const smoothCell = cell(), stripedCell = cell();
function valueNoise(x: number, y: number, smooth: boolean) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const u = weight(F(x - F(ix)), ix, smooth), v = weight(F(y - F(iy)), iy, smooth);
  const n = F(F(F(iy) * 57) + F(ix));
  const c = smooth ? smoothCell : stripedCell;
  if (n !== c.n) {
    c.h0 = hash(F(n + 0)); c.h1 = hash(F(n + 1));
    c.h57 = hash(F(n + 57)); c.h58 = hash(F(n + 58));
    c.n = n;
  }
  return blend(blend(c.h0, c.h1, u), blend(c.h57, c.h58, u), v);
}

export const carveValueNoise2D = (x: number, y: number) => valueNoise(x, y, false);
export const carveValueNoiseSmooth2D = (x: number, y: number) => valueNoise(x, y, true);

function carve(noise: number, density: number) {
  const fraction = F(F(density - F(.85)) / F(.1));
  return blend(density, F(noise * density), fraction);
}
const amplitude = (value: number) => F(F(value * F(.05)) + F(.05));

export function carveDensity(x: number, y: number, density: number) {
  x = F(x);
  y = F(y);
  const a = amplitude(carveValueNoise2D(F(x * F(.025)), F(y * F(.025))));
  const sx = F(a * F(F(x * .5) * F(.02))), sy = F(F(F(y * .5) * F(.02)) * a);
  return carve(carveSimplex2D(sx, sy), density);
}

export function carveDensityType3(x: number, y: number, density: number) {
  const a = amplitude(carveValueNoiseSmooth2D(F(x * .02), F(y * .021)));
  const sx = Math.cos(x / 1024) * 1024 * .5 * F(.06) * a;
  const sy = Math.sin(y / 1024) * 1024 * .5 * F(.06) * a;
  return carve(ComputeMagicValueFromDoubles(sx, sy), density);
}
