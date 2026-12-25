import type { GenerationResult, PixelScene } from './telescope-adapter';

export const TEMPLE_SHELF = 'temple/shop_second_row';
const empty = new Uint8Array();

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
  result: Pick<GenerationResult, 'poisByPW' | 'bakedTempleShelves'>, repair = false,
): PixelScene[] {
  const scenes: PixelScene[] = [];
  for (const [world, pois] of Object.entries(result.poisByPW)) {
    if (repair && result.bakedTempleShelves?.includes(parseInt(world, 10))) continue;
    for (const shop of pois) {
      if (shop.type !== 'holy_mountain_shop' || !Array.isArray(shop.items)) continue;
      for (const card of shop.items) {
        if (card?.item !== 'spell' || card.ignore || card.y !== shop.y - 30 || !Number.isFinite(card.x)) continue;
        // The baked lower card begins at y-17. Its top border already
        // occupies the last row of the shelf. Live cards draw on top.
        scenes.push({ key: TEMPLE_SHELF, name: 'shop_second_row', x: Math.round(card.x) - 8, y: card.y + 8,
          width: 16, height: repair ? 5 : 6, variantKey: repair ? 'baked=1' : '', imgElement: empty });
      }
    }
  }
  return scenes;
}
