/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import { allowEnemySpawn, enemyRoll, placeEnemyGroup } from '../telescope/enemy-placement';
import { shortEntity } from '../telescope/spawn-lookups';
import type { POI } from '../telescope/telescope-adapter';
import { NollaPrng } from './nolla';
import type { GenerateWand } from './room-placements';

type Choice = Parameters<typeof placeEnemyGroup>[4];
type Entry = Choice & { prob: number; ngpluslevel?: number; spawn_check?: string };
type Perks = Record<string, unknown>;
type Calendar = { month: number; day: number };
const noDate = { month: 0, day: 0 };
export interface EnemyRules {
  full: boolean;
  settings: { showEnemies: boolean; excludeTaikasauva?: boolean; date: Calendar | null };
  enemies: Record<string, Record<string, readonly Entry[]>>;
  towers: readonly string[];
  generate: GenerateWand;
  nightmare(seed: number, ng: number, x: number, y: number, entity: string, perks: Perks): POI | null;
  round(n: number): number;
}

export const enemyLists = new Map(Object.entries({
  spawn_mouth: 'mouth', spawn_small_enemies: 'small', spawn_big_enemies: 'big',
  spawn_small_enemies2: 'small', spawn_big_enemies2: 'big',
  spawn_unique_enemy: 'unique', spawn_unique_enemy2: 'unique2', spawn_unique_enemy3: 'unique3',
  spawn_large_enemies: 'large', spawn_turret: 'turret', spawn_ghost_crystal: 'ghost_crystal',
  spawn_nest: 'nest', spawn_fungi: 'fungi', spawn_robots: 'robots', spawn_scavengers: 'scavengers',
  spawn_scavenger_party: 'scavenger_party', spawn_fish: 'fish', spawn_scorpions: 'scorpions', spawn_scorpion: 'scorpions',
}));
const towerLists = new Set(['small', 'big', 'unique', 'unique2', 'unique3', 'nest', 'fungi']);
const west = new Set(['crypt', 'pyramid', 'wizardcave', 'the_end', 'the_sky']);
const rainforest = new Set(['rainforest', 'rainforest_open', 'rainforest_dark']);

function available(check: string | undefined, date: Calendar) {
  if (check === 'christmas') return date.month === 12 && date.day >= 24 && date.day <= 26;
  if (check === 'august24') return date.month === 8 && date.day === 24;
  if (check === 'jussi') return date.month === 6 && date.day >= 19 && date.day <= 25;
  return true;
}

// The input lists are static. Keep only the last NG+/calendar state per
// list. Preserve the order of both floating point passes, even for zeroes.
type Pool = { ng: number; month: number; day: number; total: number; entries: Entry[] };
const pools = new WeakMap<readonly Entry[], Pool>();

function choose(list: readonly Entry[], date: Calendar, ng: number, draw: number) {
  let pool = pools.get(list);
  if (!pool || pool.ng !== ng || pool.month !== date.month || pool.day !== date.day) {
    let total = 0;
    const entries = [];
    for (const entry of list) {
      if (entry.ngpluslevel !== undefined && ng < entry.ngpluslevel || !available(entry.spawn_check, date)) continue;
      total += entry.prob;
      entries.push(entry);
    }
    pool = { ng, month: date.month, day: date.day, entries, total };
    pools.set(list, pool);
  }
  let remaining = draw * pool.total;
  for (const entry of pool.entries) {
    if (remaining <= entry.prob) return entry;
    remaining -= entry.prob;
  }
}

export function singleEnemy(entity: string, x: number, y: number): POI {
  return { type: 'enemies', items: [{ type: 'entity', entity, x, y }], x, y };
}

export function createEnemyCallbacks(r: EnemyRules) {
  function spawnWithRandomOffset(seed: number, ng: number, x: number, y: number, choice: Choice,
    dx = 5, dy = 5, mode = 'normal', perks: Perks = {}, biome = '', callback = '') {
    const items: POI[] = [], random = new NollaPrng(0);
    let wand = false;
    if (mode === 'nightmare') {
      random.SetRandomSeed(seed + ng, x + dx, y + dy);
      random.Next(); // Perk roll precedes the wand roll.
      wand = random.Random(1, 20) === 1;
    }
    // Every jitter draw reseeds. Regular groups need no setup draw.
    placeEnemyGroup(random, seed + ng, x + dx, y + dy, choice, biome, callback, (path, px, py, primary) => {
      if (primary) {
        if (wand) {
          const item = r.nightmare(seed, ng, px, py, path, perks);
          if (item) items.push(item);
          else wand = false;
        }
        if (path.includes('wand_ghost')) wand = true;
      }
      if (r.settings.showEnemies || primary && wand) {
        items.push({ type: 'entity', entity: shortEntity(path), x: px, y: py });
      }
    });
    return items;
  }

  function group(map: { pixels?: Uint32Array }, biome: string, callback: string, key: string,
    seed: number, ng: number, x: number, y: number, perks: Perks, mode: string, openPath?: boolean): POI | null {
    const ghost = key === 'small' && biome === 'wandcave';
    if (!r.settings.showEnemies && !ghost && (mode !== 'nightmare' || key === 'mouth')) return null;
    const random = new NollaPrng(0);
    if (biome.includes('tower') && towerLists.has(key)) {
      const index = random.ProceduralRandomi(seed + ng, x, y, 1, r.towers.length);
      return singleEnemy(r.towers[index - 1], x, y);
    }
    const list = r.enemies[biome]?.[key];
    if (!list) return null;
    if ((biome === 'excavationsite' || biome === 'coalmine' && openPath) &&
        (callback === 'spawn_small_enemies' || callback === 'spawn_big_enemies')) {
      random.SetRandomSeed(seed + ng, x, y);
      if (!allowEnemySpawn(map, biome, callback, x, y, enemyRoll(random), openPath)) return null;
    }
    if (key === 'mouth') {
      if (biome !== 'meat') return null;
      random.SetRandomSeed(seed + ng, x, y);
      x += 5 + random.Random(-10, 10);
      y += 5 + random.Random(-10, 10);
    } else if (key === 'nest') {
      if (biome === 'excavationsite') { x += 4; y += 8; }
      else if (biome === 'coalmine' || biome === 'coalmine_alt') x += 4;
    } else if (key === 'unique' || key === 'large' || key === 'ghost_crystal') {
      // The vertical worlds bind the same the_end.lua trap offsets.
      if (west.has(biome)) x--;
      if (key === 'unique' && rainforest.has(biome)) y += 12;
    }

    const choice = choose(list, r.settings.date ?? noDate, ng, random.ProceduralRandom(seed + ng, x, y));
    if (!choice || !choice.entity && !choice.entities?.length) return null;
    const items = spawnWithRandomOffset(seed, ng, x, y, choice, 5, 5, mode, perks, biome, callback);
    if (!items.length) return null;
    if (!ghost) return { type: 'enemies', items, x, y, biome };
    if (!r.full && r.settings.excludeTaikasauva) return null;
    const last = items[items.length - 1];
    const wand = r.generate(seed, ng, r.round(last.x), r.round(last.y), 'wand_level_03', perks);
    if (wand) wand.name = 'Taikasauva';
    return wand;
  }

  return { spawnWithRandomOffset, group };
}
