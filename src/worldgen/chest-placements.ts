/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { POI } from '../telescope/telescope-adapter';
import { getWorldSize } from './biome-layout';
import { NollaPrng } from './nolla';

type Perks = Record<string, unknown>;
type Rules = {
  full: boolean;
  settings: { date: { month: number; day: number } | null };
  types: Record<string, unknown>;
  wand(seed: number, ng: number, x: number, y: number, type: unknown, offset: boolean, noShuffle: boolean): POI;
  shop(seed: number, ng: number, x: number, y: number, tier: number, offset: number): POI;
  potion(seed: number, ng: number, x: number, y: number, kind: string, mode: string): POI;
  pouch(seed: number, ng: number, x: number, y: number): POI;
  spell(random: NollaPrng): string;
  dieUnlocked(): boolean;
  round(n: number): number;
  duplicate(a: POI, b: POI): boolean;
};

const standardWands = ['wand_level_01', 'wand_unshuffle_01', 'wand_level_02', 'wand_unshuffle_02',
  'wand_level_03', 'wand_unshuffle_03', 'wand_level_04', 'wand_unshuffle_04'];
const greatWands = ['wand_level_04', 'wand_unshuffle_04', 'wand_level_05', 'wand_unshuffle_05',
  'wand_level_06', 'wand_unshuffle_06', 'wand_level_06', 'wand_level_10'];
const artifacts = ['kammi', 'kuu', 'ukkoskivi', 'paha_silma', 'kiuaskivi', 'runestone', 'chaos_die', 'shiny_orb'];
const stones = ['light', 'fire', 'magma', 'weight', 'emptiness', 'edges', 'metal'];
// Each pair is the altar Y and its spell tier. The final shop is center-only.
const normal = [[1410, 0], [2946, 1], [4994, 2], [6530, 2], [8578, 3], [10626, 4], [13181, 6]];
const plus = [normal[0], normal[1], normal[3], normal[5], normal[6]];
const nightmare = [normal[0], [3970, 2], normal[3], normal[5], normal[6]];

function item(item: string, x: number, y: number): POI {
  return { type: 'item', item, x, y };
}

function wandIndex(roll: number) {
  if (roll <= 50) return roll <= 25 ? 0 : 1;
  if (roll <= 90) return roll <= 75 ? 2 : 3;
  if (roll <= 98) return roll <= 96 ? 4 : 5;
  return roll === 99 ? 6 : 7;
}

function heart(roll: number, great: boolean) {
  if (roll <= 89) return !great && roll === 89 ? 'heart_mimic' : 'heart';
  return roll <= 99 ? 'heart_bigger' : 'full_heal';
}

// Each nugget consumes two position draws. Only discard the trailing
// positions when no subsequent loot can observe this local stream.
function nuggets(random: NollaPrng, count: number, amount: number, advance: boolean) {
  if (advance) for (let i = 0; i < count; i++) { random.Next(); random.Next(); }
  return count * amount;
}

function gold(random: NollaPrng, more: boolean) {
  const size = random.Random(0, 100), roll = random.Random(0, 100);
  const small = size <= 80 ? 7 : size <= 95 ? 10 : 20;
  if (roll <= 99) {
    const big = roll > 30 && roll <= 80 ? 50 : roll <= 95 ? 200 : 1000;
    return nuggets(random, 1, big, more) + nuggets(random, small, 10, more);
  }
  let total = nuggets(random, random.Random(1, 3), 50, true);
  if (random.Random(0, 100) > 50) total += nuggets(random, random.Random(1, 3), 200, true);
  if (random.Random(0, 100) > 80) total += nuggets(random, random.Random(1, 3), 1000, more);
  return total + nuggets(random, small, 10, more);
}

// Compact in place once all rolls have finished. Great chests stack
// duplicate amounts by count alone. Standard chests add the gold too.
function finish(items: POI[], equal: Rules['duplicate'], great: boolean) {
  if (items.length < 2) return items;
  let end = 1;
  outer: for (let i = 1; i < items.length; i++) {
    const entry = items[i];
    for (let j = 0; j < end; j++) {
      const first = items[j];
      if (!equal(first, entry)) continue;
      if (!great && first.amount && entry.amount) first.amount += entry.amount;
      first.count = (first.count || 1) + 1;
      continue outer;
    }
    items[end++] = entry;
  }
  items.length = end;
  return items;
}

export function createChestPlacements(r: Rules) {
  function artifact(random: NollaPrng, items: POI[], seed: number, ng: number, x: number, y: number,
    perks: Perks, mode: string) {
    let name = artifacts[random.Random(0, artifacts.length - 1)];
    if (name === 'runestone') name += '_' + stones[random.Random(0, stones.length - 1)];
    else if (name === 'chaos_die') {
      if (!r.dieUnlocked()) {
        items.push(item('blocked_by_unlock', x, y), r.potion(seed, ng, x, y - 12, 'normal', mode));
        return;
      }
      if (perks.greedCurse) name = 'greed_die';
    } else if (name === 'shiny_orb' && perks.greedCurse) name = 'greed_orb';
    items.push(item(name, x, y));
  }

  function chest(seed: number, ng: number, x: number, y: number, perks: Perks, mode: string, great: boolean): POI {
    const random = new NollaPrng(0), items: POI[] = [];
    // Only the classic fork rounds the Y seed at large coordinates.
    const rx = r.round(x), ry = r.full ? y : r.round(y);
    random.SetRandomSeed(seed + ng, great ? rx : rx + 509.7, great ? ry : ry + 683.1);
    let pending = 1;
    if (great && random.Random(0, 100000) >= 100000) {
      items.push(item(random.Random(0, 1000) === 999 ? 'true_orb' : 'sampo', x, y));
      pending = 0;
    }
    while (pending > 0) {
      pending--;
      const draw = random.Random(1, 100);
      if (draw > 98) { pending += great || draw === 100 ? 3 : 2; continue; }
      if (great) {
        if (draw <= 10) {
          const normal = random.Random(0, 100) <= 30;
          const pair = r.potion(seed, ng, x, y, normal ? 'normal' : 'secret', mode);
          items.push(pair, pair, r.potion(seed, ng, x, y, normal ? 'secret' : 'random', mode));
        } else if (draw <= 15) {
          items.push({ type: 'item', item: 'gold', amount: 1000, x, y });
        } else if (draw <= 18) {
          items.push(item(random.Random(1, 30) === 30 ? 'kakkakikkare' : 'vuoksikivi', x, y));
        } else if (draw <= 39) {
          const type = greatWands[wandIndex(random.Random(0, 100))];
          items.push(r.wand(seed, ng, x, y, r.types[type], false, !!perks.noMoreShuffle));
        } else if (draw <= 60) {
          items.push(item(heart(random.Random(0, 100), true), x, y));
        } else pending += 2;
      } else if (draw <= 7) {
        items.push(item('bomb', x, y));
      } else if (draw <= 40) {
        items.push({ type: 'item', item: 'gold', amount: gold(random, pending > 0), x, y });
      } else if (draw <= 50) {
        const roll = random.Random(0, 100);
        if (roll > 94 && roll <= 98) items.push(r.pouch(seed, ng, x + 510, y + 683));
        else {
          const kind = roll <= 94 ? 'normal' : random.Random(0, 100) <= 98 ? 'secret' : 'random';
          items.push(r.potion(seed, ng, x + 510, y + 683, kind, mode));
        }
      } else if (draw <= 54) {
        items.push(item(random.Random(0, 100) <= 98 ? 'spell_refresh' : 'refresh_mimic', x, y));
      } else if (draw <= 60) {
        artifact(random, items, seed, ng, x, y, perks, mode);
      } else if (draw <= 65) {
        const roll = random.Random(0, 100);
        const cards = roll <= 50 ? 1 : roll <= 70 ? 2 : roll <= 80 ? 3 : roll <= 90 ? 4 : 5;
        for (let i = 0; i < cards; i++) {
          random.Next();
          items.push({ type: 'item', item: 'spell', spell: r.spell(random), x, y });
        }
      } else if (draw <= 84) {
        const type = standardWands[wandIndex(random.Random(0, 100))];
        items.push(r.wand(seed, ng, x, y, r.types[type], true, !!perks.noMoreShuffle));
      } else if (draw <= 95) items.push(item(heart(random.Random(0, 100), false), x, y));
      else items.push({ type: 'item', item: 'gold', amount: 200, x, y });
    }
    return { type: great ? 'great_chest' : 'chest', items: finish(items, r.duplicate, great), x, y };
  }

  function generateChest(seed: number, ng: number, x: number, y: number, perks: Perks = {}, mode = 'normal') {
    return chest(seed, ng, x, y, perks, mode, false);
  }

  function generateGreatChest(seed: number, ng: number, x: number, y: number, perks: Perks = {}, mode = 'normal') {
    return chest(seed, ng, x, y, perks, mode, true);
  }

  function spawnChest(seed: number, ng: number, x: number, y: number, tower = false, perks: Perks = {}, mode = 'normal') {
    const rate = tower || perks.greedCurse ? 100 : 2000;
    const great = new NollaPrng(0).ProceduralRandomi(seed + ng, x, y, 1, rate) >= rate - 1;
    return chest(seed, ng, x, y, perks, mode, great);
  }

  function spawnHeart(seed: number, ng: number, x: number, y: number, _biome: string, perks: Perks = {}, mode = 'normal') {
    const date = r.settings.date, random = new NollaPrng(0);
    const roll = random.ProceduralRandom(seed + ng, x, y);
    if (roll > (date?.month === 2 && date.day === 14 ? 0.35 : 0.7)) return item('heart', x, y);
    if (roll <= 0.3) return null;
    if (random.ProceduralRandomi(seed + ng, x + 45, y - 2123, 1, 100) <= 90 || y < 1536) {
      return chest(seed, ng, x, y, perks, mode, random.Random(1, 1000) >= 1000);
    }
    return item(random.Random(1, 100) <= 95 ? 'mimic' : 'chest_leggy', x, y);
  }

  function generateHolyMountainShops(seed: number, ng: number, pw: number, perks: Perks = {}, mode = 'normal') {
    const output: POI[] = [], rows = ng > 0 ? plus : mode === 'nightmare' ? nightmare : normal;
    const dx = pw * 512 * getWorldSize(ng > 0, mode);
    // Pacifist chests precede all shops, even in parallel worlds.
    for (let i = 0; i < rows.length - 1; i++) {
      const reward = generateChest(seed, ng, -78 + dx, rows[i][0] - 39, perks, mode);
      reward.type = 'pacifist_chest';
      reward.biome = 'temple_altar';
      output.push(reward);
    }
    const random = new NollaPrng(0);
    // EXTRA_SHOP_ITEM stacks at most five times. Ignore malformed counts.
    const extra = perks.extraShopItems;
    const count = 5 + (typeof extra === 'number' && Number.isInteger(extra) && extra > 0 && extra <= 5 ? extra : 0);
    const spacing = 132 / count;
    for (let i = 0; i < rows.length - (pw === 0 ? 0 : 1); i++) {
      const [base, tier] = rows[i], y = base - 15, x = (i === rows.length - 1 ? 2261 : -331) + dx;
      random.SetRandomSeed(seed + ng, x, y);
      const sale = random.Random(0, count - 1), wands = random.Random(0, 100) > 50, items = [];
      for (let j = 0; j < count; j++) {
        const px = x + j * spacing;
        if (wands) {
          // Roll on the unrounded position, then build at integer coordinates.
          const shuffle = random.ProceduralRandomi(seed + ng, px, y, 0, 100) <= 50;
          const name = (shuffle ? 'wand_level_0' : 'wand_unshuffle_0') + Math.max(1, tier);
          const wand = r.wand(seed, ng, Math.round(px), y, r.types[name], false, !!perks.noMoreShuffle);
          if (j === sale) wand.is_sale = true;
          items.push(wand);
        } else {
          const sx = Math.fround(px);
          items.push(r.shop(seed, ng, sx, y - 30, tier, 0), r.shop(seed, ng, sx, y, tier, 0));
        }
      }
      output.push({ type: 'holy_mountain_shop', items, x, y, biome: 'temple_altar' });
    }
    return output;
  }

  return { spawnHeart, spawnChest, generateChest, generateGreatChest, generateHolyMountainShops };
}
