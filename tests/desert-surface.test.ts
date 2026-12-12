import { beforeAll, expect, it } from 'vitest';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { createWorldMaterialSampler } from '../src/telescope/world-material-sampler';

// Noita dev, Regular NG0, 2026-12-12. On the first streamed frame (11),
// Raytrace(x + 0.5, 36, x + 0.5, 66) reported these Y values in both
// callbacks. The game returns the last open pixel before the surface.
// With DEBUG_PAUSE_GRID_UPDATE and DEBUG_PAUSE_BOX2D set to 1 this profile
// persisted through frame 131. In normal play it had changed by frame 12.
const seed = 786433191;
const firstX = 5324;
const rayY = [48, 48, 47, 47, 47, 47, 49, 51, 53, 54, 54, 55, 55, 56];
let sample: ReturnType<typeof createWorldMaterialSampler>;

beforeAll(async () => {
  const { W, layers, biomeData } = await generate({ seed, ngPlus: 0 });
  sample = createWorldMaterialSampler({ seed, worldSize: W, tileLayers: layers, biomeData });
});

it('matches all first-frame desert ray heights at the cactus before the sand moves', () => {
  const hits = rayY.map((_, column) => {
    for (let y = 36; y <= 66; y++) {
      const material = sample(firstX + column, y);
      if (material < 0) throw new Error(`Unresolved desert cell at ${firstX + column},${y}`);
      if (material !== 0) return y - 1;
    }
  });
  expect(hits).toEqual(rayY);
});

it('matches all 55 independent one-cell sand checks with grid and rigid-body updates paused', () => {
  // Noita MaterialAreaCheckerComponent, both materials sand_surface,
  // area_aabb min = max = (0,0). Success and failure messages agree on
  // every sampled frame 12–28. A zero says only that the cell is not sand.
  const sand = MATERIAL_NAMES_BY_ID.indexOf('sand_surface');
  expect(sand).toBeGreaterThan(0);
  function row(x: number, y: number, length: number) {
    return Array.from({ length }, (_, dx) => {
      const material = sample(x + dx, y);
      if (material < 0) throw new Error(`Unresolved desert cell at ${x + dx},${y}`);
      return material === sand ? '1' : '0';
    }).join('');
  }
  expect(Array.from({ length: 7 }, (_, dy) => row(5328, 48 + dy, 7))).toEqual([
    '1100000',
    '1100000',
    '1110000',
    '1110000',
    '1111000',
    '1111000',
    '1111100',
  ]);
  expect(row(5320, 38, 1)).toBe('0');
  expect(row(5329, 59, 1)).toBe('1');
  expect([47, 48, 49, 50].map(y => row(5324, y, 1)).join('')).toBe('0011');
});
