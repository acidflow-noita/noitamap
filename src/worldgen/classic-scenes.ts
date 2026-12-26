/** Scanner entry. Cached art needs no scene selection or random rolls. */
import { createSceneSelector } from './scenes/selection';
import { BIOME_COLOR_TO_NAME } from './classic-biomes';
import { MATERIAL_WANG_COLORS } from './materials/classic';
import { getBiomeAtWorldCoordinates } from './classic-utils';
import { PIXEL_SCENE_DATA, general, key, pyramid } from './classic-scene-data';
export * from './classic-scene-data';

export const { loadPixelScene, loadRandomPixelScene } = /* @__PURE__ */ createSceneSelector({
  current: () => PIXEL_SCENE_DATA, key, general, names: BIOME_COLOR_TO_NAME, wang: MATERIAL_WANG_COLORS,
  lookup: getBiomeAtWorldCoordinates,
  pyramid,
});
