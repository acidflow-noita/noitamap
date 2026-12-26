/*! Adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See ../wands/LICENSE.txt. */
import { NollaPrng } from '../nolla';
import { MODIFIER, STATIC_PROJECTILE, PROJECTILE, UTILITY } from '../wands/spells.js';
import { perkRules } from './perk-table';

type Pickups = Readonly<Record<string, number>>;
type PickSpell = (x: number, y: number, level: number, type: number, seed: number, offset: number) => { name: string } | '';
const presets = ['DAMAGE', 'CRITICAL_HIT', 'HOMING', 'SPEED', 'ACID_TRAIL', 'SINEWAVE'];

export function getPerkDeck(seed: number, ng: number, pickups: Pickups = {}, ignore: readonly string[] = [], mode = 'normal') {
  const rng = new NollaPrng(0);
  rng.SetRandomSeed(seed + ng, 1, 2);
  const deck: number[] = [];
  for (let i = 0; i < perkRules.length; i++) {
    const rule = perkRules[i];
    if ((ignore.length && ignore.includes(rule.id)) || (mode === 'nightmare' && rule.id === 'INVISIBILITY')) continue;
    let copies = 1;
    if (rule.distance) {
      // Both draws count when a perk overrides its pool size. Rare stackable
      // perks still consume the copy-count draw, with a range of 1 to 1.
      let limit = rng.Random(1, 2);
      if (rule.pool) limit = rng.Random(1, rule.pool);
      copies = rng.Random(1, rule.rare ? 1 : limit);
    }
    while (copies-- > 0) deck.push(i);
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rng.Random(0, i), first = deck[i];
    deck[i] = deck[j];
    deck[j] = first;
  }

  // Test positions in the original shuffle, including duplicate slots that
  // themselves get removed. Picked perks keep their positions as empty slots.
  const result: string[] = [];
  slots: for (let i = 0; i < deck.length; i++) {
    const index = deck[i], rule = perkRules[index];
    const start = Math.max(0, i - rule.distance);
    for (let j = i - 1; j >= start; j--) if (deck[j] === index) continue slots;
    const taken = pickups[rule.id];
    result.push(taken > 0 && (!rule.distance || taken >= rule.limit) ? '' : rule.id);
  }
  return result;
}

export function getGamblePerks(seed: number, ng: number, perkIndex: number, pickups: Pickups = {}, mode = 'normal') {
  const deck = getPerkDeck(seed, ng, pickups, [], mode);
  const perks: string[] = [];
  // Both draws use the same deterministic deck. Two passes suffice even if
  // only one choice remains. A completely exhausted pool yields no perks.
  for (let n = 0; n < 2 * deck.length && perks.length < 2; n++) {
    const perk = deck[perkIndex++];
    if (perkIndex >= deck.length) perkIndex = 0;
    if (perk !== '' && perk !== 'GAMBLE') perks.push(perk);
  }
  return { perks, perkIndex };
}

export function alwaysCast(pickSpell: PickSpell, seed: number, ng: number, x: number, y: number) {
  const rng = new NollaPrng(0);
  rng.SetRandomSeed(seed + ng, x, y);
  const choice = presets[rng.Random(1, presets.length) - 1];
  if (rng.Random(1, 100) > 50) return choice;
  const roll = rng.Random(1, 100);
  const kind = roll <= 86 ? MODIFIER : roll <= 93 ? STATIC_PROJECTILE : roll < 100 ? PROJECTILE : UTILITY;
  const spell = pickSpell(x, y, 6, kind, seed, 666);
  return spell ? spell.name : undefined;
}
