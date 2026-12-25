import type { MarkerItem } from './marker-projection';
import type { POI } from './telescope-adapter';

export const WAND_POSITION_VERSION = 1;
export const LEGACY_WAND_OFFSET = -5;
export type WandPositionSource = 'shop' | 'world';

/** SetWandSprite uses the grip as the pivot. The game turns a procedural
 * pickup 90° counterclockwise and hovers around its spawn Y (±2 pixels).
 * In our pre-rotated frame, the original grip X is measured from the bottom.
 * Use the neutral pose so different lengths line up by their handles. */
export function wandGripOffset(poi: POI, key: string, height: number) {
  const grip = poi.grip?.x;
  if (poi.isTaikasauva || !/^wand:wand_\d{4}$/.test(key) ||
      !Number.isFinite(grip) || grip < 0 || grip >= height) return;
  return grip - height / 2;
}

/** A Holy Mountain shop has a transparent decoration layer above the
 * captured counter. Include a pixel of slack for fractional zoom. */
export function oldShopWandCrop(item: MarkerItem) {
  if (item.poi.wandPositionSource !== 'shop') return;
  return { x: item.poi.x, y: item.poi.y + LEGACY_WAND_OFFSET, w: item.w + 2, h: item.h + 2 };
}
