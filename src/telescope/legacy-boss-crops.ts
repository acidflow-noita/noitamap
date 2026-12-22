import type { MarkerItem } from './marker-projection';

// Dimensions of the centered, single-part sprites in archived Daily tiles.
// Both the DZI cutout and its foreground repair must cover the same area.
const widths = new Map([['enemy:boss_centipede', 96], ['enemy:boss_robot', 44],
  ['enemy:boss_meat', 48], ['enemy:boss_limbs', 48]]);

export function oldBossWidth(item: MarkerItem) {
  return typeof item.spriteKey === 'string' ? widths.get(item.spriteKey) : undefined;
}
