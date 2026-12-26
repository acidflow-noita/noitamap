/** Scanner entry. Cached art needs no scene selection or random rolls. */
import { createSceneSelector } from './scenes/selection';
import { BIOME_COLOR_TO_NAME } from './full-biomes';
import { MATERIAL_WANG_COLORS } from './materials/full';
import { getBiomeAtWorldCoordinates } from './full-utils';
import { SCENE_BACKGROUNDS_BY_BIOME } from './scene-assets';
import { TILE_OVERLAY_COLORS, terrainFillColorForBiome } from './full-images';
import { PIXEL_SCENE_DATA, general, key } from './full-scene-data';
export * from './full-scene-data';

export const { loadPixelScene, loadRandomPixelScene } = /* @__PURE__ */ createSceneSelector({
  current: () => PIXEL_SCENE_DATA, key, general, names: BIOME_COLOR_TO_NAME, wang: MATERIAL_WANG_COLORS,
  lookup: getBiomeAtWorldCoordinates,
  full: { backgrounds: SCENE_BACKGROUNDS_BY_BIOME, tiles: TILE_OVERLAY_COLORS, fill: terrainFillColorForBiome },
});
