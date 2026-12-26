/*! Adapted from noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
import { NollaPrng } from '../nolla';
import { chooseSpell } from '../../telescope/spawn-lookups';
import { ALL_SPELLS } from './spells.js';

// The game uses positive half-to-even and ordinary Math.round for negative ties.
export function roundRoll(n: number) {
  return n % 1 === 0.5 && Math.floor(n) % 2 === 0 ? Math.floor(n) : Math.round(n);
}
function roundFar(n: number) {
  const magnitude = Math.abs(n);
  if (magnitude < 1e6 || magnitude >= 1e8) return n;
  const step = magnitude < 1e7 ? 10 : 100;
  return roundRoll(n / step) * step;
}
function depthTier(y: number) {
  const depth = Math.floor(y / 512);
  if (depth <= 3) return 0;
  if (depth <= 6) return 1;
  if (depth <= 12) return 2;
  if (depth <= 16) return 3;
  if (depth <= 20) return 4;
  if (depth <= 24) return 5;
  if (depth <= 33) return 6;
  return depth > 35 ? 7 : 0;
}

export type Perks = { greedCurse?: boolean; noMoreShuffle?: boolean };
export type SpellState = {
  full: boolean;
  enabled(): boolean[];
  potion(seed: number, ng: number, x: number, y: number, type: string, mode: string): unknown;
};
const treasures = ['kammi', 'kuu', 'ukkoskivi', 'paha_silma', 'kiuaskivi', 'runestone', 'chaos_die', 'shiny_orb'];
export const stones = ['light', 'fire', 'magma', 'weight', 'emptiness', 'edges', 'metal'];

export function spellRolls(state: SpellState) {
  // Spell sites use the base world plus a slot-specific offset, even in NG+.
  function pick(seed: number, x: number, y: number, tier: number, typed: boolean, type: number) {
    const level = Math.min(tier, 10);
    const rng = new NollaPrng(0);
    rng.SetRandomSeed(seed, x, y);
    const draw = rng.Next();
    if (!Number.isInteger(level) || level < 0) return '';
    return chooseSpell(ALL_SPELLS, state.enabled(), level, typed, type, draw);
  }
  function GetRandomActionWithType(x: number, y: number, tier: number, type: number, seed: number, offset = 0) {
    const spell = pick(seed + offset, x, y, tier, true, type);
    return typeof spell === 'string' ? '' : spell;
  }
  function GetRandomAction(seed: number, _ng: number, x: number, y: number, tier: number, offset = 0) {
    const spell = pick(seed + offset, x, y, tier || depthTier(y), false, 0);
    return typeof spell === 'string' ? spell : '';
  }
  function generateShopItem(seed: number, ng: number, x: number, y: number, tier: number, offset = 0) {
    return { type: 'item', item: 'spell', spell: GetRandomAction(seed, ng, x, y, tier, offset), x, y };
  }
  function looseSpell(rng: NollaPrng, eligible: 'can_spawn' | 'can_spawn_in_boxes') {
    // Rejected rolls matter to subsequent chest and utility-box contents.
    const enabled = state.enabled();
    for (let attempts = 0; ; attempts++) {
      const slot = rng.Random(1, ALL_SPELLS.length) - 1;
      if (enabled[slot] && ALL_SPELLS[slot]?.[eligible]) return ALL_SPELLS[slot].name;
      // A corrupt transferred mask or fixed RNG state must not hang a worker.
      if (rng.Seed === 2147483647 ||
          (attempts === 32 && !ALL_SPELLS.some((spell, i) => enabled[i] && spell[eligible]))) return '';
    }
  }
  const MakeRandomSpell = (rng: NollaPrng) => looseSpell(rng, 'can_spawn');
  function MakeRandomUtilitySpell(rng: NollaPrng) {
    return { type: 'item', item: 'spell', spell: looseSpell(rng, 'can_spawn_in_boxes') };
  }

  function generateUtilityBox(seed: number, ng: number, x: number, y: number, perks: Perks = {}, mode = 'normal') {
    const rng = new NollaPrng(0);
    rng.SetRandomSeed(seed + ng, roundFar(x) + 509.7, (state.full ? y : roundFar(y)) + 683.1);
    const items: unknown[] = [];
    const item = (name: string) => items.push({ type: 'item', item: name, x, y });
    let remaining = 1;
    while (remaining-- > 0) {
      const roll = rng.Random(1, 100);
      if (roll <= 2) item('bomb');
      else if (roll <= 5) item(rng.Random(0, 100) > 98 ? 'refresh_mimic' : 'spell_refresh');
      else if (roll <= 11) {
        const kind = treasures[rng.Random(0, treasures.length - 1)];
        if (kind === 'runestone') item('runestone_' + stones[rng.Random(0, stones.length - 1)]);
        else if (kind === 'chaos_die' && !state.enabled()[363]) items.push(state.potion(seed, ng, x, y - 10, 'normal', mode));
        else if (kind === 'chaos_die' && perks.greedCurse) item('greed_die');
        else if (kind === 'shiny_orb' && perks.greedCurse) item('greed_orb');
        else item(kind);
      } else if (roll <= 97) {
        const count = rng.Random(0, 100);
        const amount = count <= 40 ? 2 : count <= 60 ? 3 : count <= 77 ? 4 : count <= 90 ? 5 : 6;
        for (let i = 1; i <= amount; i++) {
          const jitter = rng.Random(-5, 5);
          items.push({ ...MakeRandomUtilitySpell(rng), x: x + (i - amount / 2) * 8, y: y - 4 + jitter });
        }
      } else remaining += roll <= 99 ? 2 : 3;
    }
    return { type: 'utility_box', items, x, y };
  }
  return { GetRandomActionWithType, GetRandomAction, generateShopItem, MakeRandomSpell, MakeRandomUtilitySpell, generateUtilityBox };
}
