import { expect, it } from 'vitest';
import { createSpawnScanner } from '../src/worldgen/spawn-scanner';


type Rules = Parameters<typeof createSpawnScanner>[0];
const marker = (item: string, x = 0, y = 0) => ({ type: 'item', item, x, y });
const scene = (name: string, x: number, y: number) =>
  ({ type: 'pixel_scene', key: name, x, y, width: 11, height: 9, name });
const point = (spawnFunctionIndex: number, x = 0) => ({ x, y: 1, spawnFunctionIndex });
const site = (spawnFunctionIndex: number, x = 100) => ({ sourceBiome: 'forest', x, y: 90, spawnFunctionIndex });
const pixels = new Uint32Array(70 * 48).fill(1);
const map = { pixels, heavenPixels: pixels, hellPixels: pixels };

function fixture(full: boolean) {
  const names = ['temple_altar', 'snowcastle_hourglass_chamber', 'snowcastle_cavern',
    'excavationsite_cube_chamber', 'robot_egg', 'snowcave_secret_chamber', 'wizardcave_entrance',
    'secret_lab', 'dragoncave', 'pyramid_top'];
  const forest = Array.from({ length: 10 }, (_, i) => ({
    color: 100 + i, funcName: i === 1 ? 'spawn_wands' : 'spawn_' + i, isPixelScene: i === 2 || i === 6,
  }));
  const points: Record<string, ReturnType<typeof point>[]> = {
    room: [point(1), point(2), point(6), point(99)],
    laboratory: [point(4), point(4, 1)],
    shop: [point(5), point(5, 1)],
    trailer_altar: [],
    meditation_cube_visual: [],
    repeat: [point(9)],
  };
  const rules: Rules = {
    full, config: Object.fromEntries(names.map((name, i) => [name, { enabled: true, color: i }])),
    colors: { 1: 'forest' }, callbacks: { forest, cave: [forest[1], forest[1]] }, enemies: {},
    settings: { blockEdgeSpawns: false, showEnemies: true, gameMode: 'normal' },
    placements: new Set(), backgrounds: new Set(),
    targetAt: (_, x) => ({ biome: x === 105 ? 'cave' : 'forest' }),
    resolve: () => ({ biome: 'forest', origBiome: 'forest' }),
    duplicate: (a, b) => a.item === b.item,
    points: key => points[key],
    spawn: (_, biome, index, seed, ng, x, y, skip, perks, mode, trusted, path) => {
      if (biome === 'cave') return { ...marker('cave-' + index, x, y), trusted, path };
      if (index === 0) return scene('room', x, y);
      if (index === 2) return scene('laboratory', x, y);
      if (index === 3) return scene('shop', x, y);
      if (index === 4) return { ...marker('potion', x, y), amount: 20 };
      if (index === 5) return marker('spell', x, y);
      if (index === 6) return { type: 'bg_sprites', sprites: [{ x, y }], x, y };
      if (index === 7) return scene('trailer_altar', x, y);
      if (index === 8) return scene('meditation_cube_visual', x, y);
      if (index === 9) return scene('repeat', x, y);
      return marker('wand', x, y);
    },
    temples: () => [marker('temple')], eyeRoom: () => marker('eye'), hourglass: () => marker('hourglass'),
    portal: () => marker('portal'), cube: () => marker('cube'), egg: () => marker('egg'),
    snowyRoom: () => [marker('snowy-1'), marker('snowy-2')], triangle: () => marker('triangle'),
    alchemist: () => marker('alchemist'), dragon: () => marker('dragon'), pyramid: () => marker('pyramid'),
    endShop: (_, __, plane) => marker('shop-' + plane),
  };
  return { rules, points, ...createSpawnScanner(rules) };
}

it.each([false, true])('orders nested scenes, callbacks, collections and standalone spells, full = %s', full => {
  const { scanSpawnFunctions, points } = fixture(full);
  const input = [site(0), site(3, 130), site(6, 160), site(7, 190), site(8, 220), site(5, 250)];
  const before = structuredClone(input);
  const result = scanSpawnFunctions(map, input, 1, 0, 0, 0);
  expect(input).toEqual(before);
  expect(result.finalPixelScenes.map(scene => scene.name))
    .toEqual(['room', 'shop', 'trailer_altar', 'meditation_cube_visual', 'laboratory']);
  const items = result.generatedSpawns;
  if (full) expect(result.backgroundSprites).toEqual([{ x: 160, y: 90 }, { x: 100, y: 91 }]);
  else {
    expect(result).not.toHaveProperty('backgroundSprites');
    expect(items.shift()?.type).toBe('bg_sprites');
  }
  expect(items.map(item => item.item ?? item.type)).toEqual([
    'spell', 'shop', 'trailer_altar', 'meditation_cube', 'laboratory', 'cave-0',
  ]);
  expect(items[0]).toMatchObject({ x: 250, y: 90 });
  expect(items[1]).toMatchObject({ x: 135.5, y: 94.5, items: [marker('spell', 130, 91), marker('spell', 131, 91)] });
  expect(items[3]).toMatchObject({ x: 240, y: 49 });
  expect(items[4].items).toEqual([{ ...marker('potion', 100, 92), amount: 40, count: 2 }]);
  expect(items[5]).toMatchObject({ trusted: true, biome: 'cave', originalBiome: 'forest', originalX: 100, originalY: 91 });
  points.room = [];
  expect(scanSpawnFunctions(map, [site(0)], 1, 0, 0, 0).generatedSpawns).toEqual([]);
});

it('filters inactive interior callbacks without discarding sprites, remaps or later table edits', () => {
  const { scanSpawnFunctions, rules } = fixture(true);
  rules.placements = new Set(['spawn_wands']);
  rules.backgrounds = new Set(['spawn_6']);
  const callbacks = rules.callbacks.forest;
  callbacks[1].active = callbacks[6].active = false;
  const sites = [site(1), site(5), site(6)];
  const initial = scanSpawnFunctions(map, sites, 1, 0, 0, 0);
  expect(initial.generatedSpawns).toEqual([]);
  expect(initial.backgroundSprites).toEqual([{ x: 100, y: 90 }]);
  callbacks[1].active = true;
  expect(scanSpawnFunctions(map, sites, 1, 0, 0, 0).generatedSpawns)
    .toEqual([{ ...marker('wand', 100, 90), biome: 'forest' }]);
  // The callback may be remapped on the edge. It cannot be pruned by
  // inspecting only the interior biome's function table.
  expect(scanSpawnFunctions(map, [site(5, 20)], 1, 0, 0, 0).generatedSpawns)
    .toEqual([{ ...marker('spell', 20, 90), biome: 'forest' }]);
});

it('honors the ten-cycle limit and native callbacks with the Mines open-path flag', () => {
  const { scanSpawnFunctions } = fixture(true);
  const result = scanSpawnFunctions(map, [site(9, 120)], 1, 0, 0, 0);
  expect(result.finalPixelScenes).toHaveLength(10);
  expect(result.generatedSpawns).toEqual([{ ...scene('repeat', 120, 100), biome: 'forest' }]);
  const projected = {
    rows: Int32Array.of(-1, 100, 120, 0), indices: Uint32Array.of(3, 4, 4, 3),
    biomes: ['forest'], slots: ['', 'cave'],
  };
  const direct = scanSpawnFunctions(map, projected, 1, 0, 0, 0);
  expect(direct.generatedSpawns[0]).toMatchObject({ item: 'cave-0', trusted: true, path: true, biome: 'cave' });
  projected.indices[3] = 2;
  const edge = scanSpawnFunctions(map, projected, 1, 0, 0, 0);
  expect(edge.generatedSpawns[0]).toMatchObject({ item: 'cave-0', trusted: true, path: true, biome: 'forest' });
});

it.each([false, true])('preserves special item ordering, room gates and fork-specific vertical drops, full = %s', full => {
  const { getSpecialPoIs, rules } = fixture(full);
  const list = (ng: number, pw: number, plane: number, mode = 'normal') =>
    getSpecialPoIs(map, 1, ng, pw, plane, {}, mode).map(poi => poi.item);
  expect(list(0, 0, 0)).toEqual(['temple', 'eye', 'hourglass', 'portal', 'cube', 'egg',
    'snowy-1', 'snowy-2', 'triangle', 'alchemist', 'dragon', 'pyramid']);
  expect(list(0, 1, 0)).toEqual(['temple', 'eye', 'cube', 'egg', 'snowy-1', 'snowy-2', 'triangle', 'alchemist', 'dragon']);
  for (const plane of [-1, 1]) {
    expect(list(0, 0, plane)).toEqual([...(full ? [] : ['pyramid']), 'shop-' + plane]);
    expect(list(0, 1, plane)).toEqual([]);
  }
  expect(list(0, 0, 0, 'nightmare')).toEqual(['temple', 'eye', 'cube', 'egg', 'pyramid']);
  expect(list(1, 0, 0)).toEqual(['temple', 'eye']);
  rules.config.temple_altar.enabled = false;
  expect(list(1, 0, 0)).toEqual(['eye']);
});
