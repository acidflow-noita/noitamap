import { expect, it } from 'vitest';
import Flatbush from 'flatbush';
import atlas from '../src/data/atlas.json';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import { CoverGrid, K } from '../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js';
import { landingY } from '../src/telescope/spell-landing';
import { spellLattice, spellTerrain } from '../src/telescope/spell-terrain';
import { prepareSpellFloor, spellInput, settleCard, type SpellGrid } from '../src/telescope/spell-input';
import { saveSpellLandings, savedSpellFloor } from '../src/telescope/spell-records';
import { projectMarkerGroup, prepareMarkerBounds } from '../src/telescope/marker-projection';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { MarkerStream } from '../src/telescope/marker-member';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { snapshotWorldRenderIds } from '../src/telescope/baked-placements';
import type { GenerationResult, POI } from '../src/telescope/telescope-adapter';

const card = { type: 'item', item: 'spell', id: 'original', spell: 'BOMB_HOLY', biome: 'the_sky', x: 925, y: -21223 };

it('stops on cloud platforms and solid material through air, water, fire and teleportatium', () => {
  const at = (cells: number[]) => landingY(0, 20000, (_, y) => cells[y - 20000] ?? -1);
  for (const material of [37, 38, 439, 17, 333, 425, 127])
    expect(at([0, 56, 1, 80, material])).toBe(20003);
  expect(at([425, 0, 17])).toBe(20000);
  expect(at([0, -1, 17])).toBe(20000);
  expect(at([0, 0x7ffe, 17])).toBe(20000);
  expect(landingY(0, 20000, () => 0)).toBe(20000);
  expect(landingY(30561, 28087, (_, y) => y === 29677 ? 333 : 0)).toBe(29676);
});

it('matches the full Wang grid, including rectangular temples, magic pixels and wrapped neighbours', () => {
  const width = 52, mapH = 52, buffer = new Uint8Array(width * (mapH + 4) * 3);
  const colors = [0, 0x404041, 0x786c42, 0x33934c, 0x404041, 0, 0, 0x555555, 0x000042, 0x2f554c];
  for (let i = 0; i < width * mapH; i++) {
    const rgb = colors[(i * 3 + Math.floor(i / width)) % colors.length];
    const p = (i + 4 * width) * 3;
    buffer[p] = rgb >> 16; buffer[p + 1] = rgb >> 8; buffer[p + 2] = rgb;
  }
  const layer = { biomeName: 'biome_darkness', buffer, width, mapH, minX: 0, minY: 0, w: 512, h: 512 };
  const context = { worldSize: 64, biomeData: { pixels: new Uint32Array(64 * 48).fill(0xffd3e6f0) }, tileLayers: [layer] };
  const input = spellInput(context as unknown as GenerationResult);
  if (!input || !('grid' in input)) throw Error('No grid');
  const sparse = spellLattice(input.grid);
  const { GW, GH, cov, mat } = buildEngineLattice([layer], GENERATOR_CONFIG, 64, 48);
  const reference = new CoverGrid(GW, GH, cov, mat);
  for (let i = 0; i < 53; i++) for (const [x, y] of [[i, 0], [0, i], [i, 50], [50, i], [i - GW, 23 + GH]]) {
    expect(sparse.cval(x, y)).toBe(reference.cval(x, y));
    expect(sparse.mval(x, y)).toBe(reference.mval(x, y));
  }
});

it('respects scene paint order, forced air and a change of world width', () => {
  const grid: SpellGrid = { worldSize: 64, layers: [], pixels: new Uint32Array(48 * 64).fill(0xffd3e6f0) };
  const mask = { x: 925, y: -21223, width: 1, height: 8, bits: Uint8Array.of(0b10010000) };
  const clear = { ...mask, bits: Uint8Array.of(0), airBits: Uint8Array.of(0b00010000) };
  const original = K.worldOffX;
  expect(spellTerrain(grid, [mask, clear])(925, -21223)).toBe(-21217);
  expect(spellTerrain(grid, [clear, mask])(925, -21223)).toBe(-21220);
  expect(K.worldOffX).toBe(original);
});

it.each([true, false])('keeps the marker, click index and cached link together (streaming %s)', async streaming => {
  const roots = [{ ...card }], groups: [string, number][] = [['0,0', 1]];
  const stream = streaming ? new MarkerStream(atlas, groups, true) : undefined;
  const records = stream?.records ?? new MarkerRecords();
  const origins = new WeakMap<POI, POI>();
  const items = await projectMarkerGroup(roots, 0, 35, atlas, true, undefined, origins);
  records.append(items, 0, 0, roots, origins);
  expect(records.settleCards(() => -21124)).toBe(1);
  expect(records.settleCards(() => -21000)).toBe(0);
  expect(roots[0]).toEqual(card);
  const bounds = stream?.index() ?? await prepareMarkerBounds(items, atlas);
  const packed = records.finish(groups, bounds);
  const cached = await restoreMarkers(structuredClone(packed), [['0,0', roots]], () => undefined);
  expect(cached.items[0]).toMatchObject({ osdY: -21124, poi: { id: 'original', spellSpawnY: -21223, y: -21124 } });
  const index = Flatbush.from(bounds.data), x = 925 - bounds.originX;
  const hit = (y: number) => index.search(x, y - bounds.originY, x, y - bounds.originY);
  expect(hit(-21133)).toEqual([0]);
  expect(hit(-21232)).toEqual([]);
});

it('round-trips new bakes and uses the exact publication for archived markers', async () => {
  const items = await projectMarkerGroup([card], 0, 35, atlas, false);
  settleCard(items[0], () => -21124);
  const saved = saveSpellLandings(items, 70);
  const slice = { seed: 1783089203, version: 1, ngPlus: 0, isNGP: false, worldCenter: 35, worldSize: 70,
    biomeDataW: 70, biomeDataH: 48, biomeDataPixels: Buffer.alloc(70 * 48 * 4).toString('base64'),
    parallelWorlds: [0], poisByPW: { '0,0': [card] }, pixelScenesByPW: {}, spellLandings: saved };
  const hydrated = hydrateBakedGeneration([slice]);
  expect(serializeGenerationForBake(hydrated)?.spellLandings).toEqual(saved);
  const read = savedSpellFloor(saved, 70);
  expect(read(925, -21223)).toBe(-21124);
  expect(read(925 + 35840, -21223)).toBe(-21223);
  const prior = 'regular-1783089203-full-pixel-v21-instant-gold-cavern-74edfb62a71064da-cpu';
  const publication = JSON.stringify(['middle', 'right'].map(world =>
    JSON.stringify(['normal', 0, 1783089203, world, 'map.dzi', world === 'middle' ? prior : prior + '-new', 'date'])));
  const exact = await prepareSpellFloor({ archives: snapshotWorldRenderIds(publication), worldSize: 70 });
  const other = await prepareSpellFloor({ archives: { 0: prior + '-new' }, worldSize: 70 });
  expect(exact()(925, -21223)).toBe(-21124);
  expect(exact()(36765, -21223)).toBe(-21223);
  expect(other()(925, -21223)).toBe(-21223);
});
