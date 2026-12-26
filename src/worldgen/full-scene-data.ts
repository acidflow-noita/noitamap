/** Only live input bindings are shared by the scanner and renderer. */
import { appSettings } from './full-settings';
import { GENERATOR_CONFIG, FILL_BIOME_MATERIALS } from './full-biomes';
import { PIXEL_SCENE_BIOME_MAP, GENERAL_SCENES } from './full-pools';
import { BIOME_SPAWN_FUNCTION_MAP } from 'noita-telescope-full-pixels/spawn_function_config.js';
import { MATERIAL_COLOR_CONVERSION, MATERIAL_WANG_COLORS, MATERIAL_COLOR_LOOKUP } from './materials/full';
import { TILE_OVERLAY_COLORS, BIOME_BACKGROUND_COLORS, terrainFillColorForBiome,
  sceneMaterialFillColorForBiome, materialDisplayColor } from './full-images';
import { loadPNG } from './png';
import { sceneIndex } from './scenes/keys';
import { loadArchive, type SceneData, type SpawnData, ensurePixels, type ArchiveEntry } from './scenes/archive';
import { tint, type Pixels } from './scenes/tint';
import { fetchWorldAsset } from './terrain-assets';
import { SKIP_EDGE_TEXTURE_SCENES, SCENE_BACKGROUNDS } from './scene-assets';
import { sceneVisual } from './scenes/visuals';
import { createMaterialPainter } from './scenes/materials';
export { initPixelSceneTextures } from './scenes/materials';
export { recolorPixelScene } from './scenes/tint';

export let PIXEL_SCENE_DATA: SceneData = {};
export let PIXEL_SCENE_SPAWN_DATA: SpawnData = {};
export function injectPixelSceneData(data: SceneData) { PIXEL_SCENE_DATA = data; }
export function injectPixelSceneSpawnData(data: SpawnData) { PIXEL_SCENE_SPAWN_DATA = data; }

export const general = /* @__PURE__ */ new Set<string>(GENERAL_SCENES.extras.map(({ name }) => name));
export const key = /* @__PURE__ */ sceneIndex(GENERATOR_CONFIG, general);
const source = { key, catalog: PIXEL_SCENE_BIOME_MAP, tables: BIOME_SPAWN_FUNCTION_MAP, settings: appSettings, read: loadPNG };
const palette = { tiles: TILE_OVERLAY_COLORS, background: BIOME_BACKGROUND_COLORS, settings: appSettings,
  convert: MATERIAL_COLOR_CONVERSION,
  full: { terrain: terrainFillColorForBiome, material: sceneMaterialFillColorForBiome },
};

export function loadPixelSceneData() {
  return loadArchive(source, PIXEL_SCENE_DATA, PIXEL_SCENE_SPAWN_DATA, {
    visual: sceneVisual, backgrounds: SCENE_BACKGROUNDS, skipEdges: SKIP_EDGE_TEXTURE_SCENES,
    async metadata() {
      const response = await fetchWorldAsset('../data/pixel_scene_meta.json');
      if (!response.ok) throw Error('Unavailable scene metadata');
      return response.json();
    },
  });
}

export function recolorPixelSceneForBiome(name: string, raw: Pixels, biome: string) {
  return tint(palette, name, raw, biome);
}

export function ensureScenePixels(entry: ArchiveEntry | null, options?: { art?: boolean }) {
  return ensurePixels(source, entry, options);
}

export const texturePixelSceneForBiome = /* @__PURE__ */ createMaterialPainter({
  palette, config: GENERATOR_CONFIG, fills: FILL_BIOME_MATERIALS, lookup: MATERIAL_COLOR_LOOKUP,
  wang: MATERIAL_WANG_COLORS, display: materialDisplayColor,
});
