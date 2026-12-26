import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { createChestPlacements } from '../src/worldgen/chest-placements';
import { getWorldSize } from '../src/worldgen/biome-layout';
import { NollaPrng } from '../src/worldgen/nolla';

type Rules = Parameters<typeof createChestPlacements>[0];

// Keep the pinned RNG coordinate rounding and duplicate checks. Downstream
// items record all call arguments, including wand flags and fractional shop
// positions. The spell stub advances the same stream as the chest.
function compareWithReference(full: boolean) {
  const folder = resolve(import.meta.dirname, '../lib', full ? 'noita-telescope-vm' : 'noita-telescope', 'js');
  const read = (name: string) => readFileSync(resolve(folder, name + '.js'), 'utf8')
    .replaceAll('\r\n', '\n').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const utils = read('utils');
  const helpers = [utils.match(/const MATERIAL_CONTAINER_TYPES = \[[\s\S]*?\n\]/)?.[0],
    utils.match(/function roundHalfOfEven\([\s\S]*?\n\}/)?.[0], utils.match(/function roundRNGPos\([\s\S]*?\n\}/)?.[0],
    utils.match(/const WAND_KEYS = \[[\s\S]*?function isDuplicateObject\([\s\S]*?\n\}/)?.[0],
  ];
  if (helpers.some(s => !s)) throw new Error('Review the pinned chest helpers');
  const settings = { date: { month: 2, day: 13 } };
  const unlockedSpells: boolean[] = [];
  const types = Object.fromEntries([1, 2, 3, 4, 5, 6, 10].flatMap(tier =>
    ['level', 'unshuffle'].map(kind => ['wand_' + kind + '_' + String(tier).padStart(2, '0'), kind + tier])));
  const tools = runInNewContext(helpers.join('\n;\n') + '\n;({ roundRNGPos, isDuplicateObject })');
  const rules: Rules = {
    full, settings, types, round: tools.roundRNGPos, duplicate: tools.isDuplicateObject,
    dieUnlocked: () => unlockedSpells[363],
    potion: (seed, ng, x, y, material, mode) => ({ type: 'item', item: 'potion', seed, ng, x, y, material, mode }),
    pouch: (seed, ng, x, y) => ({ type: 'item', item: 'pouch', seed, ng, x, y }),
    wand: (seed, ng, x, y, name, offset, noShuffle) =>
      ({ type: 'wand', seed, ng, x, y, name, offset, noShuffle, cards: [String(name)] }),
    spell: random => 'card' + random.Random(0, 2),
    shop: (seed, ng, x, y, tier, offset) => ({ type: 'item', item: 'spell', seed, ng, x, y, tier, offset }),
  };
  const imports = { ...tools, NollaPrng, getWorldSize, appSettings: settings, unlockedSpells, WAND_TYPES: types,
    createPotion: rules.potion, createPowderPouch: rules.pouch, createWand: rules.wand,
    MakeRandomSpell: rules.spell, generateShopItem: rules.shop };
  const code = ['chest_generation', 'heart_generation', 'temple_generation'].map(read).join('\n;\n');
  const before = runInNewContext(code +
    '\n;({ spawnChest, spawnHeart, generateChest, generateGreatChest, generateHolyMountainShops })', imports);
  return { before, settings, unlockedSpells, current: createChestPlacements(rules) };
}

function check(label: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(label + ' returned ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
  }
}

for (const full of [false, true]) {
  it('preserves chest draw order, counts, unlocks and heart dates, full = ' + full, () => {
    const { current, before, settings, unlockedSpells } = compareWithReference(full);
    const visited = new Set<string>();
    const coords = [-100000005, -10000050, -1000005, -1.5, 0, 1535, 1536, 1000005, 10000050, 100000005];
    for (let i = 0; i < 4096; i++) {
      const seed = i % 2 ? i : 0xffffffff - i;
      const site = [seed, i % 3, coords[i % coords.length], coords[(i * 3 + 1) % coords.length]] as const;
      settings.date.day = 13 + (i % 3);
      unlockedSpells[363] = !!(i & 2);
      const options = [{ greedCurse: !!(i & 4), noMoreShuffle: !!(i & 8) }, i & 16 ? 'normal' : 'nightmare'] as const;
      for (const method of ['generateChest', 'generateGreatChest'] as const) {
        const value = current[method](...site, ...options);
        check(method + '/' + i, value, before[method](...site, ...options));
        for (const item of value.items) {
          visited.add(item.item ?? item.type);
          if (item.count > 1) visited.add(value.type + ':' + item.item);
        }
      }
      check('chest/' + i, current.spawnChest(...site, !!(i & 32), ...options),
        before.spawnChest(...site, !!(i & 32), ...options));
      check('heart/' + i, current.spawnHeart(...site, 'vault', ...options),
        before.spawnHeart(...site, 'vault', ...options));
    }
    for (const key of ['chest:gold', 'great_chest:gold', 'great_chest:potion', 'blocked_by_unlock',
      'greed_die', 'chaos_die', 'heart_mimic', 'wand', 'pouch', 'spell']) expect(visited, key).toContain(key);
  });

  it('preserves temple order, sale flags and subpixel coordinates, full = ' + full, () => {
    const { current, before } = compareWithReference(full);
    for (const mode of ['normal', 'nightmare']) for (const ng of [0, 1]) {
      for (const pw of [-468, -1, 0, 1, 468]) for (let extraShopItems = 0; extraShopItems <= 5; extraShopItems++) {
        const args = [195331 + extraShopItems, ng, pw, { extraShopItems, noMoreShuffle: pw > 0 }, mode] as const;
        check('temple', current.generateHolyMountainShops(...args), before.generateHolyMountainShops(...args));
      }
    }
    const basic = current.generateHolyMountainShops(42, 0, 0);
    for (const extraShopItems of [-1, '9', 4.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(current.generateHolyMountainShops(42, 0, 0, { extraShopItems })).toEqual(basic);
    }
  });
}

it('distinguishes the two rare great chest outcomes before ordinary loot', () => {
  const { current } = compareWithReference(true);
  const random = vi.spyOn(NollaPrng.prototype, 'Random');
  try {
    for (const [roll, item] of [[998, 'sampo'], [999, 'true_orb'], [1000, 'sampo']] as const) {
      random.mockReturnValueOnce(100000).mockReturnValueOnce(roll);
      expect(current.generateGreatChest(42, 0, 1, 2).items).toEqual([{ type: 'item', item, x: 1, y: 2 }]);
    }
  } finally { random.mockRestore(); }
});
