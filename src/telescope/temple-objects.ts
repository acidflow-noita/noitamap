import type { MarkerItem } from './marker-projection';

// Publication versions describe the actual decoration pass. Older Daily
// metadata can be re-saved without regenerating its raster.
export const TEMPLE_OBJECTS_VERSION = 1;
export const PACIFIST_CHEST_VERSION = 1;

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
