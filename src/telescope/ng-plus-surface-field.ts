import { NG_PLUS_SURFACE_TOP } from './ng-plus-surface-layout';
import { WORLD_TOP } from './terrain-metadata';
import { createMaterialField } from 'noita-telescope-full-pixels/engine_resolve/material_field.js';
import { computeMaterialNoiseDensity, engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import type { NGPlusSurfaceLandmarkMask } from './ng-plus-surface-landmarks';

/** The terrain baker and falling precipitation sample the same replaced Hills cells. */
export function ngPlusSurfaceField(seed: number, pixels: Uint32Array, cells: Uint16Array,
  landmarks: NGPlusSurfaceLandmarkMask[]) {
  const mapWidth = pixels.length / 48;
  const changed = new Uint8Array(pixels.length);
  for (const index of cells) changed[index] = 1;
  const cellAt = (x: number, y: number) => {
    const col = Math.floor(x / 512) + mapWidth / 2;
    const row = Math.floor((y - WORLD_TOP) / 512);
    return row * mapWidth + ((col % mapWidth) + mapWidth) % mapWidth;
  };
  const owns = (x: number, y: number) => y >= NG_PLUS_SURFACE_TOP && changed[cellAt(x, y)] === 1;
  const biomeData = { pixels };
  // All three replacements use procedural surface topology. Supply an empty
  // Wang lattice so sampling a boundary never allocates a world-sized grid.
  const lattice = { GW: 0, GH: 0, cov: new Float32Array(), mat: new Uint16Array(),
    chunkCovered: new Uint8Array(pixels.length) };
  const field = createMaterialField([], biomeData, {}, mapWidth, seed, { lattice });
  const banks = landmarks.filter(mask => mask.densityBits);
  const surfaceMaterialAt = (x: number, y: number) => {
    for (const mask of banks) {
      const px = x - mask.x, py = y - mask.y;
      if (px < 0 || py < 0 || px >= mask.width || py >= mask.height) continue;
      const bit = py * mask.width + px;
      if (mask.densityBits![bit >> 3] & (1 << (bit & 7))) {
        // Gray scene pixels force density 1; the chosen surface biome supplies
        // the material. This retains the authored bank even in procedural air.
        const biome = engineBiomeForColor(pixels[cellAt(x, y)] & 0xffffff);
        return Math.max(0, selectComponentForCell(biome, x, y, computeMaterialNoiseDensity(x, y, 1)));
      }
    }
    return field.materialAt(x, y);
  };
  return { owns, surfaceMaterialAt, mapWidth, biomeData };
}
