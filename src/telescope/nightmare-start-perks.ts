import type { PixelScene, POI } from './telescope-adapter';

type PerkDeck = (seed: number, ngPlus: number, pickups: Record<string, number>,
  ignored: string[], mode: 'nightmare') => readonly string[];

/** The central Nightmare hall is the first perk deal of a new run.
 * mountain_hall.lua:193–198 excludes Tinker before shuffling, then places it
 * separately. Only the three ordinary slots advance TEMPLE_NEXT_PERK_INDEX. */
export function nightmareStartPerks(seed: number, scenes: readonly Pick<PixelScene, 'key' | 'x' | 'y'>[],
  getPerkDeck: PerkDeck): POI[] {
  const hall = scenes.find(scene => scene.key === 'mountain/hall');
  if (!hall) return [];
  // The Nightmare override of mountain/hall.png has one #ffff81 spawn pixel.
  const x = hall.x + 110, y = hall.y + 418;
  const tinker = 'EDIT_WANDS_EVERYWHERE';
  const deck = getPerkDeck(seed, 0, {}, [tinker], 'nightmare');
  const base = { type: 'item', item: 'perk', biome: 'mountain_hall' };
  // perk.lua:486–534 divides the 60-pixel shelf into three equal slots.
  const items: POI[] = [10, 30, 50].map((dx, i) => ({
    ...base, x: x + dx, y, ...(deck[i] ? { perk: deck[i] } : { unknown: true }),
  }));
  items.push({ ...base, x: x + 30, y: y - 24, perk: tinker, fixed: true });
  return items;
}
