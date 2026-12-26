import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { wandInputResolver } from '../build_scripts/vite-wand-inputs';
import { nearbyShape } from '../src/telescope/spawn-lookups';
import { createWandTables } from '../src/worldgen/wands/tables.js';
import * as spells from '../src/worldgen/wands/spells.js';
import * as altars from '../src/worldgen/wands/altars.js';
import * as classicWands from '../lib/noita-telescope/js/wand_config.js';
import * as fullWands from '../lib/noita-telescope-vm/js/wand_config.js';
import * as classicSpells from '../lib/noita-telescope/js/spells.js';
import * as fullSpells from '../lib/noita-telescope-vm/js/spells.js';
import * as classicAltars from '../lib/noita-telescope/js/spawn_config.js';
import * as fullAltars from '../lib/noita-telescope-vm/js/spawn_config.js';

// Include the effect and return value of every probability callback. Plain
// JSON comparison would drop every function from these records.
function probabilities(value: unknown) {
  return JSON.parse(JSON.stringify(value, (_key, entry) => {
    if (typeof entry !== 'function') return entry;
    const gun = { prob_draw_many: 0.15, prob_unshuffle: 0.1 };
    const result = entry(gun);
    return { gun, result };
  }));
}

it.each([
  ['classic', classicWands, classicSpells, classicAltars],
  ['full', fullWands, fullSpells, fullAltars],
] as const)('keeps every ordered %s wand, raw spell weight and altar offset', (_, wands, roster, placements) => {
  const map = createWandTables();
  expect(map.GUN_NAMES).toEqual(wands.GUN_NAMES);
  expect(map.GUN_PROBS).not.toBe(createWandTables().GUN_PROBS);
  expect(probabilities(map.GUN_PROBS)).toEqual(probabilities(wands.GUN_PROBS));
  expect(map.WAND_TYPES).toEqual(wands.WAND_TYPES);
  expect(map.PREMADE_WANDS).toEqual(wands.PREMADE_WANDS);
  expect(map.WAND_SHAPES).toEqual(wands.WAND_SHAPES);
  expect(spells.ALL_SPELLS).toEqual(roster.ALL_SPELLS.map(value => ({ ...value })));
  const { ALL_SPELLS: _source, ...other } = roster;
  const { ALL_SPELLS: _map, ...rest } = spells;
  expect(rest).toEqual(other);
  expect({ ...altars }).toEqual({ ...placements });
});

it('visits exact ties in source order and chooses the last positive tie across decks', () => {
  const target = { actions_per_round: 1, shuffle_deck_when_empty: 0, deck_capacity: 3.5 };
  const shape = (id: number, deck: number) => [id, 0, 0, 0, 0, 0, 1, 0, deck, 0, 0];
  const score = (p: typeof target, s: readonly number[]) => 5 * Math.abs(p.deck_capacity - s[8]);
  let calls = 0;
  const rolls = { Random: () => [99, 33, 32, 0][calls++] };
  for (const decks of [[3, 4], [4, 3]]) {
    const shapes = decks.map((d, i) => shape(i, d));
    expect(nearbyShape(shapes, target, score, rolls)).toBe(shapes[1]);
  }
  expect(calls).toBe(0);
  target.deck_capacity = 3;
  const shapes = [3, 4, 3, 3, 3].map((d, i) => shape(i, d));
  expect(nearbyShape(shapes, target, score, rolls)).toBe(shapes[3]);
  expect(calls).toBe(3);
  // The caller falls back to the full scan for unfamiliar data or a tie
  // that can extend to a different action-count group.
  expect(nearbyShape([shape(1, 3)], target, score, rolls)).toBeUndefined();
  expect(nearbyShape([shape(0, 7)], target, score, rolls)).toBeUndefined();
  expect(calls).toBe(3);
});

it('checks every sprite against a full scan including all zero-distance RNG draws', () => {
  const shapes = createWandTables().WAND_SHAPES as number[][];
  const winners: number[][] = [], original: number[][] = [];
  for (const row of shapes) {
    const target = { actions_per_round: row[6], shuffle_deck_when_empty: row[7], deck_capacity: row[8] };
    const score = (_: typeof target, s: readonly number[]) => 2 * Math.abs(s[5] - row[5]) +
      20 * Math.abs(s[6] - row[6]) + 30 * Math.abs(s[7] - row[7]) + 5 * Math.abs(s[8] - row[8]) +
      Math.abs(s[9] - row[9]) + Math.abs(s[10] - row[10]);
    let calls = 0;
    const rng = { Random: () => (row[0] + calls++ * 67) % 101 };
    let best = -1;
    for (const s of shapes) if (score(target, s) === 0) {
      best = s[0];
      if (rng.Random() < 33) break;
    }
    original.push([best, calls]);
    calls = 0;
    const hit = nearbyShape(shapes, target, score, rng);
    winners.push([hit?.[0] ?? -1, calls]);
  }
  expect(winners).toEqual(original);
});

it('routes both scanner aliases and relative data imports while preserving custom forks', () => {
  const root = resolve('.'), dirs = ['noita-telescope', 'noita-telescope-vm'].map(f => resolve(root, 'lib', f, 'js'));
  const lookup = wandInputResolver(root, dirs);
  for (const [index, dir] of dirs.entries()) {
    const alias = index ? 'noita-telescope-full-pixels' : 'noita-telescope';
    const importedBy = resolve(dir, 'gun_generation.js');
    for (const [file, target] of [
      ['spells.js', 'spells.js'], ['spawn_config.js', 'altars.js'],
      ['wand_config.js', 'config.js?fork=' + (index ? 'full' : 'classic')],
    ]) {
      const expected = resolve(root, 'src/worldgen/wands', target).replaceAll('\\', '/');
      expect(lookup('./' + file, importedBy)).toBe(expected);
      expect(lookup(resolve(dir, file))).toBe(expected);
      expect(lookup(alias + '/' + file)).toBe(expected);
      expect(lookup('./' + file, resolve(root, 'other/module.js'))).toBeUndefined();
    }
  }
  const custom = wandInputResolver(root, [resolve(root, 'other'), dirs[1]]);
  expect(custom('noita-telescope/wand_config.js')).toBeUndefined();
  expect(custom('./spells.js', resolve(root, 'other/unlocks.js'))).toBeUndefined();
});
