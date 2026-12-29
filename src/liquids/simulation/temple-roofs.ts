import type { LiveLiquidInput } from '../live-source';
import type { MaskBounds } from '../mask-index';
import type { StaticTerrainMask } from '../../telescope/static-terrain-mask';
import type { TerrainScene } from '../../telescope/terrain-scenes';
import { sceneMaterialAt } from '../../telescope/scene-material-grid';
import { templeMaskPlacements } from '../../telescope/temple-mask-placements';
import { FILL_BIOME_MATERIALS } from 'noita-telescope-full-pixels/generator_config.js';
import { holyMountains } from '../static-sources.json';
import { basinPlacements, capturedBasin, EMPTY_BASIN as EMPTY } from '../basin-placements';
import { FIXED_BOUNDARY, STATIC_AIR } from './boundary';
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

const BASIN_ROWS = 121; // Upper bowl through its closed brick floor. The separate cup starts at 215.

/** Only adopt the active seed's stamp after its background layer attached.
 * A legacy capture still needs its matching collision template. */
export function templeBasins(input: LiveLiquidInput) {
  const { offsetY, surfaceAudit } = holyMountains;
  const placements = input.liveBasins ?? basinPlacements(input.captured ?? []);
  if (!placements.size) return;
  const cleared: TerrainScene[] = [];
  if (input.liveBasins) for (const room of placements.values()) {
    if (room?.key === EMPTY && capturedBasin(room) !== EMPTY) cleared.push(room);
  }
  const templates = new Map<string, Promise<{ cells: Uint16Array; wet?: Uint8Array } | undefined>>();
  return {
    staticRows: BASIN_ROWS + offsetY,
    clearCapture(bounds: MaskBounds, pixels: Uint8Array) {
      for (const room of cleared) {
        const left = Math.max(room.x - bounds.x, 0);
        const right = Math.min(room.x + room.width - bounds.x, bounds.width);
        if (right <= left) continue;
        const end = Math.min(room.y + BASIN_ROWS - bounds.y, bounds.height);
        for (let y = Math.max(room.y - bounds.y, 0); y < end; y++)
          pixels.fill(0, y * bounds.width + left, y * bounds.width + right);
      }
    },
    below(bounds: MaskBounds) {
      return !!placements.get(Math.floor(bounds.x / 512) * 512 + ',' + (bounds.y + offsetY));
    },
    read(mask: StaticTerrainMask) {
      if (mask.width !== 512 || mask.height !== 300) return;
      const room = placements.get(mask.x + ',' + mask.y);
      if (!room) return;
      const key = input.liveBasins ? room.key : capturedBasin(room);
      let pending = templates.get(key);
      if (!pending) {
        pending = input.loadScene(key).then(source => {
          const data = source?.imgElement;
          if (!source || source.width !== mask.width || source.height !== mask.height ||
              !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
              data.length !== source.width * source.height * 4) return;
          const material = sceneMaterialAt({ ...room, key, variantKey: undefined },
            { width: source.width, height: source.height, data });
          const cells = new Uint16Array(source.width * BASIN_ROWS);
          const wet = input.liveBasins && key !== EMPTY ? new Uint8Array(cells.length) : undefined;
          for (let p = 0; p < cells.length; p++) {
            const code = material(p), phase = movement[code + 1];
            if (wet && phase === 4) wet[p] = 255;
            if (phase === 2 || phase === 4) cells[p] = FIXED_BOUNDARY;
            else if (code === 0) cells[p] = STATIC_AIR;
            else if (key === EMPTY) {
              const i = p * 4, rgb = data[i] << 16 | data[i + 1] << 8 | data[i + 2];
              // The portal and retired torch markers have no collision.
              // An active wet stamp can also cut away terrain where the
              // empty capture has no write. Only inside that stamp's
              // actual bits and the audited surface overlap is this air.
              // The packed scene can discard the opaque black no-write
              // alpha. The caller checks the active stamp bit per pixel.
              if (rgb === 0xbf26a6 || rgb === 0x6b26a6 || (rgb === 0 &&
                  p >= surfaceAudit.sourcePartialSurface.localY * 512 && p < -offsetY * 512)) cells[p] = STATIC_AIR;
            }
          }
          return { cells, wet };
        }).catch(() => undefined);
        templates.set(key, pending);
      }
      return pending;
    },
  };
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
