/**
 * Adapted from noita-telescope-vm/js/engine_resolve/lattice_builder.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { applyTerrainLatticeMajority } from '../../telescope/terrain-lattice-majority';
import { copyMaterialChunk, materialRegion } from '../../telescope/material-region';
export { ENGINE_BY_COLOR } from './engine-biomes';

export type LatticeLayer = Parameters<typeof materialRegion>[0] & {
  biomeName: string; minX: number; minY: number;
  w?: number; h?: number;
  validChunks?: Iterable<string>;
  chunkBasePos?: { x: number; y: number };
};
export type GeneratorColors = Readonly<Record<string, { color?: number } | undefined>>;

export const COLOR_TO_ID = new Map<number, number>(WANG_COLOR_TO_ID);
export const SPAWN_BY_BIOME = new Map<number, Set<number>>();
export const ALL_SPAWN = new Set<number>();
for (const [color, entries] of SPAWN_COLORS_BY_BIOME as [number, number[]][]) {
  SPAWN_BY_BIOME.set(color, new Set(entries));
  for (const entry of entries) ALL_SPAWN.add(entry);
}

const F = Math.fround, INV255 = F(1 / 255);
const sample = (coordinate: number) => Math.trunc(coordinate * 512 / 10);

// Old kernels and offline renderers can still decode the original RGB map.
// Preserve the four header rows, single-precision grayscale and ordered vote.
function decodeRegion(layer: LatticeLayer, spawns: ReadonlySet<number>) {
  const { buffer, width, mapH } = layer, count = width * mapH;
  const cov = new Float32Array(count), mat = new Uint16Array(count);
  for (let i = 0, p = width * 12; i < count; i++, p += 3) {
    const green = buffer[p + 1], blue = buffer[p + 2];
    const rgb = buffer[p] << 16 | green << 8 | blue;
    if (!rgb) continue;
    const id = COLOR_TO_ID.get(rgb);
    if (id !== undefined) {
      mat[i] = id + 1;
      cov[i] = id === 0 ? -1 : 1;
    } else if (!spawns.has(rgb)) {
      const g = F(green * INV255), b = F(blue * INV255);
      cov[i] = F(F(F(g + b) + b) / 3);
    }
  }
  applyTerrainLatticeMajority(cov, mat, width, mapH);
  return { cov, mat, width, mapH };
}

export function claimedChunks(layer: LatticeLayer, width: number, height: number) {
  const claims: [number, number][] = [];
  if (layer.validChunks) {
    for (const key of layer.validChunks) {
      const comma = key.indexOf(',');
      const x = parseInt(key.slice(0, comma), 10), y = parseInt(key.slice(comma + 1), 10);
      if (x >= 0 && y >= 0 && x < width && y < height) claims.push([x, y]);
    }
    return claims;
  }
  const x0 = layer.chunkBasePos?.x ?? layer.minX, y0 = layer.chunkBasePos?.y ?? layer.minY;
  const right = Math.min(width, x0 + Math.max(1, Math.ceil(layer.w! / 512)));
  const bottom = Math.min(height, y0 + Math.max(1, Math.ceil(layer.h! / 512)));
  for (let y = Math.max(0, y0); y < bottom; y++)
    for (let x = Math.max(0, x0); x < right; x++) claims.push([x, y]);
  return claims;
}

export function buildEngineLattice(layers: readonly LatticeLayer[], config: GeneratorColors,
  width: number, height: number) {
  const GW = sample(width), GH = sample(height);
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH);
  const chunkCovered = new Uint8Array(width * height);
  for (const layer of layers) {
    if (!layer.buffer) continue;
    const claims = claimedChunks(layer, width, height);
    if (!claims.length) continue;
    const color = (config[layer.biomeName]?.color ?? 0) & 0xffffff;
    const spawns = SPAWN_BY_BIOME.get(color) ?? ALL_SPAWN;
    // Consume the borrowed Wasm views before calling another kernel entry.
    const source = materialRegion(layer, COLOR_TO_ID, spawns) ?? decodeRegion(layer, spawns);
    const ox = sample(layer.minX), oy = sample(layer.minY);
    for (const [x, y] of claims) {
      if (copyMaterialChunk(source, cov, mat, GW, GH, ox, oy, sample(x), sample(y), sample(x + 1), sample(y + 1)))
        chunkCovered[y * width + x] = 1;
    }
  }
  return { GW, GH, cov, mat, chunkCovered };
}
