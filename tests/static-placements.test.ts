import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { getWorldSize, getWorldCenter } from '../src/worldgen/biome-layout';
import { NollaPrng } from '../src/worldgen/nolla';
import { createStaticPlacements } from '../src/worldgen/static-placements';
import { getStartingLoadout } from '../src/telescope/starting-equipment/loadout.js';
import { selectNormalPotionMaterial } from '../src/telescope/starting-equipment/potion.js';

type Rules = Parameters<typeof createStaticPlacements>[0];
afterEach(() => vi.useRealTimers());

// Independent fixtures keep the original table order, item formulas,
// starting wands and date rolls. Only the renderer and wand builder are
// stand-ins. Both paths use the map's corrected coordinate generator.
function reference(full: boolean) {
  const folder = resolve(import.meta.dirname, '../lib', full ? 'noita-telescope-vm' : 'noita-telescope', 'js');
  const read = (file: string) => readFileSync(resolve(folder, file + '.js'), 'utf8').replaceAll('\r\n', '\n');
  function fn(file: string, name: string) {
    const source = read(file).match(new RegExp('export function ' + name + '\\([\\s\\S]*?\\n\\}'))?.[0];
    if (!source) throw new Error('Missing fixture function ' + name);
    return source;
  }
  const inventory = read('static_spawns');
  const tables = read('potion_config').match(/export const POTION_MATERIALS_(?:STANDARD|MAGIC|MAGIC_NIGHTMARE) = \[[\s\S]*?\];/g);
  expect(tables).toHaveLength(3);
  const rules: Rules = {
    settings: { enableStaticPixelScenes: 'all', date: { month: 10, day: 15 } },
    sceneOnly: full ? new Set([0xe08080, 0x204060, 0x3d5a4f, 0x24888a, 0x93cb4f]) : undefined,
    basins: new Set([0x93cb4c]),
    generate: (seed, ng, x, y, name, perks) => ({ type: 'wand', seed, ng, x, y, name, perks }),
    dailyPotion: (seed, mode) => ({ type: 'item', item: 'potion',
      material: selectNormalPotionMaterial(seed, 0, 0, 0, mode, rules.settings.date), x: 0, y: 0 }),
    load: (_, biome, name, seed, ng, x, y, skip, check, mode) => name === 'forge' ? null :
      { name, x, y, key: biome + '/' + name, width: 1, height: 1, imgElement: new Uint8Array(0), seed, ng, skip, check, mode },
  };
  const code = [
    ...tables!, fn('potion_generation', 'createPotion'), fn('misc_generation', 'getStartingLoadout'),
    fn('misc_generation', 'getTinyDrops'), inventory.slice(inventory.indexOf('export const STATIC_PIXEL_SCENES =')),
    '({ addStaticPixelScenes, getStartingLoadout, colors: Object.keys(PIXEL_SCENE_BIOMES).map(Number) })',
  ].join('\n').replace(/^export /gm, '');
  const original = runInNewContext(code, {
    getWorldCenter, getWorldSize, NollaPrng, appSettings: rules.settings,
    HOLY_MOUNTAIN_BASIN_COLORS: rules.basins, SCENE_ONLY_COLORS: rules.sceneOnly,
    loadPixelScene: rules.load, generateWand: rules.generate,
    getDateAndTime() { const date = new Date(); return { month: date.getMonth() + 1, day: date.getDate() }; },
  });
  return { original, rules, current: createStaticPlacements(rules) };
}

for (const full of [false, true]) {
  it('matches all placement colors and vertical/horizontal order, full = ' + full, () => {
    const { current, rules, original } = reference(full);
    for (const [seed, ng, mode] of [[0, 0, 'normal'], [1, 0, 'normal'], [104729, 3, 'normal'],
      [0x7fffffff, 0, 'nightmare'], [0xffffffff, 7, 'nightmare']] as const) {
      const width = getWorldSize(ng > 0, mode), pixels = new Uint32Array(width * 48);
      pixels.set(original.colors);
      // Two adjacent cells at the cracked lava-pit boundary, plus an RGB
      // value without the alpha byte and every possible mountain basin.
      pixels[width * 17] = pixels[width * 18] = 0xff3d5a4f;
      pixels[width * 19] = 0x204060;
      for (const row of [16, 19, 21, 23, 26, 30, 34, 39]) {
        pixels.fill(0xff93cb4c, row * width + width / 2 - 7, row * width + width / 2 + 7);
      }
      const map = { pixels, heavenPixels: pixels, hellPixels: pixels };
      const before = pixels.slice();
      for (const option of ['all', 'some', 'off']) {
        rules.settings.enableStaticPixelScenes = option;
        rules.settings.sunState = ng > 0;
        rules.settings.darksunState = seed === 1;
        for (const pw of [-1, 0, 1]) for (const plane of [0, -1, 1]) {
          const args = [seed, ng, pw, plane, map, seed === 1, { active: 1 }, seed === 0, mode] as const;
          const expected = original.addStaticPixelScenes(...args), actual = current(...args);
          // Property order affects the serialized world snapshots.
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error('Changed static placement ' + [seed, ng, mode, option, pw, plane].join('/'));
          }
        }
      }
      expect(pixels).toEqual(before);
    }
  });

  it('shares the original starting equipment through holiday boundaries, full = ' + full, () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { rules, original } = reference(full);
    for (const [month, day] of [[2, 14], [3, 29], [4, 4], [4, 30], [5, 1], [6, 19], [6, 25], [10, 15]]) {
      vi.setSystemTime(new Date(2025, month - 1, day, 12));
      for (const daily of [false, true]) for (const mode of ['normal', 'nightmare']) {
        rules.settings.date = { month: daily ? month : 10, day: daily ? day : 15 };
        for (let i = 0; i < 96; i++) {
          const seed = Math.imul(i, 0x9e3779b1) >>> 0;
          const local = getStartingLoadout(seed, daily, mode, daily ? rules.settings.date : undefined);
          if (JSON.stringify(local) !== JSON.stringify(original.getStartingLoadout(seed, daily, mode)))
            throw new Error('Changed starting equipment ' + [month, day, daily, mode, seed].join('/'));
        }
      }
    }
  });
}

it('does not share nested mutable item fields across repeated visits', () => {
  const { current } = reference(true);
  const pixels = new Uint32Array(70 * 48);
  const generate = () => current(17, 0, 0, 0, { pixels, heavenPixels: pixels, hellPixels: pixels });
  const first = generate();
  const expected = JSON.stringify(first);
  for (const row of first.pois) if ('cards' in row && row.cards) {
    row.cards.push('DUMMY');
    row.always_casts.length = 0;
    row.grip.x = 123;
  }
  expect(JSON.stringify(generate()) === expected).toBe(true);
});
