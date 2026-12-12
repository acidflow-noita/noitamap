import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { engineWorld, generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { getZip } from '../src/data-archive';
import { createCpuTerrain } from '../src/telescope/cpu-terrain-core';
import { terrainMaterialColors } from '../src/telescope/terrain-composition';
import { getMaterialAtlas } from '../lib/noita-telescope-vm/js/gl/material_atlas.js';
import { createBackgroundOwnership, createPlaneOwnership } from '../src/telescope/terrain-policy';
import { flagWaterShores, SHORE_DONOR_FLAG, WATER_SHORE_FLAG } from '../src/telescope/water-shore';
import { COLLAPSED_MINES_SLOT, GRASS_ID, SOIL_ID, SAND_STATIC_ID, mineGrassAt } from '../src/telescope/mine-grass';
import reference from './fixtures/terrain/engine-reference.json';
import probes from './fixtures/terrain/ore-seam.json';

vi.mock('../src/data-archive', async () => {
  const archive = await (await import('jszip')).default.loadAsync(await readFile('public/data.zip'));
  return { getZip: () => archive };
});

let world: Awaited<ReturnType<typeof engineWorld>>;
const [col, row] = reference.samples.find(s => s.name === 'reported-left-wobble')!.chunk;
beforeAll(async () => {
  world = await engineWorld({ seed: reference.seed });
  vi.stubGlobal('fetch', async (url: string | URL) => {
    const file = new URL(url, 'https://fixture.invalid/').pathname.split('/').at(-1)!;
    if (!['material_atlas.json', 'material_atlas.bin', 'edge_atlas.bin'].includes(file))
      throw Error('Unexpected fixture fetch ' + url);
    return new Response(new Uint8Array(await readFile('lib/noita-telescope-vm/data/' + file)));
  });
});
afterAll(() => vi.unstubAllGlobals());

it('preserves the six exposed gold texels on the Water Cave side of the Collapsed Mines seam', async () => {
  // Regular level 17, 31_63.webp (SHA-256 bebebb74b4f636e7ee650815a485145586fed8b85724cbfa1ca20b0608f9eba5).
  // Each of these positions is #151719 on the captured dynamic underlay.
  const gold = [
    [-1542, 915, 0xab5e4f], [-1542, 916, 0xd2a96c], [-1542, 917, 0xc38d37],
    [-1543, 918, 0xab5e4f], [-1542, 918, 0xc38d37], [-1543, 919, 0xc38d37],
  ];
  const terrain = await createCpuTerrain({ seed: world.seed, tileLayers: world.layers, biomeData: world.biomeData, isNGP: false });
  const pixels = new Uint8ClampedArray(2 * 5 * 4);
  terrain.renderRows(-1543, 915, 2, 0, 5, pixels);
  terrain.finish(pixels, -1543, 915, 2, 5);
  for (const [x, y, rgb] of gold) {
    const i = ((y - 915) * 2 + (x + 1543)) * 4;
    expect(world.materialName(terrain.materialAt(x, y))).toBe('gold');
    expect([...pixels.subarray(i, i + 4)]).toEqual([rgb >> 16, rgb >> 8 & 255, rgb & 255, 255]);
  }
});

it('matches the paused game’s ore, air and vegetation samples before particles settle', async () => {
  expect(world.seed).toBe(probes.seed);
  const terrain = await createCpuTerrain({ seed: world.seed, tileLayers: world.layers, biomeData: world.biomeData, isNGP: false });
  const own = createPlaneOwnership(world.layers, world.biomeData.pixels, world.biomeData.pixels, world.GENERATOR_CONFIG, world.W);
  const colors = terrainMaterialColors(getMaterialAtlas()!);
  const plantTypes = new Set(['grass', 'ceiling_plant_material', 'plant_material']);
  const left = (col + 1 - world.W / 2) * 512, top = (row - 14) * 512;
  const tile = new Uint8ClampedArray(512 * 512 * 4);
  terrain.renderRows(left, top, 512, 0, 512, tile);
  terrain.finish(tile, left, top, 512, 512);
  let solid = 0, air = 0, plants = 0;
  for (const [name, runs] of Object.entries(probes.byMaterial)) {
    for (const [y, first, last] of runs) for (let x = first; x <= last; x++) {
      const id = terrain.materialAt(x, y);
      const where = [x, y].join(',');
      if (plantTypes.has(name)) {
        // Four raw grass positions have later plant/ceiling growth. Their
        // initial game texture is identical. No sprite growth is asserted.
        expect(id, where).toBe(0);
        expect(mineGrassAt(x, y, terrain.materialAt), where).toBe(true);
        const color = colors(world.MATERIAL_NAMES_BY_ID.indexOf(name), x, y);
        expect(color).toBe(colors(GRASS_ID, x, y));
        const i = ((y - top) * 512 + x - left) * 4;
        expect([...tile.subarray(i, i + 4)], where).toEqual([color >> 16 & 255, color >> 8 & 255, color & 255, 255]);
        plants++;
      } else {
        expect(world.materialName(id), where).toBe(name);
        if (name === 'air') {
          if (x >= left) expect(mineGrassAt(x, y, terrain.materialAt), where).toBe(false);
          air++;
        } else {
          expect(own.at(x, y), where).toBeGreaterThanOrEqual(0);
          solid++;
        }
      }
    }
  }
  expect({ solid, air, plants }).toEqual({ solid: 728, air: 225, plants: 724 });
});

it('shares only the original Wang cells across the seam and preserves the captured background', () => {
  const { layers, biomeData: { pixels }, W, GENERATOR_CONFIG: config } = world;
  const old = createPlaneOwnership(layers, pixels, pixels, { ...config, watercave: undefined }, W);
  const terrain = createPlaneOwnership(layers, pixels, pixels, config, W);
  const background = createBackgroundOwnership(terrain, pixels, config, 0);
  const flags = new Uint16Array(pixels.length);
  flagWaterShores(flags, terrain);
  const cave = row * W + col;
  expect(flags[cave]).toBe(WATER_SHORE_FLAG);
  expect(flags[cave + 1]).toBe(SHORE_DONOR_FLAG);
  for (let i = 0; i < pixels.length; i++) {
    if (i !== cave && old.owners[i] !== terrain.owners[i]) throw Error('Unrelated owner changed at cell ' + i);
  }
  for (const pw of [-1, 0, 1]) {
    const left = (col - W / 2 + pw * W) * 512, top = (row - 14) * 512;
    let owned = 0;
    for (let y = top; y < top + 512; y++) for (let x = left; x < left + 512; x++) {
      const { cx, cy } = world.resolvedCellAt(x, y);
      const donor = cy * W + cx;
      const id = old.owners[donor];
      const expected = id >= 0 && id !== old.waterShore && old.names[id] !== 'solid_wall' ? id : -1;
      const gpu = (flags[donor] & SHORE_DONOR_FLAG) !== 0;
      if (terrain.at(x, y) !== expected || (expected >= 0) !== gpu || background.at(x, y) !== -1)
        throw Error('Incorrect ownership at ' + [x, y]);
      if (expected >= 0) owned++;
    }
    expect(owned).toBeGreaterThan(0);
    expect(owned).toBeLessThan(512 * 512 - 428 * 428);
  }
});

it('never introduces a borrowed edge without an adjacent generated layer or on a repeated plane', () => {
  const { layers, biomeData: { pixels }, W, GENERATOR_CONFIG: config } = world;
  const index = row * W + col;
  expect(createPlaneOwnership([], pixels, pixels, config, W).owners[index]).toBe(-1);
  for (const plane of [-1, 1] as const) {
    const colors = new Uint32Array(pixels.length).fill(config[plane < 0 ? 'the_sky' : 'the_end'].color);
    expect(createPlaneOwnership(layers, pixels, colors, config, W, undefined, plane).owners[index]).toBe(-1);
  }
});

it.each([
  { gameMode: 'nightmare', ngPlus: 0 },
  { gameMode: 'normal', ngPlus: 1 },
  { gameMode: 'normal', ngPlus: 7 },
])('leaves all non-cave claims unchanged in $gameMode NG+$ngPlus', async options => {
  const { layers, biomeData: { pixels }, GENERATOR_CONFIG: config, W } = await generate({ ...options, seed: reference.seed });
  expect(pixels.some((p: number) => (p & 0xffffff) === (config.watercave.color & 0xffffff))).toBe(false);
  const old = createPlaneOwnership(layers, pixels, pixels, { ...config, watercave: undefined }, W);
  const terrain = createPlaneOwnership(layers, pixels, pixels, config, W);
  expect(terrain.owners).toEqual(old.owners);
  expect(terrain.names).toEqual(old.names);
  expect(terrain.names).toContain('coalmine_alt');
});

it('activates both Collapsed Mines grass rules in every phase of the native probability hash', async () => {
  const xml = await (await getZip())!.file('data/biome/coalmine_alt.xml')!.async('string');
  const components = [...xml.matchAll(/<VegetationComponent\s[^>]*>/g)].map(match => match[0])
    .filter(component => component.includes('is_grass="1"'));
  expect(components).toHaveLength(2);
  for (const [index, support] of ['soil', 'sand_static'].entries()) {
    const component = components.find(c => c.includes(`material_on_top_of="${support}"`))!;
    expect(component).toContain(`grass_requires_neighbors="${index}"`);
    expect(component).toContain('tree_material="grass"');
    const F = Math.fround;
    const width = F(Number(component.match(/tree_width="([^"]+)"/)![1]));
    const probability = F(Number(component.match(/tree_probability="([^"]+)"/)![1]));
    // At 0x86d560 the scalar probability hash has a period of 71 cells.
    const scale = new Float32Array(Uint32Array.of(0x3a84cd4e).buffer)[0];
    const accepted = Array.from({ length: 71 }, (_, i) => {
      const value = F(F((i + 26) ** 2 * (161 + 69) ** 2) * scale);
      return Number(value - Math.floor(value) < probability);
    });
    const count = Math.ceil(512 / width);
    expect(count).toBe(7);
    const everyPhase = accepted.map((_, i) => accepted.concat(accepted).slice(i, i + count).reduce((a, b) => a + b));
    expect(Math.min(...everyPhase)).toBe(4);
  }
  expect(world.chunkInfo(col + 1, row).biomeSlot).toBe(COLLAPSED_MINES_SLOT);
});

it('requires both support neighbors only on static sand and never probes outside the physical chunk', () => {
  const sample = (support: number, left: number, right: number) => (x: number, y: number) =>
    y === 1 ? x === -3 ? left : x === -1 ? right : support : 0;
  expect(mineGrassAt(-2, 0, sample(SOIL_ID, 0, 0))).toBe(true);
  expect(mineGrassAt(-2, 0, sample(SAND_STATIC_ID, 0, SOIL_ID))).toBe(false);
  expect(mineGrassAt(-2, 0, sample(SAND_STATIC_ID, SOIL_ID, 0))).toBe(false);
  expect(mineGrassAt(-2, 0, sample(SAND_STATIC_ID, SOIL_ID, SAND_STATIC_ID))).toBe(true);
  expect(mineGrassAt(-2, 0, () => SOIL_ID)).toBe(false);
  const outside = () => { throw Error('Unexpected sample'); };
  for (const [x, y] of [[-512, 0], [-1, 0], [-2, 511]]) expect(mineGrassAt(x, y, outside)).toBe(false);
});
