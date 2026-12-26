import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { wandInputResolver } from '../build_scripts/vite-wand-inputs';
import { NollaPrng } from '../src/worldgen/nolla';
import { createEnemies } from '../src/worldgen/encounters/enemies';
import { createMarkers } from '../src/worldgen/encounters/markers';
import { perkRules } from '../src/worldgen/encounters/perk-table';
import { alwaysCast, getGamblePerks, getPerkDeck } from '../src/worldgen/encounters/perks';
import * as tables from '../src/worldgen/encounters/tables';

const root = process.cwd();
const dirs = ['noita-telescope', 'noita-telescope-vm'].map(name => resolve(root, 'lib', name, 'js'));
type Perk = {
  id: string; stackable: boolean; stackable_is_rare?: boolean; stackable_how_often_reappears?: number;
  stackable_maximum?: number; max_in_perk_pool?: number; not_in_default_perk_pool?: boolean;
};
type DrawSpell = Parameters<typeof alwaysCast>[0];
type Reference = {
  enemies: ReturnType<typeof createEnemies>; markers: ReturnType<typeof createMarkers>; PERKS: Perk[];
  getPerkDeck: typeof getPerkDeck; getGamblePerks: typeof getGamblePerks;
  getAlwaysCasts(seed: number, ng: number, x: number, y: number): string | undefined;
};
afterEach(() => vi.restoreAllMocks());

// Run both pinned modules offline. The spell stub records the exact selection
// parameters and makes incorrect category, level, world or offset visible.
async function reference(dir: string, draw: DrawSpell) {
  const bundle = await build({
    stdin: { resolveDir: dir, contents: [
      "export * as enemies from './enemy_config.js';",
      "export * as markers from './spawn_function_config.js';",
      "export { PERKS, getPerkDeck, getGamblePerks, getAlwaysCasts } from './perks.js';",
    ].join('\n') },
    bundle: true, write: false, target: 'es2022', format: 'iife', globalName: 'Legacy',
    plugins: [{ name: 'pinned-perks', setup(builder) {
      builder.onLoad({ filter: /[\\/]nolla_prng\.js$/ }, () => ({ contents: 'export const NollaPrng = RNG;' }));
      builder.onLoad({ filter: /[\\/]spell_generator\.js$/ }, () => ({ contents: 'export const GetRandomActionWithType = draw;' }));
      builder.onLoad({ filter: /[\\/]utils\.js$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8').match(/export function (?:shuffleTable|roundHalfOfEven|getWorldSize)\([\s\S]*?\n\}/g)!.join('\n'),
      }));
    } }],
  });
  return new Function('RNG', 'draw', bundle.outputFiles[0].text + '\nreturn Legacy;')(NollaPrng, draw) as Reference;
}

// Check both directions of the alias relation. Two equal default marker rows
// may be shared, while equal rows authored in separate pools must stay distinct.
function compareGraph(expected: unknown, actual: unknown, seen = new Map<object, object>(), used = new Set<object>()) {
  if (!expected || typeof expected !== 'object') {
    assert.equal(actual, expected);
    return;
  }
  assert(actual && typeof actual === 'object');
  if (seen.has(expected)) {
    assert.equal(actual, seen.get(expected));
    return;
  }
  assert(!used.has(actual));
  used.add(actual);
  seen.set(expected, actual);
  assert.equal(Array.isArray(actual), Array.isArray(expected));
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) compareGraph(value, Reflect.get(actual, key), seen, used);
}

it('preserves field order and the sharing of all enemy and marker records within each scanner', async () => {
  const old = await Promise.all(dirs.map(dir => reference(dir, () => '')));
  compareGraph(old.map(({ enemies, markers }) => ({ enemies, markers })),
    dirs.map(() => ({ enemies: createEnemies(), markers: createMarkers() })));
  const exported = { ...old[0].enemies, ...old[0].markers };
  assert.deepEqual(Object.keys(tables).sort(), Object.keys(exported).sort());
  compareGraph(exported, Object.fromEntries(Object.keys(exported).map(k => [k, Reflect.get(tables, k)])));
});

it.each([0, 1])('preserves perk deck order, Gamble and Always Cast for scanner %i', async index => {
  const selections: number[][] = [];
  const select: DrawSpell = (...params) => {
    selections.push(params);
    return params[4] % 13 ? { name: params.join(',') } : '';
  };
  const old = await reference(dirs[index], select);
  const eligible = old.PERKS.filter(p => !p.not_in_default_perk_pool);
  assert.deepEqual(old.PERKS.filter(p => p.not_in_default_perk_pool).map(p => p.id), ['MOON_RADAR', 'MAP', 'LEGGY_FEET']);
  assert.deepEqual(perkRules, eligible.map(p => ({
    id: p.id, distance: p.stackable ? p.stackable_how_often_reappears || 4 : 0,
    rare: !!p.stackable_is_rare, pool: p.max_in_perk_pool || 0, limit: p.stackable ? p.stackable_maximum || 128 : 1,
  })));
  const draws: number[] = [];
  const next = NollaPrng.prototype.Next;
  const spy = vi.spyOn(NollaPrng.prototype, 'Next').mockImplementation(function (this: NollaPrng) {
    const result = next.call(this);
    draws.push(this.Seed);
    return result;
  });
  function check(legacy: () => unknown, actual: () => unknown, repeat = false) {
    spy.mockClear();
    selections.length = draws.length = 0;
    const expected = legacy(), before = draws.slice(), lookups = selections.slice();
    selections.length = draws.length = 0;
    const result = actual();
    assert.deepEqual(result, expected);
    assert.equal(JSON.stringify(result), JSON.stringify(expected));
    assert.deepEqual(selections, lookups);
    if (!repeat) assert.deepEqual(draws, before);
    else {
      // The old Gamble repeated the identical shuffle for every choice.
      assert(draws.length > 0 && before.length >= 2 * draws.length);
      for (let j = 0; j < before.length; j += draws.length)
        assert.deepEqual(before.slice(j, j + draws.length), draws);
    }
  }
  for (let i = 0; i < 96; i++) {
    const seed = i < 4 ? [0, 1, 2147483647, 0xffffffff][i] : Math.imul(i, 0x9e3779b9) >>> 0;
    const ng = i % 5, mode = i % 3 ? 'normal' : 'nightmare';
    const skip = [[], ['EDIT_WANDS_EVERYWHERE'], ['SHIELD', 'INVISIBILITY', 'GAMBLE'], ['MAP', 'LEGGY_FEET']][i % 4];
    const pickups = i % 4 ? Object.fromEntries(eligible.filter((_, j) => j % 3 === i % 3)
      .map((p, j) => [p.id, [1, 2, 3, 6, 128, 999][j % 6]])) : {};
    const deck = [seed, ng, pickups, skip, mode] as const;
    check(() => old.getPerkDeck(...deck), () => getPerkDeck(...deck));
    const first = i % 2 ? getPerkDeck(seed, ng, pickups, [], mode).length - 1 : i % 78;
    const gamble = [seed, ng, first, pickups, mode] as const;
    check(() => old.getGamblePerks(...gamble), () => getGamblePerks(...gamble), true);
    const site = [seed, ng, 1538.5 - i, i % 3 ? -241.5 : 10000215.75] as const;
    check(() => old.getAlwaysCasts(...site), () => alwaysCast(select, ...site));
  }
});

it('bounds exhausted Gamble pools and still wraps a single remaining choice', () => {
  const taken = Object.fromEntries(perkRules.map(r => [r.id, 999]));
  expect(getGamblePerks(1, 0, 3, taken)).toEqual({ perks: [], perkIndex: 3 });
  taken.GAMBLE = 0;
  expect(getGamblePerks(1, 0, 3, taken)).toEqual({ perks: [], perkIndex: 3 });
  taken.SHIELD = 0;
  expect(getGamblePerks(1, 0, 3, taken).perks).toEqual(['SHIELD', 'SHIELD']);
});

it('isolates each fork and leaves custom directories untouched', () => {
  const resolveInput = wandInputResolver(root, dirs);
  for (const [index, dir] of dirs.entries()) {
    const fork = index ? 'full' : 'classic';
    const alias = index ? 'noita-telescope-full-pixels' : 'noita-telescope';
    for (const module of ['enemy_config', 'spawn_function_config', 'perks']) {
      const id = resolveInput(alias + '/' + module + '.js');
      expect(id).toContain('/encounters/' + (module === 'perks' ? fork + '-perks.ts' : 'tables.ts?fork=' + fork));
      expect(resolveInput('./' + module + '.js', resolve(dir, 'spawn_functions.js'))).toBe(id);
      expect(resolveInput(resolve(dir, module + '.js'))).toBe(id);
    }
  }
  expect(wandInputResolver(root, [resolve(root, 'custom')])('noita-telescope/perks.js')).toBeUndefined();
});
