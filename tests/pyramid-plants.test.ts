import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { engineWorld } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { expectedMaterials, loadFixture } from '../lib/noita-telescope-vm/test/helpers/fixtures.mjs';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { initMaterialAtlas } from '../lib/noita-telescope-vm/js/gl/material_atlas.js';
import { createTerrainComposition } from '../src/telescope/terrain-composition';
import { CEILING_PLANT_ID, PYRAMID_COLOR, pyramidPlants } from '../src/telescope/pyramid-plants';
import { pyramidCeilingAnchors } from '../src/telescope/vegetation-anchors';
import capture from './fixtures/terrain/pyramid-ceilings.json';

vi.mock('../src/data-archive', async () => {
  const JSZip = (await import('jszip')).default;
  const zip = JSZip.loadAsync(await readFile('public/data.zip'));
  return { getZip: () => zip };
});

const reference = loadFixture('temple_pyramid_materials');
const rawIndex = expectedMaterials(reference)!.indexOf('ceiling_plant_material');
const wx = reference.world.x + rawIndex % reference.world.w;
const wy = reference.world.y + Math.floor(rawIndex / reference.world.w);
const x0 = Math.floor(wx / 512) * 512, y0 = Math.floor(wy / 512) * 512;
let world: Awaited<ReturnType<typeof engineWorld>>;
beforeAll(async () => {
  world = await engineWorld({ seed: reference.seed });
  vi.stubGlobal('fetch', async (url: string | URL) => {
    const file = new URL(url, 'https://fixture.invalid/').pathname.split('/').at(-1);
    if (!['material_atlas.json', 'material_atlas.bin', 'edge_atlas.bin'].includes(file!))
      throw Error('Unexpected fixture fetch ' + url);
    return new Response(new Uint8Array(await readFile('lib/noita-telescope-vm/data/' + file)));
  });
  await initMaterialAtlas();
});
afterAll(() => vi.unstubAllGlobals());

it('uses the full field’s wobbled biome at absolute positions on each side of the world', () => {
  expect(PYRAMID_COLOR).toBe(world.GENERATOR_CONFIG.pyramid.color & 0xffffff);
  expect(MATERIAL_NAMES_BY_ID[CEILING_PLANT_ID]).toBe('ceiling_plant_material');
  const material = (x: number, y: number) => world.field.materialAt(x, y);
  const pyramid = (x: number, y: number) => world.resolvedCellAt(x, y).color === PYRAMID_COLOR;
  for (const tile of capture.tiles) for (const pw of [-1, 0, 1]) {
    const x = tile.x0 + pw * world.W * 512;
    const expected = pyramidCeilingAnchors(reference.seed, x, tile.y0, (a, b) => material(a, b) > 0, pyramid);
    const actual = pyramidPlants(reference.seed, world.biomeData.pixels, world.W, material, x, tile.y0);
    expect(actual).toEqual(expected);
  }
});

it('does no material work for unclaimed biomes or vertical copies and never stamps an unknown cell', () => {
  const sample = vi.fn(() => 0);
  const plain = new Uint32Array(world.W * 48);
  expect(pyramidPlants(reference.seed, plain, world.W, sample, x0, y0)).toEqual([]);
  for (const sign of [-1, 1]) expect(pyramidPlants(reference.seed, world.biomeData.pixels,
    world.W, sample, x0, y0 + sign * 48 * 512)).toEqual([]);
  expect(sample).not.toHaveBeenCalled();
  expect(pyramidPlants(reference.seed, world.biomeData.pixels, world.W,
    (_x, y) => y % 2 ? -1 : 1, x0, y0)).toEqual([]);
});

it('composes the real plant texel over air consistently in full, cropped and repeated CPU requests', async () => {
  const gen = { seed: reference.seed, tileLayers: world.layers, biomeData: world.biomeData, isNGP: false };
  let firstRowSamples = 0;
  const sample = (x: number, y: number) => {
    if (y === y0) firstRowSamples++;
    return world.field.materialAt(x, y);
  };
  const finish = await createTerrainComposition(gen, world.GENERATOR_CONFIG, world.W, sample, world.lattice);
  expect(rawIndex).toBeGreaterThanOrEqual(0);
  expect(sample(wx, wy)).toBe(0);
  const { x, y, w, h } = reference.world;
  const tile = finish.finish(new Uint8ClampedArray(w * h * 4), x, y, w, h);
  // Regular DZI at the independent MATDUMP location, before sprite growth.
  const expected = [0x73, 0x9c, 0x45, 255];
  expect([...tile.slice(rawIndex * 4, rawIndex * 4 + 4)]).toEqual(expected);
  const initialCount = firstRowSamples;
  expect(initialCount).toBeGreaterThan(0);
  expect([...finish.finish(new Uint8ClampedArray(4), wx, wy, 1, 1)]).toEqual(expected);
  const existing = new Uint8ClampedArray([7, 17, 33, 255]);
  expect([...finish.finish(existing, wx, wy, 1, 1)]).toEqual([7, 17, 33, 255]);
  expect(firstRowSamples).toBe(initialCount);
});

it('allows scene FORCE AIR to erase the plant and keeps its liquid mask empty', async () => {
  const scene = { key: 'pyramid/test', name: 'test', x: wx, y: wy, width: 1, height: 1 };
  const gen = {
    seed: reference.seed, tileLayers: world.layers, biomeData: world.biomeData, isNGP: false,
    sceneData: { scenes: [scene], sources: {
      [scene.key]: { width: 1, height: 1, data: Uint8Array.of(0, 0, 66, 255) },
    } },
  };
  const composition = await createTerrainComposition(gen, world.GENERATOR_CONFIG, world.W,
    (x, y) => world.field.materialAt(x, y), world.lattice);
  const mask = Uint8Array.of(255);
  const pixel = composition.finish(new Uint8ClampedArray(4), wx, wy, 1, 1, mask);
  const bg = composition.backgroundAt(wx, wy);
  expect([...pixel]).toEqual([bg >>> 16 & 255, bg >>> 8 & 255, bg & 255, bg >>> 24]);
  expect(mask[0]).toBe(0);
});
