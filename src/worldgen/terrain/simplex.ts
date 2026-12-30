/**
 * Adapted from noita-telescope-vm/js/engine_resolve/simplex_noise.js and carve_noise.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { EDGE_NOISE, EDGE_SIGNS } from '../edge-permutation.ts';

const F = Math.fround;
const skew = (Math.sqrt(3) - 1) / 2, unskew = (3 - Math.sqrt(3)) / 6;
const perm = new Uint8Array(512), gx = new Int8Array(512), gy = new Int8Array(512);
for (let i = 0; i < 512; i++) {
  const value = EDGE_NOISE[i & 255], offset = (value % 12) * 4;
  perm[i] = value;
  gx[i] = EDGE_SIGNS[offset];
  gy[i] = EDGE_SIGNS[offset + 1];
}

function edgeCorner(x: number, y: number, i: number, j: number) {
  const t = .5 - x * x - y * y;
  if (!(t >= 0)) return 0;
  const k = perm[j] + i;
  // Multiplication order matters for double-precision noise near a threshold.
  return (gy[k] * y + gx[k] * x) * t * t * t * t;
}

/** Signed lattice coordinates must stay negative until the final table
 * lookup. The biome generator has a separate unsigned noise convention. */
export function ComputeMagicValueFromDoubles(x: number, y: number) {
  const shift = (x + y) * skew;
  const i = Math.floor(shift + x), j = Math.floor(shift + y);
  const delta = (j + i) * unskew, a = x - (i - delta), b = y - (j - delta);
  const dx = a > b ? 1 : 0, dy = 1 - dx, u = i & 255, v = j & 255;
  const n0 = edgeCorner(a, b, u, v);
  const n1 = edgeCorner(a - dx + unskew, b - dy + unskew, u + dx, v + dy);
  const n2 = edgeCorner(a - 1 + unskew * 2, b - 1 + unskew * 2, u + 1, v + 1);
  return (n1 + n0 + n2) * 70;
}

// The game's float32 simplex floors exact nonpositive integers one cell lower.
const skewFloor = (v: number) => v > 0 ? Math.trunc(v) : Math.trunc(v) - 1;
const skew32 = F(0.3660253882408142), unskew32 = F(0.21132487058639526);
function corner32(x: number, y: number, i: number, j: number) {
  const t = F(F(.5 - F(x * x)) - F(y * y));
  if (t < 0) return 0;
  const t2 = F(t * t), bits = perm[perm[j] + i] & 7;
  const a = bits < 4 ? x : y, b = bits < 4 ? y : x;
  const dot = F((bits & 1 ? -a : a) + F(b * (bits & 2 ? -2 : 2)));
  return F(dot * F(t2 * t2));
}

function simplex32(x: number, y: number, roundGrid: boolean) {
  const shift = F(F(x + y) * skew32);
  const i = skewFloor(F(x + shift)), j = skewFloor(F(shift + y));
  const delta = F(F(i + j) * unskew32);
  const a = F(x - F((roundGrid ? F(i) : i) - delta));
  const b = F(y - F((roundGrid ? F(j) : j) - delta));
  const dx = a > b ? 1 : 0, dy = 1 - dx, u = i & 255, v = j & 255;
  const n0 = corner32(a, b, u, v);
  const n1 = corner32(F(F(a - dx) + unskew32), F(F(b - dy) + unskew32), u + dx, v + dy);
  const n2 = corner32(F(F(a - 1) + unskew32 * 2), F(F(b - 1) + unskew32 * 2), u + 1, v + 1);
  return F(F(F(n1 + n0) + n2) * 40);
}

export const SimplexNoise1234 = (x: number, y: number) => simplex32(F(x), F(y), false);
export const carveSimplex2D = (x: number, y: number) => simplex32(x, y, true);
