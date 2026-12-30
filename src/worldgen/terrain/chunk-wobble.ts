/**
 * Adapted from noita-telescope-vm/js/engine_resolve/chunk_wobble.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { ComputeMagicValueFromDoubles } from './simplex.ts';

type BiomeMap = { w: number; colorAt(x: number, y: number): number };
type Cell = { cx: number; cy: number; origColor: number; color: number };

function column(x: number, width: number) {
  if (x >= 0) return x < width ? x : x % width;
  const result = x % width;
  return result < 0 ? result + width : 0;
}
const row = (y: number) => y < 0 ? 0 : y > 47 ? 47 : y;
export const cellColorAt = (map: BiomeMap, x: number, y: number) => map.colorAt(column(x, map.w), row(y));

/** The biome map uses its full 512-pixel grid pitch even when parallel
 * world content drifts by eight pixels per repeat in NG+ and Nightmare. */
export function resolveCellFull(map: BiomeMap, wx: number, wy: number,
  hasEdgeNoise: (color: number) => boolean, out: Partial<Cell> = {}): Cell {
  const cell = out as Cell, sx = wx + map.w * 256, sy = wy + 7168;
  const x = Math.trunc(sx), y = Math.trunc(sy), cx = x >> 9, cy = y >> 9;
  const col = column(cx, map.w), line = row(cy);
  const color = map.colorAt(col, line);
  cell.origColor = cell.color = color;
  cell.cx = col;
  cell.cy = line;
  const px = x & 511, py = y & 511;
  if (!hasEdgeNoise(color) || (px >= 42 && px <= 470 && py >= 42 && py <= 470)) return cell;

  // Probe left, top, right, bottom and the matching diagonal. The first
  // different color controls eligibility, including a disabled candidate.
  const dx = px < 42 ? -1 : px > 470 ? 1 : 0, dy = py < 42 ? -1 : py > 470 ? 1 : 0;
  const nextX = dx ? column(cx + dx, map.w) : col, nextY = dy ? row(cy + dy) : line;
  let neighbor = color;
  if (dx < 0) neighbor = map.colorAt(nextX, line);
  if (neighbor === color && dy < 0) neighbor = map.colorAt(col, nextY);
  if (neighbor === color && dx > 0) neighbor = map.colorAt(nextX, line);
  if (neighbor === color && dy > 0) neighbor = map.colorAt(col, nextY);
  if (neighbor === color && dx && dy) neighbor = map.colorAt(nextX, nextY);
  if (neighbor === color || !hasEdgeNoise(neighbor)) return cell;
  const noise = ComputeMagicValueFromDoubles(sx * .05, sy * .05) * 11;
  const dxWorld = Math.sin(sy * .005) * 30 + noise;
  const dyWorld = Math.cos(sx * .005) * 30 + noise;
  const x2 = column(Math.trunc(dxWorld + sx) >> 9, map.w);
  const y2 = row(Math.trunc(dyWorld + sy) >> 9);
  const resolved = map.colorAt(x2, y2);
  if (hasEdgeNoise(resolved)) {
    cell.color = resolved;
    cell.cx = x2;
    cell.cy = y2;
  }
  return cell;
}
