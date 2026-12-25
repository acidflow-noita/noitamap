import type { GenerationResult, PixelScene, POI } from './telescope-adapter';

export const TEMPLE_SHELF = 'temple/shop_second_row';
const empty = new Uint8Array();
const UPPER_ROW = -30;
const SHELF = -22;
const FLOOR = 11;

/** SimplePhysics settles a card one pixel above the first solid cell.
 * Both altar.png and spliced/boss_arena.png have their counter 11 pixels
 * below the shop marker. On seed 1783089203 the developer build moves
 * y=1365/1395 to 1372/1405 and truncates fractional X towards zero.
 * Leave the RNG inputs and existing links on the original inventory. */
export function settledTempleSpell(shop: POI, card: POI): POI {
  if (card.item !== 'spell' || !Number.isFinite(card.x) || !Number.isFinite(card.y)) return card;
  const surface = card.y === shop.y + UPPER_ROW ? SHELF : card.y === shop.y ? FLOOR : undefined;
  if (surface === undefined) return card;
  return { ...card, x: Math.trunc(card.x), y: shop.y + surface - 1,
    templeSpellSpawn: { x: card.x, y: card.y } };
}

/** The original Daily sprite uses a 20×20 card with a (10,19) hotspot.
 * Include its two transparent border pixels so fractional zoom cannot
 * leave a thin strip of the old card. The room lives in the capture below. */
export function oldTempleSpellCrop(poi: POI) {
  const spawn = poi.templeSpellSpawn;
  if (spawn) return { x: Math.round(spawn.x), y: spawn.y - 9, w: 20, h: 20 };
}

/** Preserve the opaque top-left pigment and crop the unused transparent rows. */
export function templeShelfImage(png: string, { width, height }: PixelScene) {
  if (!png) throw new Error('Missing Holy Mountain shelf artwork');
  const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }), 0, 0, width, height);
}

/** temple_altar.lua and boss_arena.lua stamp the platform at x-8, y-22
 * for each column with a second spell at y-30. The lower row stands on
 * the captured altar. Use the generated slots, including extra shop items,
 * so the world, mode and shop roll always match the displayed inventory. */
export function templeShopShelves(
  result: Pick<GenerationResult, 'poisByPW' | 'bakedTempleShelves' | 'bakedSettledCards'>, repair = false,
): PixelScene[] {
  const scenes: PixelScene[] = [];
  for (const [world, pois] of Object.entries(result.poisByPW)) {
    // Moving the lower card also reveals the bottom edge of the shelf
    // in bakes from the first release that included the platforms.
    const pw = parseInt(world, 10);
    if (repair && result.bakedTempleShelves?.includes(pw) && result.bakedSettledCards?.includes(pw)) continue;
    for (const shop of pois) {
      if (shop.type !== 'holy_mountain_shop' || !Array.isArray(shop.items)) continue;
      for (const card of shop.items) {
        if (card?.item !== 'spell' || card.ignore || card.y !== shop.y + UPPER_ROW || !Number.isFinite(card.x)) continue;
        scenes.push({ key: TEMPLE_SHELF, name: 'shop_second_row', x: Math.round(card.x) - 8,
          y: shop.y + SHELF, width: 16, height: 6, imgElement: empty });
      }
    }
  }
  return scenes;
}
