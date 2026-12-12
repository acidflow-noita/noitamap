import type { POI } from './telescope-adapter';

type Deck = {
  getPerkDeck(seed: number, ng: number, pickups: object, skip: string[], mode: string): string[];
  getAlwaysCasts(seed: number, ng: number, x: number, y: number): unknown;
  getGamblePerks(seed: number, ng: number, index: number, pickups: object, mode: string): unknown;
};

/** Both spawn markers are in the same authored altar. Follow the generated
 * shops so Nightmare and NG+ inherit their own heights and room count.
 * Parallel worlds have no boss altar. The three ordinary Nightmare starting
 * perks consume the first three draws, while the fixed Tinker does not. */
export function templePerks(pois: readonly POI[], seed: number, ng: number, pw: number,
  mode: string, api: Deck): POI[] {
  const shops = pois.filter(p => p.type === 'holy_mountain_shop').sort((a, b) => a.y - b.y);
  if (!shops.length) return [];
  // The main-world prediction follows the no-pickup route, top to bottom.
  // A previous cycle or a parallel-world visit can advance the global deck
  // and remove perks. Only the slot positions are known for those routes.
  const deck = pw === 0 && ng === 0 ? api.getPerkDeck(seed, ng, {}, [], mode) : undefined;
  let next = mode === 'nightmare' ? 3 : 0;
  const result: POI[] = [];
  for (const shop of shops) {
    // The perk origin is 299 right and 15 below the shop. perk_spawn_many
    // places one pickup at each centre of a 60-pixel shelf.
    for (const dx of [10, 30, 50]) {
      const x = shop.x + 299 + dx, y = shop.y + 15;
      const base = { type: 'item', item: 'perk', biome: 'holy_mountain', x, y };
      const perk = deck?.[next++];
      if (!perk) {
        result.push({ ...base, unknown: true });
        continue;
      }
      result.push({ ...base, perk,
        alwaysCast: perk === 'ALWAYS_CAST' ? api.getAlwaysCasts(seed, ng, x, y) : null,
        hypotheticalGamble: perk === 'GAMBLE' ? api.getGamblePerks(seed, ng, next, {}, mode) : null });
    }
  }
  return result;
}
