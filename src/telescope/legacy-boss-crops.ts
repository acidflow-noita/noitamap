import type { MarkerItem } from './marker-projection';

// Dimensions of the centered, single-part sprites in archived Daily tiles.
// Both the DZI cutout and its foreground repair must cover the same area.
const widths = new Map([['enemy:boss_centipede', 96], ['enemy:boss_robot', 44],
  ['enemy:boss_meat', 48], ['enemy:boss_limbs', 48]]);

export function oldBossCrop(item: MarkerItem) {
  if (typeof item.spriteKey !== 'string') return;
  if (item.spriteKey === 'enemy:boss_pit' && item.poi.type === 'boss_pit') {
    // Old bakes used a top-left 49×49 frame at the original POI. Its two
    // wands, spells and heart shared this decoration layer. Include the
    // old reward rows (x −64 to +44, y +45 to +110) plus their artwork.
    const { x, y } = item.poi.linkPosition ?? item.poi;
    return { x: x - 8, y: y + 60, w: 144, h: 120 };
  }
  const width = widths.get(item.spriteKey);
  if (width) return { x: item.poi.x, y: item.poi.y, w: width, h: width };
}
