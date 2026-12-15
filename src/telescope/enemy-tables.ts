import { shortEntity } from './spawn-lookups';

type Entry = {
  prob: number; entity?: string; entities?: unknown[]; min_count?: number; max_count?: number;
  ngpluslevel?: number; spawn_check?: string; offset_x?: number; offset_y?: number;
};
type Lists = Record<string, { small?: Entry[]; big?: Entry[] }>;
type Tables = {
  ng: number;
  names: string[];
  bytes: Uint8Array;
  handlers: Map<string, number>;
};
const compiled = new WeakMap<Lists, Tables>();

/** Only the ordinary small/big callbacks use this table. Preserve the fork's
 * entry order and exact f64 weights, including the probability of cases
 * delegated to JS. Seasonal lists stay with the original date checks. */
export function enemyTables(lists: Lists, ng: number): Tables {
  const cached = compiled.get(lists);
  if (cached?.ng === ng) return cached;
  const handlers = new Map<string, number>();
  const names = [''];
  const words: number[] = [];
  for (const [biome, listsForBiome] of Object.entries(lists)) {
    // Depth gates, restricted jitter, special wands and tower-specific RNG.
    if (['coalmine', 'coalmine_alt', 'excavationsite', 'wandcave'].includes(biome) || biome.includes('tower')) continue;
    for (const size of ['small', 'big'] as const) {
      const list = listsForBiome[size];
      if (!list?.length || list.length > 256 || handlers.size >= 254 ||
          list.some(e => e.spawn_check !== undefined || !Number.isFinite(e.prob) || e.prob < 0)) continue;
      const rows = list.filter(e => e.ngpluslevel === undefined || ng >= e.ngpluslevel);
      if (!rows.length) continue;
      handlers.set(biome + '/spawn_' + size + '_enemies', handlers.size + 2);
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
