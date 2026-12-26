/*! Adapted from noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
import { nearbyShape } from '../../telescope/spawn-lookups';
import { NollaPrng } from '../nolla';
import { roundRoll, type spellRolls } from './actions';
import { DRAW_MANY, MODIFIER, PROJECTILE, STATIC_PROJECTILE } from './spells.js';
import type { createWandTables } from './tables.js';

export type Tables = ReturnType<typeof createWandTables>;
export type WandDefinition = { type: string; cost: number; level: number; force_unshuffle: boolean };
type SpellLookup = ReturnType<typeof spellRolls>['GetRandomActionWithType'];
type Point = { x: number; y: number };
type Field = keyof Tables['GUN_PROBS']['normal'];
type Distribution = Tables['GUN_PROBS']['normal'][Field];
type Card = string | undefined;
type Gun = {
  x?: number; y?: number; cards: Card[]; level: number; cost: number;
  deck_capacity: number; actions_per_round: number; reload_time: number; shuffle_deck_when_empty: number;
  fire_rate_wait: number; spread_degrees: number; speed_multiplier: number;
  prob_unshuffle: number; prob_draw_many: number; mana_charge_speed: number; mana_max: number;
  force_unshuffle: number; is_rare: number; wand_type: string;
  name?: string; original_force_unshuffle?: number; grip?: Point; tip?: Point; sprite?: string;
  card_count?: number; always_casts?: Card[];
};
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const percent = (rng: NollaPrng) => rng.Random(0, 100);

function sample(table: Distribution, rng: NollaPrng, continuous: boolean) {
  // Cumulative totals are observable, lazy and specific to one scanner.
  if (table.totalProb === 0) for (const entry of table.probs) table.totalProb += entry.prob;
  let remaining = rng.Next() * table.totalProb;
  let choice = table.probs[table.probs.length - 1];
  for (const entry of table.probs) {
    if (remaining < entry.prob) { choice = entry; break; }
    remaining -= entry.prob;
  }
  const { min, max, mean, sharpness } = choice;
  return continuous ? rng.RandomDistributionF(min, max, mean, sharpness) : rng.RandomDistribution(min, max, mean, sharpness);
}

function spend(gun: Gun, rng: NollaPrng, profile: Tables['GUN_PROBS']['normal']) {
  const order: Field[] = ['reload_time', 'fire_rate_wait', 'spread_degrees', 'speed_multiplier'];
  for (let i = order.length - 1; i > 0; i--) {
    const j = rng.Random(0, i);
    [order[j], order[i]] = [order[i], order[j]];
  }
  // The order of the last two operations is rolled *before* spending.
  const drawFirst = !gun.force_unshuffle && rng.Random(0, 1) === 0;
  for (const key of order) {
    const value = sample(profile[key], rng, key === 'speed_multiplier');
    switch (key) {
      case 'reload_time':
        gun.reload_time = clamp(value, clamp(60 - 5 * gun.cost, 1, 240), 1024);
        gun.cost -= (60 - gun.reload_time) / 5;
        break;
      case 'fire_rate_wait':
        gun.fire_rate_wait = clamp(value, clamp(16 - gun.cost, -50, 50), 50);
        gun.cost -= 16 - gun.fire_rate_wait;
        break;
      case 'spread_degrees':
        gun.spread_degrees = clamp(value, clamp(gun.cost / -1.5, -35, 35), 35);
        gun.cost -= 16 - gun.spread_degrees;
        break;
      case 'speed_multiplier':
        gun.speed_multiplier = value;
        break;
    }
  }
  let limit = gun.cost / 5 + 6;
  if (gun.force_unshuffle) {
    limit = (gun.cost - 15) / 5;
    if (limit > 6) limit = 6 + (gun.cost - 45) / 10;
  }
  const capacity = clamp(sample(profile.deck_capacity, rng, false), 1, clamp(limit, 1, 20));
  gun.deck_capacity = capacity;
  gun.cost -= (capacity - 6) * 5;
  function shuffle() {
    const price = 15 + capacity * 5;
    if ((rng.Random(0, 1) === 1 || gun.force_unshuffle) && gun.cost >= price && capacity <= 9) {
      gun.shuffle_deck_when_empty = 0;
      gun.cost -= price;
    }
  }
  if (!drawFirst) shuffle();
  const prices = [0, 5 + capacity * 2, 15 + capacity * 3.5, 35 + capacity * 5, 45 + capacity * capacity];
  let max = 1;
  for (let i = 1; i < prices.length; i++) if (prices[i] <= gun.cost) max = i + 1;
  gun.actions_per_round = Math.floor(clamp(sample(profile.actions_per_round, rng, false), 1, Math.min(max, capacity)));
  gun.cost -= prices[gun.actions_per_round - 1];
  if (drawFirst) shuffle();
  if (gun.cost > 5 && rng.Random(0, 1000) < 995) {
    gun.deck_capacity += gun.cost / (gun.shuffle_deck_when_empty ? 5 : 10);
    gun.cost = 0;
  }
}

function stats(tables: Tables, rng: NollaPrng, kind: string, cost: number, level: number, force: boolean,
  noShuffle: boolean, position?: Point) {
  const better = kind === 'better';
  if (level === 1 && percent(rng) < 50) cost += 5;
  cost += rng.Random(-3, 3);
  const charge = () => 50 * level + rng.Random(-5, 5 * level);
  const mana = () => 50 + 150 * level + rng.Random(-5, 5) * 10;
  const gun: Gun = {
    ...position, cards: [], level, cost, deck_capacity: 0, actions_per_round: 0, reload_time: 0,
    shuffle_deck_when_empty: 1, fire_rate_wait: 0, spread_degrees: 0, speed_multiplier: 0,
    prob_unshuffle: 0.1, prob_draw_many: 0.15, mana_charge_speed: charge(), mana_max: mana(),
    force_unshuffle: 0, is_rare: 0, wand_type: kind,
  };
  if (percent(rng) < 20) {
    gun.mana_charge_speed = charge() / 5;
    gun.mana_max = mana() * 3;
    if (better) gun.mana_charge_speed = Math.max(10, gun.mana_charge_speed);
  }
  if (!better) {
    if (percent(rng) < 15) {
      gun.mana_charge_speed = charge() * 5;
      gun.mana_max = mana() / 3;
    }
    gun.mana_charge_speed = Math.max(10, gun.mana_charge_speed);
    gun.mana_max = Math.max(50, gun.mana_max);
  }
  if (percent(rng) < 15 + level * 6) gun.force_unshuffle = 1;
  if (percent(rng) < 5) {
    gun.is_rare = 1;
    gun.cost += 65;
  }
  spend(gun, rng, better ? tables.GUN_PROBS.better : tables.GUN_PROBS.normal);
  gun.name = better ? tables.GUN_NAMES[rng.Random(0, tables.GUN_NAMES.length - 1)] + ' Wand' : 'Wand';
  if (force || noShuffle) gun.shuffle_deck_when_empty = 0;
  gun.original_force_unshuffle = force ? 1 : 0;
  if (rng.Random(0, 10000) <= 9999) gun.deck_capacity = clamp(gun.deck_capacity, 2, 26);
  if (gun.deck_capacity <= 1) gun.deck_capacity = 2;
  if (gun.reload_time >= 60) {
    do { gun.actions_per_round++; } while (percent(rng) < 70);
    if (percent(rng) < 50) {
      const low = roundRoll(gun.actions_per_round), high = roundRoll(gun.deck_capacity);
      let next = gun.deck_capacity;
      for (let i = 0; i < 6; i++) next = Math.min(next, rng.Random(low, high));
      gun.actions_per_round = next;
    }
  }
  gun.actions_per_round = clamp(gun.actions_per_round, 1, gun.deck_capacity);
  return gun;
}

function sprite(gun: Gun, shapes: Tables['WAND_SHAPES'], rng: NollaPrng) {
  const target = {
    actions_per_round: clamp(gun.actions_per_round - 1, 0, 2),
    shuffle_deck_when_empty: clamp(gun.shuffle_deck_when_empty, 0, 1),
    deck_capacity: clamp((gun.deck_capacity - 3) / 3, 0, 7),
  };
  const wait = clamp((gun.fire_rate_wait + 5) / 7 - 1, 0, 4);
  const spread = clamp((gun.spread_degrees + 5) / 5 - 1, 0, 2);
  const reload = clamp((gun.reload_time + 5) / 25 - 1, 0, 2);
  const score = (t: typeof target, s: readonly number[]) =>
    Math.abs(wait - s[5]) * 2 + Math.abs(t.actions_per_round - s[6]) * 20 +
    Math.abs(t.shuffle_deck_when_empty - s[7]) * 30 + Math.abs(t.deck_capacity - s[8]) * 5 +
    Math.abs(spread - s[9]) + Math.abs(reload - s[10]);
  let shape = nearbyShape(shapes, target, score, rng);
  // Fractional multicast and uncommon distant matches use ordered scoring.
  if (!shape) {
    let best = 1000;
    for (const candidate of shapes) {
      const diff = score(target, candidate);
      if (diff > best) continue;
      shape = candidate;
      best = diff;
      if (diff === 0 && percent(rng) < 33) break;
    }
  }
  if (!shape) throw Error('Missing wand shapes');
  gun.grip = { x: shape[1], y: shape[2] };
  gun.tip = { x: shape[3], y: shape[4] };
  gun.sprite = 'wand_' + String(shape[0]).padStart(4, '0');
}

function cards(gun: Gun, seed: number, rng: NollaPrng, action: SpellLookup) {
  const tier = gun.level - 1, capacity = gun.deck_capacity;
  function spell(type: number, offset: number, level = tier) {
    const picked = action(gun.x!, gun.y!, level, type, seed, offset);
    return picked ? picked.name : undefined;
  }
  // The initial quality and card count are replaced later. The draws still
  // advance the same stream used for every remaining stat and spell choice.
  if (percent(rng) < 7) rng.Random(20, 50);
  rng.Random(1, 3);
  let projectile = spell(PROJECTILE, 0);
  percent(rng);
  if (percent(rng) < 10 || gun.is_rare) rng.Random(1, 2);
  const quality = rng.Random(5, 45);
  let count = clamp(rng.Random(roundRoll(0.51 * capacity), roundRoll(capacity)), 1, capacity - 1);
  gun.card_count = count;
  const varied = percent(rng) < gun.level * 10 - 5;
  let hasDraw = false;
  if (percent(rng) < 4 || gun.is_rare) {
    const roll = percent(rng);
    hasDraw = roll >= 77 && roll < 85;
    const kind = roll < 85 ? MODIFIER : roll < 93 ? STATIC_PROJECTILE : PROJECTILE;
    gun.always_casts = [spell(kind, 666, gun.level)];
  } else gun.always_casts = [];

  const better = gun.wand_type === 'better';
  if (better || percent(rng) < 50) {
    if (!better) {
      let level = tier;
      while (rng.Random(1, 10) === 10) projectile = spell(PROJECTILE, 0, ++level);
    }
    if (count < 3) {
      if (count > 1 && percent(rng) < 20) { gun.cards.push(spell(MODIFIER, 2)); count--; }
    } else {
      if (percent(rng) < 40) { gun.cards.push(spell(DRAW_MANY, 1)); count--; }
      if (count > 3 && percent(rng) < 40) { gun.cards.push(spell(DRAW_MANY, 1)); count--; }
      if (percent(rng) < 80) { gun.cards.push(spell(MODIFIER, 2)); count--; }
    }
    for (let i = 0; i < Math.floor(count); i++) gun.cards.push(projectile);
    return;
  }
  for (let i = 0; i < Math.floor(count); i++) {
    if (percent(rng) < quality && count > 2) {
      if (!hasDraw && gun.actions_per_round === 1) {
        gun.cards.push(spell(DRAW_MANY, i + 1));
        hasDraw = true;
      } else gun.cards.push(spell(percent(rng) < 83 ? MODIFIER : DRAW_MANY, i + 1));
    } else {
      gun.cards.push(projectile);
      if (varied) projectile = spell(PROJECTILE, i + 1);
    }
  }
}

export function gunRolls(tables: Tables, action: SpellLookup) {
  function generateGun(seed: number, ng: number, kind: string, cost: number, level: number,
    force: boolean, x: number, y: number, noShuffle = false) {
    const rng = new NollaPrng(0);
    rng.SetRandomSeed(seed + ng, x, y);
    const gun = stats(tables, rng, kind, cost, level, force, noShuffle, { x, y });
    // Exact shape matches consume random draws. Better wands resolve the
    // sprite after their spells and ordinary wands resolve it before them.
    if (kind === 'better') cards(gun, seed, rng, action);
    sprite(gun, tables.WAND_SHAPES, rng);
    if (kind !== 'better') cards(gun, seed, rng, action);
    return gun;
  }
  return { generateGun };
}

// Standalone inspection has no spell sites and is absent from scanner bundles.
export function standaloneGun(tables: Tables, state: number, name: string) {
  const type = (tables.WAND_TYPES as Record<string, WandDefinition>)[name];
  const rng = new NollaPrng(state);
  rng.Prev();
  const gun = stats(tables, rng, type.type, type.cost, type.level, type.force_unshuffle, false);
  sprite(gun, tables.WAND_SHAPES, rng);
  return gun;
}
