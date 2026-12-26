/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { BiomeFlags } from './biome-flags';
import { type BiomeLayout, getWorldSize } from './biome-layout';
import { ComputeMagicValueFromDoubles, edgeDirection, edgeMask } from './edge-noise';

type Bands = Omit<BiomeLayout, 'orbs'>;
const mask = 0xffffff;

function wrap(cell: number, size: number) {
  const x = cell % size;
  return x < 0 ? x + size : x === 0 ? 0 : x;
}

function limit(y: number) {
  return y < 0 ? 0 : y > 47 ? 47 : y;
}

function sceneCell(value: number, center: number, size: number) {
  if ((value | 0) === value) return wrap((value >> 9) + center, size);
  // The modulo before flooring is observable for fractional seam probes.
  const width = size * 512;
  return Math.floor((((value + center * 512) % width + width) % width) / 512);
}

// Match the first different neighbor in left, top, right, bottom, diagonal
// order. The top-right corner is the only case where Y takes precedence.
function neighbor(grid: Uint32Array, width: number, x: number, y: number,
  dx: number, dy: number, color: number, bounded: boolean) {
  const nx = wrap(x + dx, width), ny = limit(y + dy);
  const horizontal = y * width + nx, vertical = ny * width + x;
  const h = dx && (!bounded || horizontal < grid.length) ? grid[horizontal] & mask : color;
  const v = dy && (!bounded || vertical < grid.length) ? grid[vertical] & mask : color;
  if (dx > 0 && dy < 0 && v !== color) return v;
  if (h !== color) return h;
  if (v !== color) return v;
  const diagonal = ny * width + nx;
  return dx && dy && (!bounded || diagonal < grid.length) ? grid[diagonal] & mask : color;
}

export function createBiomeLookup(full: boolean, names: Record<number, string>, flags: BiomeFlags) {
  function bandBiomeMap(map: Bands, y: number) {
    if (y < -7168) return map.heavenPixels;
    // The classic edition still assigns the boundary pixel to the main map.
    if (y > 17408 || full && y === 17408) return map.hellPixels;
    return map.pixels;
  }

  // Scene bounds wrap both axes before applying a possible one-cell offset.
  // Edge-case metadata reports the proposed displacement even when a
  // neighbor disallows the move. Plain, unshifted lookups need no probes.
  function getBiomeAtWorldCoordinates(map: Bands, x: number, y: number, ng = false, mode = 'normal', noise = false) {
    const grid = bandBiomeMap(map, y), width = getWorldSize(ng, mode);
    const cx = sceneCell(x, width / 2, width), cy = sceneCell(y, 14, 48);
    const base = grid[cy * width + cx] & mask;
    let px = cx, py = cy, color = base, shifted = false;
    if (noise) {
      const dx = edgeDirection(x), dy = edgeDirection(y);
      if (dx || dy) {
        const moved = edgeMask(x, y, width, true);
        const tx = (moved >> 1) * dx, ty = (moved & 1) * dy;
        shifted = tx !== 0 || ty !== 0;
        if (shifted && flags.get(base)?.noise_biome_edges !== 0) {
          const nextX = wrap(cx + tx, width), nextY = limit(cy + ty);
          const next = grid[nextY * width + nextX] & mask;
          const adjacent = neighbor(grid, width, cx, cy, dx, dy, base, true);
          if (base !== adjacent && flags.get(adjacent)?.noise_biome_edges !== 0 && flags.get(next)?.noise_biome_edges !== 0) {
            px = nextX;
            py = nextY;
            color = next;
          }
        }
      }
    }
    return { biome: names[color] || null, origBiome: names[base] || null, colorInt: color,
      pos: { x: px, y: py }, originalPos: { x: cx, y: cy }, mightBeEdgeCase: shifted };
  }

  // The Wang spawn gate clamps the vertical row. It truncates the displaced
  // coordinate toward zero, unlike the floor used by scene bounds.
  function getResolvedBiome(map: Bands, x: number, y: number, ng = false, mode = 'normal') {
    const grid = bandBiomeMap(map, y), width = getWorldSize(ng, mode);
    const sx = x + width * 256, sy = y + 7168;
    const ix = Math.floor(sx), iy = Math.floor(sy);
    const cx = wrap(ix >> 9, width), cy = limit(iy >> 9);
    const base = grid[cy * width + cx] & mask;
    const tx = ix & 511, ty = iy & 511;
    let px = cx, py = cy, color = base;
    if (tx < 42 || tx > 470 || ty < 42 || ty > 470) {
      const entry = flags.get(base);
      if (entry?.noise_biome_edges !== 0 && !entry?.fat_biome_edges) {
        const dx = tx < 42 ? -1 : tx > 470 ? 1 : 0, dy = ty < 42 ? -1 : ty > 470 ? 1 : 0;
        const adjacent = neighbor(grid, width, cx, cy, dx, dy, base, false);
        if (adjacent !== base && flags.get(adjacent)?.noise_biome_edges !== 0) {
          const noise = ComputeMagicValueFromDoubles(sx * 0.05, sy * 0.05) * 11;
          const nextX = wrap((Math.sin(sy * 0.005) * 30 + noise + sx) >> 9, width);
          const nextY = limit((Math.cos(sx * 0.005) * 30 + noise + sy) >> 9);
          const next = grid[nextY * width + nextX] & mask;
          if (flags.get(next)?.noise_biome_edges !== 0) {
            px = nextX;
            py = nextY;
            color = next;
          }
        }
      }
    }
    return { biome: names[color] || null, origBiome: names[base] || null, colorInt: color,
      pos: { x: px, y: py }, originalPos: { x: cx, y: cy } };
  }

  return { getBiomeAtWorldCoordinates, getResolvedBiome, bandBiomeMap };
}
