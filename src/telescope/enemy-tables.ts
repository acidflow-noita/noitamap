import { shortEntity } from './spawn-lookups';

type Entry = {
  prob: number; entity?: string; entities?: unknown[]; min_count?: number; max_count?: number;
  ngpluslevel?: number; spawn_check?: string; offset_x?: number; offset_y?: number;
};
const ordinary = [['small', 'spawn_small_enemies'], ['big', 'spawn_big_enemies']] as const;
// These additional callbacks in the pinned full-pixel switch use the
// same table, +5 origin and two-axis jitter. The excluded biomes below
// cover the Mines and Coal Pits nest offsets and all tower handlers.
const regular = [...ordinary, ['scorpions', 'spawn_scorpions'], ['robots', 'spawn_robots'],
  ['unique2', 'spawn_unique_enemy2'], ['nest', 'spawn_nest']] as const;
type Lists = Record<string, Partial<Record<(typeof regular)[number][0], Entry[]>>>;
type Tables = {
  ng: number;
  names: string[];
  bytes: Uint8Array;
  handlers: Map<string, number>;
};
const ordinaryTables = new WeakMap<Lists, Tables>();
const regularTables = new WeakMap<Lists, Tables>();

/** Preserve the fork's entry order and exact f64 weights, including
 * the probability of choices delegated to JS. Seasonal lists stay with
 * the original date checks. */
export function enemyTables(lists: Lists, ng: number, extended = false): Tables {
  const compiled = extended ? regularTables : ordinaryTables;
  const cached = compiled.get(lists);
  if (cached?.ng === ng) return cached;
  const handlers = new Map<string, number>();
  const names = [''];
  const words: number[] = [];
  for (const [biome, listsForBiome] of Object.entries(lists)) {
    // Depth gates, restricted jitter, special wands and tower-specific RNG.
    if (['coalmine', 'coalmine_alt', 'excavationsite'].includes(biome) || biome.includes('tower')) continue;
    for (const [size, callback] of extended ? regular : ordinary) {
      // The wand cave rerolls its small enemies as wands.
      if (biome === 'wandcave' && (!extended || size !== 'big')) continue;
      const list = listsForBiome[size];
      if (!list?.length || list.length > 256 || handlers.size >= 254 ||
          list.some(e => e.spawn_check !== undefined || !Number.isFinite(e.prob) || e.prob < 0)) continue;
      const rows = list.filter(e => e.ngpluslevel === undefined || ng >= e.ngpluslevel);
      if (!rows.length) continue;
      handlers.set(biome + '/' + callback, handlers.size + 2);
      words.push(rows.length);
      for (const row of rows) {
        const min = row.min_count ?? 1, max = row.max_count ?? min;
        if (row.entities || row.offset_x || row.offset_y || !Number.isInteger(min) || !Number.isInteger(max) ||
            min < 0 || max < min || max > 16) {
          words.push(row.prob, -1, 0, 0);
        } else {
          const species = row.entity ? names.push(shortEntity(row.entity)) - 1 : 0;
          words.push(row.prob, species, min, max);
        }
      }
    }
  }
  const tables = { ng, names, handlers, bytes: new Uint8Array(Float64Array.from(words).buffer) };
  compiled.set(lists, tables);
  return tables;
}

export type EnemyPlan = { seed: number; ng: number; lists: Lists };
