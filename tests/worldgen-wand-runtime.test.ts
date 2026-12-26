import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { wandInputResolver } from '../build_scripts/vite-wand-inputs';
import { NollaPrng } from '../src/worldgen/nolla';
import { ALTAR_SPAWN_DATA, WAND_SPAWN_DATA } from '../src/worldgen/wands/altars.js';
import { checkWandAltar, getWandType, wandRuntime } from '../src/worldgen/wands/generate';
import { standaloneGun, type Tables } from '../src/worldgen/wands/guns';
import { checkPotionAltar, createPowderPouch, spawnJar, type Settings } from '../src/worldgen/wands/potions';
import { createWandTables } from '../src/worldgen/wands/tables.js';
import * as unlocks from '../src/worldgen/wands/unlocks';

const root = process.cwd();
const classic = resolve(root, 'lib/noita-telescope/js');
const full = resolve(root, 'lib/noita-telescope-vm/js');
const modules = ['wand_generation', 'gun_generation', 'spell_generator', 'utility_box_generation', 'potion_generation', 'unlocks'];
const initialMask = unlocks.unlockedSpells;
afterEach(() => {
  unlocks.injectUnlocksData(initialMask);
  vi.restoreAllMocks();
});

// Bundle the unmodified gameplay functions from each pinned fork. Supply the
// same RNG and configuration but leave spell selection and sprite search linear.
// The material renderer and optional chest search need no resources here.
async function reference(dir: string, tables: Tables, settings: Settings) {
  const bundle = await build({
    stdin: { resolveDir: dir, contents: modules.map(file => "export * from './" + file + ".js';").join('\n') },
    bundle: true, write: false, target: 'es2022', format: 'iife', globalName: 'Legacy',
    plugins: [{ name: 'offline-reference', setup(builder) {
      builder.onLoad({ filter: /[\\/]nolla_prng\.js$/ }, () => ({ contents: 'export const NollaPrng = RNG;' }));
      builder.onLoad({ filter: /[\\/]settings\.js$/ }, () => ({ contents: 'export const appSettings = options;' }));
      builder.onLoad({ filter: /[\\/]wand_config\.js$/ }, () => ({
        contents: 'export const { GUN_NAMES, GUN_PROBS, WAND_SHAPES, WAND_TYPES, PREMADE_WANDS } = inputs;',
      }));
      builder.onLoad({ filter: /[\\/]chest_generation\.js$/ }, () => ({
        contents: 'export function generateGreatChestStandalone() { throw Error("unexpected chest"); }',
      }));
      builder.onLoad({ filter: /[\\/]utils\.js$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8').match(/export function (?:shuffleTable|roundRNGPos|roundHalfOfEven|clamp)\([\s\S]*?\n\}/g)!.join('\n'),
      }));
      builder.onLoad({ filter: /[\\/]potion_config\.js$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8').replace(/^import .*$/m, '')
          .replace(/export const MATERIAL_DATA[\s\S]*?(?=export const POWDER_MATERIALS_STANDARD)/, ''),
      }));
    } }],
  });
  return new Function('RNG', 'inputs', 'options', bundle.outputFiles[0].text + '\nreturn Legacy;')(
    NollaPrng, tables, settings,
  ) as typeof unlocks & ReturnType<typeof wandRuntime> & {
    checkWandAltar: typeof checkWandAltar; getWandType: typeof getWandType;
    checkPotionAltar: typeof checkPotionAltar; createPowderPouch: typeof createPowderPouch; spawnJar: typeof spawnJar;
    generateGunStandalone(state: number, name: string): unknown;
  };
}

it.each([false, true])('preserves generated loot, field order and RNG state for full=%s', async isFull => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const settings: Settings = { date: null };
  const tables = createWandTables(), oldTables = createWandTables();
  const old = await reference(isFull ? full : classic, oldTables, settings);
  const current = {
    ...wandRuntime(tables, { full: isFull, enabled: () => unlocks.unlockedSpells, settings }),
    getWandType, checkWandAltar, checkPotionAltar, createPowderPouch, spawnJar,
    generateGunStandalone: (state: number, name: string) => standaloneGun(tables, state, name),
  };
  unlocks.injectUnlocksData(initialMask.slice());
  assert.deepEqual(unlocks.UNLOCKABLES, old.UNLOCKABLES);
  assert.deepEqual(unlocks.UNLOCK_DISPLAY_NAMES, old.UNLOCK_DISPLAY_NAMES);
  const keys = Object.keys(old.UNLOCKABLES);
  for (const key of keys) assert.deepEqual(unlocks.setUnlocks([key]), old.setUnlocks([key]));
  const kinds = Object.keys(tables.WAND_TYPES);
  const biomes = [...new Set([...Object.keys(ALTAR_SPAWN_DATA), ...Object.keys(WAND_SPAWN_DATA), 'unknown'])];
  const special = ['ruusu', 'kiekurakeppi', 'valtikka', 'vasta', 'vihta', 'arpaluu', 'varpuluuta', 'other'];
  const calendar = [[2, 14], [3, 29], [4, 4], [4, 30], [5, 1], [6, 19], [6, 25], [12, 12]];
  const draws: number[] = [];
  const next = NollaPrng.prototype.Next;
  vi.spyOn(NollaPrng.prototype, 'Next').mockImplementation(function (this: NollaPrng) {
    const result = next.call(this);
    draws.push(this.Seed);
    return result;
  });
  function check<K extends keyof typeof current>(name: K, ...args: Parameters<typeof current[K]>) {
    draws.length = 0;
    const expected = Reflect.apply(old[name], null, args);
    const order = draws.slice();
    draws.length = 0;
    const actual = Reflect.apply(current[name], null, args);
    assert.deepEqual(draws, order, name + ' RNG');
    // The raw fork's Spell class becomes a plain record at the worker boundary.
    assert.deepEqual(actual, name === 'GetRandomActionWithType' ? structuredClone(expected) : expected, name);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), name + ' field order');
  }
  for (let i = 0; i < 192; i++) {
    if (i % 8 === 0) {
      const chosen = keys.filter((_, j) => j % 3 === (i >> 3) % 3);
      assert.deepEqual(unlocks.setUnlocks(chosen), old.setUnlocks(chosen));
    }
    if (i % 31 === 3) {
      const mask = initialMask.map((_, j) => j % 4 !== 2);
      old.injectUnlocksData(mask.slice());
      unlocks.injectUnlocksData(mask);
      assert.equal(unlocks.unlockedSpells, mask);
    }
    const [month, day] = calendar[i % calendar.length];
    settings.date = { month, day };
    settings.rngInfo = settings.debugRngInfo = !!(i % 3);
    const seed = i < 4 ? [1, 0, 2147483647, 0xffffffff][i] : Math.imul(i, 0x9e3779b9) >>> 0;
    const x = [-823.25, 0, 0.5, -0.5, 38.5, 1012, -12672345.5, 2562137.1][i % 8];
    const y = [452, 0, -120.5, 24569.5, -1526123.3, 16777666.5, 65535.5][i % 7] + i;
    const site = [seed, i % 5, x, y] as const;
    const kind = kinds[i % kinds.length], biome = biomes[i % biomes.length];
    const perks = { noMoreShuffle: !!(i % 3), greedCurse: !!(i % 2) }, mode = i % 3 ? 'normal' : 'nightmare';
    check('generateWand', ...site, kind, perks);
    check('generateWand', ...site, 'premade_' + (i % 17 + 1), perks);
    check('generateGunStandalone', seed % 2147483646 + 1, kind);
    check('spawnSpecialWand', ...site, special[i % special.length]);
    check('generateNightmareWand', ...site, 'data/entities/animals/' + (i % 2 ? 'eel' : 'sheep') + '.xml', perks);
    check('getWandType', ...site, biome);
    check('checkWandAltar', ...site, biome);
    check('spawnWandAltar', ...site, biome, perks, mode);
    check('spawnWand', ...site, biome, perks);
    check('generateUtilityBox', ...site, perks, mode);
    check('checkPotionAltar', ...site, biome);
    check('spawnPotionAltar', ...site, biome, perks, mode);
    check('spawnItem', ...site, i % 2 ? 'liquidcave' : biome, perks, mode);
    check('createPotion', ...site, ['normal', 'secret', 'random', 'invalid'][i % 4], mode);
    check('createPowderPouch', ...site);
    check('spawnJar', x, y);
    check('generateShopItem', ...site, i % 12, i % 15);
    check('GetRandomAction', ...site, i % 12, 2);
    check('GetRandomActionWithType', x, y, i % 12, i % 8, seed, 666);
    for (const fn of ['MakeRandomSpell', 'MakeRandomUtilitySpell'] as const) {
      const a = new NollaPrng(seed % 2147483646 + 1), b = new NollaPrng(seed % 2147483646 + 1);
      assert.deepEqual(current[fn](a), old[fn](b));
      assert.equal(a.Seed, b.Seed);
    }
  }
  assert.equal(JSON.stringify(tables.GUN_PROBS), JSON.stringify(oldTables.GUN_PROBS));
});

it('terminates loose spell rolls on corrupt masks or a fixed RNG', () => {
  const mask = initialMask.map(() => false);
  const runtime = wandRuntime(createWandTables(), { full: true, enabled: () => mask, settings: {} });
  expect(runtime.MakeRandomSpell(new NollaPrng(13))).toBe('');
  expect(runtime.MakeRandomUtilitySpell(new NollaPrng(27)).spell).toBe('');
  mask[0] = true;
  expect(runtime.MakeRandomSpell(new NollaPrng(0))).toBe('');
});

it('redirects aliases and relative imports while keeping fork state separate and custom inputs intact', () => {
  const lookup = wandInputResolver(root, [classic, full]);
  for (const file of modules) for (const dir of [classic, full]) {
    const alias = dir === full ? 'noita-telescope-full-pixels' : 'noita-telescope';
    const name = dir === full ? 'full' : 'classic';
    const id = lookup(alias + '/' + file + '.js');
    expect(id).toContain(file === 'unlocks' ? '/unlocks.ts?fork=' + name : '/' + name + '-runtime.ts');
    expect(lookup('./' + file + '.js', resolve(dir, 'spawn_functions.js'))).toBe(id);
    expect(lookup(resolve(dir, file + '.js'))).toBe(id);
  }
  expect(wandInputResolver(root, [resolve(root, 'custom')])('noita-telescope/unlocks.js')).toBeUndefined();
});
