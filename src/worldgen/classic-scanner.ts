/** Only loaded for generation. A cached map can draw without loading placement rules. */
export { updateSettings } from 'noita-telescope/settings.js';
export { GENERATOR_CONFIG } from 'noita-telescope/generator_config.js';
export { loadPNG } from 'noita-telescope/png_sanitizer.js';
export { setUnlocks, UNLOCKABLES } from 'noita-telescope/unlocks.js';
export { generateClassicTiles as generateBiomeTiles } from './tile-layout';
export { scanSpawnFunctions, getSpecialPoIs, prescanSpawnFunctions, addStaticPixelScenes,
  prescanWorkerRows, createWorkerScan, projectWorkerSpawns, getPitBossDrops } from './classic-placements';
export { injectPixelSceneData, injectPixelSceneSpawnData, loadPixelSceneData,
  PIXEL_SCENE_DATA } from 'noita-telescope/pixel_scene_generation.js';
export { GUN_NAMES } from 'noita-telescope/wand_config.js';
export { getPerkDeck, getAlwaysCasts, getGamblePerks } from 'noita-telescope/perks.js';
