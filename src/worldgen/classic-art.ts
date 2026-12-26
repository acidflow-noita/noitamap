/** Scene and rendering inputs only. ES re-exports preserve live palette and scene bindings. */
export { updateSettings, appSettings } from 'noita-telescope/settings.js';
export { GENERATOR_CONFIG, BIOME_COLOR_TO_NAME } from 'noita-telescope/generator_config.js';
export { loadPNG } from 'noita-telescope/png_sanitizer.js';
export { TILE_FOREGROUND_COLORS, createTileOverlaysCheap } from 'noita-telescope/image_processing.js';
export { MATERIAL_COLOR_CONVERSION } from 'noita-telescope/potion_config.js';
export { injectPixelSceneData, injectPixelSceneSpawnData, loadPixelSceneData,
  PIXEL_SCENE_DATA, PIXEL_SCENE_SPAWN_DATA, recolorPixelScene, recolorPixelSceneForBiome } from './classic-scene-data';
export const initPixelSceneTextures = undefined, ensureScenePixels = undefined;
export const GLTerrainRenderer = undefined, initMaterialAtlas = undefined;
