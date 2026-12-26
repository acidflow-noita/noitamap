import { expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';
import * as legacy from '../lib/noita-telescope-vm/js/edge_decals.js';
import { BIOME_ENGINE, MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { EDGE_ENTRIES_BY_MATERIAL } from 'noita-telescope-full-pixels/engine_resolve/edge_data.js';
import * as decals from '../src/worldgen/edge-decals';

const fetchAtlas = vi.hoisted(() => vi.fn());
vi.mock('../src/worldgen/terrain-assets', () => ({ fetchWorldAsset: fetchAtlas }));
const root = resolve(import.meta.dirname, '..');
const atlas = readFileSync(resolve(root, 'lib/noita-telescope-vm/data/edge_atlas.bin'));
const names: string[] = MATERIAL_NAMES_BY_ID;
const ids = names.map((name, i) => EDGE_ENTRIES_BY_MATERIAL[name] ? i : 0).filter(Boolean);
const rock = names.indexOf('rock_static_wet');
type Options = NonNullable<Parameters<typeof decals.stampEdgeDecals>[6]>;

function compare(material: Int16Array, width: number, x: number, y: number, seed: number, opts: Options = {}) {
  const a = material.slice(), b = material.slice(), original = structuredClone(opts);
  const before = legacy.stampEdgeDecals(a, width, a.length / width, x, y, seed, original);
  const after = decals.stampEdgeDecals(b, width, b.length / width, x, y, seed, opts);
  expect(Buffer.from(after).equals(Buffer.from(before))).toBe(true);
  expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
  expect(opts.stats).toEqual(original.stats);
  expect(opts.scenes?.map(s => s.edgeEligible)).toEqual(original.scenes?.map(s => s.edgeEligible));
  return after;
}

it('routes only full edge imports and preserves the halo and entry modes', () => {
  const full = resolve(root, 'lib/noita-telescope-vm/js');
  const lookup = generationInputResolver(root, [resolve(root, 'lib/noita-telescope/js'), full]);
  const expected = resolve(root, 'src/worldgen/edge-decals.ts').replaceAll('\\', '/');
  expect(lookup('noita-telescope-full-pixels/edge_decals.js')).toBe(expected);
  expect(lookup('./edge_decals.js', resolve(full, 'pixel_scene_generation.js'))).toBe(expected);
  expect(lookup('noita-telescope/edge_decals.js')).toBeUndefined();
  for (const name of ['EDGE_DECAL_HALO', 'EDGE_TYPE_COLOR_EDGE_PIXELS', 'EDGE_TYPE_EVERYWHERE',
    'EDGE_TYPE_CARDINAL_DIRECTIONS', 'EDGE_TYPE_NORMAL_BASED'] as const) expect(decals[name]).toBe(legacy[name]);
});

it('coalesces the local atlas read and checks complete dimensions before installation', async () => {
  vi.resetModules();
  const api = await import('../src/worldgen/edge-decals');
  expect(api.edgeDecalAtlasReady()).toBe(false);
  expect(() => api.setEdgeDecalAtlas(atlas.subarray(1))).toThrow('size mismatch');
  expect(api.stampEdgeDecals(new Int16Array(9), 3, 3, 0, 0, 1)).toEqual(new Uint8ClampedArray(36));
  fetchAtlas.mockResolvedValueOnce(new Response(Uint8Array.from(atlas)));
  const first = api.initEdgeDecalAtlas();
  expect(api.initEdgeDecalAtlas()).toBe(first);
  expect(Buffer.from(await first).equals(atlas)).toBe(true);
  expect(api.edgeDecalAtlasReady()).toBe(true);
  expect(fetchAtlas).toHaveBeenCalledExactlyOnceWith('../data/edge_atlas.bin');
});

it('matches the reference for every material, including near-border ray rounding and rotations', () => {
  legacy.setEdgeDecalAtlas(atlas);
  decals.setEdgeDecalAtlas(atlas);
  expect(ids.length).toBeGreaterThan(60);
  let seed = 123456;
  for (const id of ids) {
    const mat = Int16Array.from({ length: 61 * 45 }, (_, i) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 24) > 130 ? id : (i % 4 ? 0 : rock);
    });
    compare(mat, 61, -28, -13, seed, { chunkShiftX: id & 1 ? 256 : 0, chunkShiftY: 8 });
  }
});

it('preserves clipped terrain, seam suppression, covered cells, air and ordered room overlays', () => {
  const unaligned = new Uint8Array(atlas.length + 1).subarray(1);
  unaligned.set(atlas);
  legacy.setEdgeDecalAtlas(unaligned);
  decals.setEdgeDecalAtlas(unaligned);
  const w = 625, h = 122, x = -517, y = -45;
  const mat = Int16Array.from({ length: w * h }, (_, i) => (i / w | 0) > 36 + 11 * Math.cos(i % w / 13) ? rock : 0);
  const grid = Int16Array.from({ length: 87 * 65 }, (_, i) => i % 11 === 0 ? 0 : i % 7 ? rock : -2);
  const scenes = [0, 1, 2, 3, 4].map(i => ({
    x: x + i * 41 - 37, y: y + 15 + i * 9, width: 87, height: 65, grid, skipEdges: i === 1,
    artMask: i === 3 ? null : new Uint8Array(Math.ceil(grid.length / 8)).fill(i === 2 ? 255 : 100),
  }));
  for (const color of [0x008080, 0xd57917, BIOME_ENGINE[0].color]) {
    for (const chunkShiftX of [0, 256]) {
      const opts = { scenes: structuredClone(scenes), chunkShiftX, chunkShiftY: -4, mapWidth: 70, inset: 32,
        stats: {}, biomeData: { pixels: new Uint32Array(70 * 48).fill(color) } };
      compare(mat, w, x, y, 786433191, opts);
    }
  }
});

it('reserves colored texels with zero alpha and respects the first stamp', () => {
  const invisible = Uint8Array.from(atlas, (value, i) => (i & 3) === 3 ? 0 : value);
  legacy.setEdgeDecalAtlas(invisible);
  decals.setEdgeDecalAtlas(invisible);
  const mat = Int16Array.from({ length: 80 * 64 }, (_, i) => i >= 2520 ? rock : 0);
  const result = compare(mat, 80, -2, -7, 12345678);
  expect(result.some(value => !!value)).toBe(true);
  expect(result.every((value, i) => (i & 3) !== 3 || !value)).toBe(true);
});
