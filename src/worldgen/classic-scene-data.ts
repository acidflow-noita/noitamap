/** Only live input bindings are shared by the scanner and renderer. */
import { appSettings } from './classic-settings';
import { GENERATOR_CONFIG } from './classic-biomes';
import { PIXEL_SCENE_BIOME_MAP, GENERAL_SCENES } from './classic-pools';
import { BIOME_SPAWN_FUNCTION_MAP } from 'noita-telescope/spawn_function_config.js';
import { MATERIAL_COLOR_CONVERSION } from './materials/classic';
import { TILE_OVERLAY_COLORS, BIOME_BACKGROUND_COLORS } from './classic-images';
import { loadPNG } from './png';
import { sceneIndex } from './scenes/keys';
import { loadArchive, type SceneData, type SpawnData } from './scenes/archive';
import { tint, type Pixels } from './scenes/tint';
import { pyramidRooms } from './catalog/scene-lists.js';
export { recolorPixelScene } from './scenes/tint';

export let PIXEL_SCENE_DATA: SceneData = {};
export let PIXEL_SCENE_SPAWN_DATA: SpawnData = {};
export function injectPixelSceneData(data: SceneData) { PIXEL_SCENE_DATA = data; }
export function injectPixelSceneSpawnData(data: SpawnData) { PIXEL_SCENE_SPAWN_DATA = data; }

// The original classic lists only describe the Pyramid shell. Its internal
// Crypt rooms are still scanned using the Pyramid callbacks.
export const pyramid = /* @__PURE__ */ pyramidRooms();
Object.assign(PIXEL_SCENE_BIOME_MAP.pyramid, pyramid);

export const general = /* @__PURE__ */ new Set<string>(GENERAL_SCENES.extras.map(({ name }) => name));
export const key = /* @__PURE__ */ sceneIndex(GENERATOR_CONFIG, general);
const source = { key, catalog: PIXEL_SCENE_BIOME_MAP, tables: BIOME_SPAWN_FUNCTION_MAP, settings: appSettings, read: loadPNG };
const palette = { tiles: TILE_OVERLAY_COLORS, background: BIOME_BACKGROUND_COLORS, settings: appSettings,
  convert: MATERIAL_COLOR_CONVERSION,
};

export function loadPixelSceneData() {
  return loadArchive(source, PIXEL_SCENE_DATA, PIXEL_SCENE_SPAWN_DATA);
}

export function recolorPixelSceneForBiome(name: string, raw: Pixels, biome: string) {
  return tint(palette, name, raw, biome);
}
