/**
 * Adapted from noita-telescope-vm/js/engine_resolve/material_field.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { buildEngineLattice, type LatticeLayer, type GeneratorColors } from './material-lattice';
import { resolveCellFull } from './chunk-wobble';
import { CoverGrid, DEFAULT_PARAMS, newWangHit, resolvePixel, setTopo2WorldOffX } from './wang-lookup';
import { K0, resolveTopo0Pixel, surfaceNoisePhase, topo0Config, type SurfaceOptions } from './surface-material';
import { selectComponentForCell } from './material-bands';
import { ENGINE_BY_COLOR, engineBiomeForColor } from './engine-biomes';

export const MATERIAL_UNRESOLVED = -1;
const height = 48;
const parameters = (WANG_PARAMS_BY_ID as number[][]).map(([scale, threshold, type]) => ({ scale, threshold, type }));
const params = (id: number) => parameters[id] ?? DEFAULT_PARAMS;
const hasNoise = (color: number) => ENGINE_BY_COLOR.get(color)?.noiseBiomeEdges !== false;

export function createMaterialField(layers: readonly LatticeLayer[], map: { pixels: ArrayLike<number> },
  config: GeneratorColors, width: number, worldSeed: number,
  opts: { lattice?: ReturnType<typeof buildEngineLattice> } = {}) {
  const lattice = opts.lattice ?? buildEngineLattice(layers, config, width, height);
  const grid = new CoverGrid(lattice.GW, lattice.GH, lattice.cov, lattice.mat);
  const phase = surfaceNoisePhase(worldSeed), center = width * 256;
  const biomes = {
    w: width,
    colorAt: (x: number, y: number) => map.pixels[y * width + x] & 0xffffff,
  };
  const hit = newWangHit(), cell = {};
  const surface: SurfaceOptions = { worldSeed, subX: 0, physCfg: null, leftCfg: null };
  setTopo2WorldOffX(center);

  function materialAt(x: number, y: number) {
    const resolved = resolveCellFull(biomes, x, y, hasNoise, cell);
    const biome = ENGINE_BY_COLOR.get(resolved.color);
    if (!biome?.supported) return MATERIAL_UNRESOLVED;
    if (biome.topo === 2) {
      // resolveCellFull already wraps the column and clamps the row.
      if (!lattice.chunkCovered[resolved.cy * width + resolved.cx]) return MATERIAL_UNRESOLVED;
      resolvePixel(grid, x, y, params, hit);
      if (hit.status === 1) return 0;
      if (hit.status === 2) return hit.mat;
      const id = selectComponentForCell(biome, x, y, hit.density);
      return id < 0 ? 0 : id;
    }
    // The surface uses the truncated center of the physical pixel. For
    // negative coordinates this differs from the biome wobble lookup.
    if (y + .5 <= K0.SURFACE_BLEND_Y) {
      const sx = Math.trunc(x + center + .5);
      const column = (sx >> 9) % width, cx = column < 0 ? column + width : column;
      const cy = Math.min(height - 1, Math.max(0, Math.trunc(y + 7168 + .5) >> 9));
      const subX = surface.subX = sx & 511;
      surface.physCfg = topo0Config(engineBiomeForColor(biomes.colorAt(cx, cy)));
      surface.leftCfg = subX < 42 ? topo0Config(engineBiomeForColor(biomes.colorAt(cx ? cx - 1 : width - 1, cy))) : null;
    }
    const id = resolveTopo0Pixel(biome, topo0Config(biome), phase, x, y, surface);
    return id < 0 ? 0 : id;
  }
  return { materialAt, lattice, phase };
}

type MaterialField = Pick<ReturnType<typeof createMaterialField>, 'materialAt'>;
export function resolveMaterialRect(field: MaterialField, x: number, y: number, width: number, height: number,
  out?: Int16Array | null) {
  out ??= new Int16Array(width * height);
  for (let row = 0; row < height; row++) {
    const offset = row * width;
    for (let col = 0; col < width; col++) out[offset + col] = field.materialAt(x + col, y + row);
  }
  return out;
}
