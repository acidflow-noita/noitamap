import { expect, it, vi } from 'vitest';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { createMaterialField } from '../lib/noita-telescope-vm/js/engine_resolve/material_field.js';
import { createPlaneMaterialField, verticalMaterialSampler } from '../src/telescope/plane-material-field';
import { WORLD_HEIGHT } from '../src/telescope/terrain-policy';
import type { TileLayer } from '../src/telescope/telescope-adapter';
import { createWorldMaterialSampler } from '../src/telescope/world-material-sampler';

vi.mock('noita-telescope-full-pixels/generator_config.js', () => import('../lib/noita-telescope-vm/js/generator_config.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/lattice_builder.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/material_field.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/material_field.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/chunk_wobble.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/band_select.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/band_select.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/engine_data.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/engine_data.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/topo2_resolve.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js'));

function region(minX: number, colors: number[], explicitClaims: boolean) {
  const width = 155, mapH = 104, minY = 14;
  const buffer = new Uint8Array(width * (mapH + 4) * 3);
  for (let y = 0; y < mapH; y++) for (let x = 0; x < width; x++) {
    const rgb = colors[(x + 3 * y) % colors.length], i = ((y + 4) * width + x) * 3;
    buffer[i] = rgb >>> 16; buffer[i + 1] = rgb >>> 8; buffer[i + 2] = rgb;
  }
  return { biomeName: 'coalmine', buffer, width, mapH, minX, minY, w: 3 * 512, h: 2 * 512,
    validChunks: explicitClaims ? new Set([minX + ',14', (minX + 2) + ',14']) : undefined };
}

it("samples the same Wang row 24,570 pixels apart across vertical worlds", () => {
  const rows: number[] = [];
  const grid = { cval: () => 0, mval: (_x: number, y: number) => {
    rows.push(((y % 2457) + 2457) % 2457);
    return 0;
  } };
  const materialAt = verticalMaterialSampler(grid, () => GENERATOR_CONFIG.the_end.color & 0xffffff, 64);
  for (const y of [4100, 28670, -20470]) {
    rows.length = 0;
    materialAt(-200, y);
    expect(rows[0]).toBe(1127);
  }
});

it.each([8, 10])('samples the full Wang resolver across chunk and parallel-world boundaries on a %i-column map', worldSize => {
  const layers = [region(3, [0x000042, 0x103344, 0, 0x909090], false), region(4, [0xebcd01, 0, 0x36311e], true)];
  const biomeData = { pixels: new Uint32Array(worldSize * 48).fill(GENERATOR_CONFIG.coalmine.color) };
  biomeData.pixels.fill(0xff208080, 13 * worldSize, 14 * worldSize); // mountain surface above the Mines
  const seed = worldSize === 8 ? 786433191 : 453975114;
  const expected = createMaterialField(layers, biomeData, GENERATOR_CONFIG, worldSize, seed);
  const sample = createWorldMaterialSampler({ tileLayers: layers as unknown as TileLayer[], biomeData, worldSize, seed });
  const ids = new Set<number>();
  for (const pw of [-1, 0, 1]) for (const cx of [3, 4, 5, 6, 7]) {
    const origin = (pw * worldSize - worldSize / 2 + cx) * 512;
    for (const dx of [-3, 0, 1, 12, 60, 317, 508, 511]) for (const y of [-12, 0, 7, 47, 325, 510, 515]) {
      const id = sample(origin + dx, y);
      ids.add(id);
      expect(id, `pw ${pw}, x ${origin + dx}, y ${y}`).toBe(expected.materialAt(origin + dx, y));
    }
  }
  for (const plane of [-1, 1]) {
    const row = plane < 0 ? 0 : 47;
    const repeated = new Uint32Array(worldSize * 48);
    for (let y = 0; y < 48; y++) repeated.set(biomeData.pixels.subarray(row * worldSize, (row + 1) * worldSize), y * worldSize);
    const native = createPlaneMaterialField(expected.lattice, repeated, worldSize);
    for (const x of [-worldSize * 512, -513, 10, 511, worldSize * 512 + 90]) for (const dy of [0, 12, 130, 513]) {
      const y = plane * WORLD_HEIGHT + dy;
      expect(sample(x, y), `plane ${plane}, x ${x}, y ${y}`).toBe(native(x, y));
    }
  }
  expect(ids.has(-1)).toBe(true);
  expect(ids.has(0)).toBe(true);
  expect(ids.size).toBeGreaterThan(4);
});
