import type { MarkerItem } from './marker-projection';
import type { GenerationResult, POI } from './telescope-adapter';

// Publication versions describe the actual decoration pass. Older Daily
// metadata can be re-saved without regenerating its raster.
export const TEMPLE_OBJECTS_VERSION = 2;
export const PACIFIST_CHEST_VERSION = 1;
export const TEMPLE_FIXTURE_VERSION = 2;

// In temple/altar.png the reward reference is at (434,87), exactly
// 13 pixels above the shelf. Noita uses that reference to roll the loot,
// then the centered physics chest falls until its bottom meets the shelf.
export const PACIFIST_SHELF = 13;

export function oldPacifistChestCrop(item: MarkerItem) {
  if (item.poi.type !== 'pacifist_chest') return;
  // The original item painter lifted the center three pixels. Include
  // its half-pixel edges, leaving the shelf and adjacent wall untouched.
  return { x: item.poi.x, y: item.poi.y - 3, w: item.w + 2, h: item.h + 2 };
}

/** The captured walls omit the entities spawned by temple_altar.lua and
 * the two side rooms. Both the altar and the boss arena use the same shop,
 * pickup and reroll layout. Only ordinary altars have the two side statues. */
function templeFixtures(shop: POI, sides: boolean): POI[] {
  const { x, y } = shop;
  const base = { type: 'item', biome: 'temple_altar', templeObject: true };
  const objects: POI[] = [
    // Lua splits the marker at (-150,-38) into two pickups. Both fall
    // to one pixel above the first solid row at shop Y - 20.
    { ...base, item: 'full_heal', x: x - 166, y: y - 21, nameKey: 'item_heart_fullhp', name: 'Full health regeneration' },
    { ...base, item: 'spell_refresh', x: x - 134, y: y - 21, nameKey: 'item_spell_refresh', name: 'Spell refresher' },
    // The machine falls six pixels from its marker to the shelf opposite the chest.
    { ...base, item: 'perk_reroll', x: x + 404, y: y - 12, nameKey: 'item_perk_reroll', name: 'Perk reroll' },
  ];
  if (sides) {
    // The left statue settles two pixels left of its spawn in the capture.
    objects.push(
      { ...base, item: 'temple_statue_01', x: x - 429, y: y + 3, name: 'Temple statue' },
      { ...base, item: 'temple_statue_02', x: x + 474, y: y + 42, name: 'Temple statue' },
    );
  }
  return objects;
}

/** Only add rooms actually generated in this mode and plane. Append after
 * existing drops so preexisting inventory indices and shared IDs stay valid.
 * The last altar has no pacifist reward, even on the no-kill route. */
export function withTempleObjects<T extends Pick<GenerationResult, 'poisByPW'>>(input: T): T {
  const poisByPW = { ...input.poisByPW };
  for (const [world, pois] of Object.entries(poisByPW)) {
    if (!world.endsWith(',0')) continue;
    const shops: POI[] = [], rewards: POI[] = [];
    let previous = false;
    for (const poi of pois) {
      if (poi.type === 'holy_mountain_shop') shops.push(poi);
      else if (poi.type === 'pacifist_chest') rewards.push(poi);
      else if (poi.templeObject) previous = true;
    }
    if (!shops.length && !previous) continue;
    const objects = shops.flatMap(shop => templeFixtures(shop,
      rewards.some(p => p.x === shop.x + 253 && p.y === shop.y - 24)));
    poisByPW[world] = (previous ? pois.filter(p => !p.templeObject) : pois).concat(objects);
  }
  return { ...input, poisByPW };
}
