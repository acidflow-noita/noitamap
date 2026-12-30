import type { StaticTerrainMask } from '../telescope/static-terrain-mask';
import { MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { initMaterialAtlas } from '../telescope/terrain-material-atlas';
import { terrainMaterialColors } from '../telescope/terrain-material-colors';
import { writeRGBA } from '../telescope/terrain-scenes';
import { STATIC_AIR } from './simulation/boundary';
import type { EntrancePatch } from './simulation/entrance-gravity';

export interface EntrancePixels {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  mask: StaticTerrainMask;
  wetBits: Uint8Array;
}

const CELL_INDEX = 0x3fffff;
const WATER = MATERIAL_NAMES_BY_ID.indexOf('water') + 1;
const SNOW = MATERIAL_NAMES_BY_ID.indexOf('snow') + 1;

export async function entrancePixels(patches: readonly EntrancePatch[]): Promise<EntrancePixels[]> {
  if (!patches.some(p => p.edits.length)) return [];
  const atlas = await initMaterialAtlas().catch(() => null);
  if (!atlas) return []; // Never clear the source if its replacement is unavailable.
  const color = terrainMaterialColors(atlas);
  const result: EntrancePixels[] = [];
  for (const patch of patches) {
    const { edits, before, width: stride } = patch;
    if (!edits.length || before.length !== edits.length) continue;

    // One tight rectangle per room, including cells vacated by the solver.
    let left = stride, top = patch.height, right = -1, bottom = -1;
    for (let i = 0; i < edits.length; i++) {
      const index = edits[i] & CELL_INDEX, col = index % stride, row = (index / stride) | 0;
      const after = edits[i] >>> 22;
      if (row >= patch.height || (after !== 1 && after !== WATER && after !== SNOW))
        throw new Error('Invalid entrance material cell');
      left = Math.min(left, col);
      right = Math.max(right, col);
      top = Math.min(top, row);
      bottom = Math.max(bottom, row);
    }
    const x = patch.x + left, y = patch.y + top, width = right - left + 1, height = bottom - top + 1;
    const pixels = new Uint8ClampedArray(width * height * 4);
    const airBits = new Uint8Array(Math.ceil(width * height / 8));
    const wetBits = new Uint8Array(airBits.length);
    for (let i = 0; i < edits.length; i++) {
      const index = edits[i] & CELL_INDEX, after = edits[i] >>> 22;
      const col = index % stride - left, row = ((index / stride) | 0) - top;
      const dst = row * width + col;
      // Authored air already exposes the altar. Keep the original material
      // alpha so water deposited over its ring still shows the ring through it.
      if (before[i] !== STATIC_AIR) airBits[dst >> 3] |= 1 << (dst & 7);
      if (after === WATER) wetBits[dst >> 3] |= 1 << (dst & 7);
      if (after > 1) writeRGBA(pixels, dst * 4, color(after - 1, x + col, y + row));
    }
    const mask = { x, y, width, height, bits: new Uint8Array(airBits.length), airBits };
    result.push({ x, y, width, height, pixels, mask, wetBits });
  }
  return result;
}
