/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import { getWorldSize } from './biome-layout';
import { EDGE_NOISE, EDGE_SIGNS } from './edge-permutation';

export { EDGE_NOISE, EDGE_SIGNS };

const skew = (Math.sqrt(3) - 1) / 2, unskew = (3 - Math.sqrt(3)) / 6;
const gradients = /* @__PURE__ */ Uint8Array.from(EDGE_NOISE, index => (index % 12) * 4);

function corner(column: number, row: number, x: number, y: number) {
  const weight = 0.5 - x * x - y * y;
  if (!(weight >= 0)) return 0;
  const i = gradients[(column + EDGE_NOISE[row & 255]) & 255];
  const dot = EDGE_SIGNS[i + 1] * y + EDGE_SIGNS[i] * x;
  return dot * weight * weight * weight * weight;
}

// This lookup is specific to spawn and scene edges. Its unsigned conversion
// differs from the signed terrain simplex for negative transformed inputs.
function cell(value: number) {
  const truncated = value >>> 0;
  return value < truncated ? truncated - 1 : truncated;
}

export function ComputeMagicValueFromDoubles(x: number, y: number) {
  const shift = (x + y) * skew;
  const column = cell(shift + x), row = cell(shift + y);
  const back = (row + column) * unskew;
  const dx = x - (column - back), dy = y - (row - back);
  const ox = dy < dx ? 1 : 0, oy = dx <= dy ? 1 : 0;
  const a = corner(column, row, dx, dy);
  const b = corner(column + ox, row + oy, dx - ox + unskew, dy - oy + unskew);
  const c = corner(column + 1, row + 1, dx - 1 + 2 * unskew, dy - 1 + 2 * unskew);
  return (b + a + c) * 70;
}

function parity(x: number, y: number) {
  // Each world width is even, including the older 70-column lookup.
  return (x & 1) * 2 + (y & 1);
}

function sample(x: number, y: number, detail: boolean) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const tx = ix & 511, ty = iy & 511;
  if (tx >= 42 && tx <= 470 && ty >= 42 && ty <= 470) {
    return parity(ix >> 9, Math.max(0, Math.min(47, iy >> 9)));
  }
  const noise = detail ? ComputeMagicValueFromDoubles(x * 0.05, y * 0.05) * 11 : 0;
  const px = Math.sin(y * 0.005) * 30 + noise;
  const py = Math.cos(x * 0.005) * 30 + noise;
  return parity(Math.floor(px + x) >> 9, Math.floor(py + y) >> 9);
}

export function GetTrueChunkPosIdAt(x: number, y: number, ng = false, detail = true, mode = 'normal') {
  return sample(x + getWorldSize(ng, mode) * 256, y + 7168, detail);
}

export function edgeDirection(value: number) {
  const offset = (value | 0) === value ? value & 511 : ((value % 512) + 512) % 512;
  return offset < 42 ? -1 : offset > 470 ? 1 : 0;
}

export function edgeMask(x: number, y: number, width: number, detail: boolean) {
  const sx = x + width * 256, sy = y + 7168;
  return sample(sx, sy, detail) ^ parity(Math.floor(sx / 512), Math.floor(sy / 512));
}

export function GetBiomeOffset(x: number, y: number, ng = false, detail = true, mode = 'normal') {
  const mask = edgeMask(x, y, getWorldSize(ng, mode), detail);
  return { x: (mask >> 1) * edgeDirection(x), y: (mask & 1) * edgeDirection(y) };
}
