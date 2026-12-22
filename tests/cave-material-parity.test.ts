import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { createWorldMaterialSampler } from '../src/telescope/world-material-sampler';

// These are material IDs from Noita with physics paused. The grid replay
// tests alone cannot catch an incorrect conversion from grid to world pixels.
const fixtures = resolve(import.meta.dirname, '../lib/noita-telescope-vm/test/fixtures/regression');
const seed = 786433191;
let materialAt: ReturnType<typeof createWorldMaterialSampler>;

beforeAll(async () => {
  const { W, layers, biomeData } = await generate({ seed, ngPlus: 0 });
  materialAt = createWorldMaterialSampler({ seed, worldSize: W, tileLayers: layers, biomeData });
});

it.each([
  'hills_bands_materials', 'coal_bands_materials',
  'winter_maze_materials', 'winter_east_caves_materials',
  'winter_surface_line_materials', 'winter_surface_pw2_air',
])('reproduces the captured materials in %s', name => {
  const fixture = JSON.parse(readFileSync(resolve(fixtures, name + '.json'), 'utf8'));
  expect(fixture).toMatchObject({ seed, ngPlus: 0, expected: { format: 'matpal16' } });
  const { x, y, w, h } = fixture.world;
  const bytes = readFileSync(resolve(fixtures, fixture.expected.file));
  expect(bytes.byteLength).toBe(w * h * 2);
  const palette = fixture.expected.palette.map((material: string) =>
    material === 'air' ? 0 : MATERIAL_NAMES_BY_ID.indexOf(material));
  expect(Math.min(...palette)).toBeGreaterThanOrEqual(0);
  for (let i = 0; i < w * h; i++) {
    const wx = x + i % w, wy = y + Math.floor(i / w);
    const expected = palette[bytes.readUInt16LE(2 * i)];
    const actual = materialAt(wx, wy);
    if (actual !== expected) {
      throw Error(`At (${wx},${wy}) expected material ${expected}, got ${actual}`);
    }
  }
});
