import type { LiveLiquidInput } from '../live-source';
import type { MaskBounds } from '../mask-index';
import type { StaticTerrainMask } from '../../telescope/static-terrain-mask';
import type { TerrainScene } from '../../telescope/terrain-scenes';
import { sceneMaterialAt } from '../../telescope/scene-material-grid';
import { templeMaskPlacements } from '../../telescope/temple-mask-placements';
import { FILL_BIOME_MATERIALS } from 'noita-telescope-full-pixels/generator_config.js';
import { FIXED_BOUNDARY } from './boundary';
import movement from '../../telescope/material-movement.json';

// A protected bit alone can be a portal, water or forced air. Require
// a unique room placement and its actual (possibly substituted) material.
function solidRows(input: LiveLiquidInput, rooms: TerrainScene[], count: number) {
  const rows = new Map<string, Promise<Uint8Array | undefined>>();
  return (mask: StaticTerrainMask, start: number) => {
    const matches = rooms.filter(s => s.x === mask.x && s.y === mask.y &&
      s.width === mask.width && s.height === mask.height);
    if (matches.length !== 1 || start < 0 || start >= mask.height) return;
    const scene = matches[0];
    const key = scene.key + '|' + (scene.variantKey ?? '') + '|' + start;
    let pending = rows.get(key);
    if (!pending) {
      pending = input.loadScene(scene.key).then(source => {
        const data = source?.imgElement;
        if (!source || source.width !== scene.width || source.height !== scene.height ||
            !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
            data.length !== source.width * source.height * 4) return;
        const material = sceneMaterialAt(scene, { width: source.width, height: source.height, data });
        const solid = new Uint8Array(source.width * Math.min(count, source.height - start));
        for (let p = 0; p < solid.length; p++) {
          const id = material(start * source.width + p);
          if (id > 0 && movement[id + 1] === 2) solid[p] = 1;
        }
        return solid;
      }).catch(() => undefined);
      rows.set(key, pending);
    }
    return pending;
  };
}

// The live mask can sample the whole 40-cell overlap above the biome
// edge. The baker still requests only the original top row.
export function templeRoofs(input: LiveLiquidInput, count = 1) {
  const roofs = input.captured?.filter(s => /^temple\/altar_top(?:_\w+)?$/.test(s.key)) ?? [];
  const read = solidRows(input, roofs, count);
  return (mask: StaticTerrainMask) => read(mask, 0);
}

/** A pool in the next biome can span both an altar and its adjoining
 * brick wall. Only identify solid support on the final static row. */
export function templeFloors(input: LiveLiquidInput, pixels: Uint32Array, width: number) {
  if (pixels.length !== width * 48) return;
  const rooms: TerrainScene[] = [];
  for (const scene of input.captured ?? []) {
    if (!/^temple\/altar(?:_left|_right(?:_snowcastle)?)?$/.test(scene.key)) continue;
    // Use the same Lua offsets and exit variants as the actual cutout.
    const [placed] = templeMaskPlacements([scene], pixels, width);
    if (placed !== scene) rooms.push({ ...scene, ...placed });
  }
  const read = solidRows(input, rooms, 1);
  return async (bounds: MaskBounds, cells: Uint16Array, chunk: number, masks: StaticTerrainMask[]) => {
    const offset = cells.length - bounds.width;
    if (FILL_BIOME_MATERIALS[pixels[chunk] & 0xffffff] === 'templebrick_static')
      cells.fill(FIXED_BOUNDARY, offset);
    if (!masks.length) return;
    const y = bounds.y + bounds.height - 1;
    const seen = new Uint8Array(bounds.width);
    for (const mask of masks) {
      const row = y - mask.y;
      if (row < 0 || row >= mask.height) continue;
      const material = await read(mask, row);
      const left = Math.max(bounds.x, mask.x), right = Math.min(bounds.x + bounds.width, mask.x + mask.width);
      for (let x = left; x < right; x++) {
        const p = row * mask.width + x - mask.x, bit = 1 << (p & 7);
        const air = (mask.airBits?.[p >> 3] ?? 0) & bit;
        if (!air && !(mask.bits[p >> 3] & bit)) continue;
        const local = x - bounds.x;
        cells[offset + local] = !seen[local] && !air && material?.[x - mask.x] ? FIXED_BOUNDARY : 0;
        seen[local] = 1;
      }
    }
  };
}
