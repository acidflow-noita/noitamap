/**
 * Adapted from noita-telescope-vm/js/engine_resolve/band_select.js and lattice_builder.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { BIOME_ENGINE } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';

export interface RareBand {
  sx: number; sy: number; ox: number; oy: number;
  perlin: boolean; polka: boolean; boxed: boolean;
  plo: number; phi: number; prob: number; rmin: number; rmax: number;
}
export interface MaterialBand {
  mat: number; min: number; max: number;
  limY?: readonly number[] | null;
  addP?: readonly number[] | null;
  rare?: RareBand | null;
}
export interface SurfaceSettings {
  edge: number; startY: number; endY: number;
  freq: number; low: number; high: number; slopeStartX: number; slopeDelta: number;
  multGradient: number; multPerlin: number; insideAddValue: number;
  insideScaleX: number; insideScaleY: number; insideOffX: number; insideOffY: number;
  insideFBM: boolean; insideSquared: boolean; insideClamped: boolean; insideScaled: boolean;
  insideScaleMin: number; insideScaleMax: number; insideNoiseType: number; noiseType: number;
  modKind: string; modValue: number; gridKey: string | null;
}
export interface EngineBiome {
  color: number; topo: number; supported: boolean; paintsNothing: boolean;
  noiseBiomeEdges: boolean; setMin: number; setMax: number;
  bands: readonly MaterialBand[];
  t0: SurfaceSettings;
}

// All renderer paths use the same corrected 24-bit biome table.
export const ENGINE_BY_COLOR = new Map<number, EngineBiome>();
for (const biome of BIOME_ENGINE as EngineBiome[]) ENGINE_BY_COLOR.set(biome.color, biome);

export function engineBiomeForColor(color: number) {
  return ENGINE_BY_COLOR.get(color & 0xffffff) ?? null;
}
