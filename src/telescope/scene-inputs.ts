import { getDataZip } from '../data-archive';
import { pitPart, pitBackground, loadPitMaterials } from './nightmare-lava-pit';
import { biomeShopVisualPath, isSkyOrHellRoom } from './terrain-metadata';
import { roomMaterialPixels } from './scene-colors';
import { decodePngToRgba } from './png-decode';
import { joinScenePixelInputs, restorePreparedScenePixels } from './prepared-scene-pixels';

let PIXEL_SCENE_DATA: any;
let ensureScenePixels: any;
let temporaryPixels = false;
const checked = new WeakSet<object>();
/**
 * Get the raw pixel scene image data from telescope's internal cache.
 * Telescope's refactored loadPixelScene/loadRandomPixelScene no longer set
 * imgElement on returned scene objects, but the data still exists in
 * PIXEL_SCENE_DATA[key].imgElement.
 */
export function getPixelSceneImgElement(key: string): Uint8Array | null {
  if (!PIXEL_SCENE_DATA || !PIXEL_SCENE_DATA[key]) return null;
  return PIXEL_SCENE_DATA[key].imgElement || null;
}

/** Returns the full pixel-scene record (imgElement, width, height, name, etc). */
export function getPixelSceneData(key: string): any | null {
  if (!PIXEL_SCENE_DATA || !PIXEL_SCENE_DATA[key]) return null;
  return PIXEL_SCENE_DATA[key];
}

/** Decode only scenes used by the host; the legacy fork already holds pixels. */
export async function ensurePixelSceneData(
  key: string,
  options: { art?: boolean } = {},
): Promise<any | null> {
  const part = pitPart(key);
  if (part >= 0) {
    const existing = getPixelSceneData(key);
    if (existing) return existing;
    const materials = await loadPitMaterials();
    return PIXEL_SCENE_DATA[key] = { width: 512, height: 512, imgElement: materials[part],
      backgroundArt: pitBackground(part) };
  }
  const source = getPixelSceneData(key);
  // Shops repeatedly paint the same eight templates at different coordinates.
  // Reuse the immutable masks and shelf art in each painter. The texture,
  // liquid tint and surrounding terrain are resolved anew for every placement.
  // Keep one-off room images temporary so the entire archive cannot expand.
  const room = isSkyOrHellRoom(key);
  const data = source && temporaryPixels && !biomeShopVisualPath(key) && !room ? { ...source } : source;
  // Only the full catalogue has a lazy material decoder. Its painting
  // workers already load the verified runs, even though they have no
  // window or renderer setting. Leave the original decoder as fallback.
  if (data && ensureScenePixels && !ArrayBuffer.isView(data.imgElement)) {
    const pending = joinScenePixelInputs(); if (pending) await pending;
    restorePreparedScenePixels(key, data);
  }
  if (data && ensureScenePixels) await ensureScenePixels(data, options);
  // A browser that falls back to the original PNG must build the same
  // masks and material grids as the prepared scene archive.
  if (room && data?.imgElement && !checked.has(data.imgElement) &&
      (data.imgElement instanceof Uint8Array || data.imgElement instanceof Uint8ClampedArray)) {
    data.imgElement = roomMaterialPixels(key, data.imgElement);
    checked.add(data.imgElement);
  }
  if (data && options.art !== false && !data.visualArt) {
    const path = biomeShopVisualPath(key);
    if (path) {
      const file = (await getDataZip('render'))?.file(path);
      if (!file) throw new Error(`Missing biome shop shelf artwork: ${path}`);
      data.visualArt = decodePngToRgba(await file.async('arraybuffer'));
    }
  }
  return data;
}

/** Returns every pixel scene key telescope has loaded (after initTelescope). */
export function getAllPixelSceneKeys(): string[] {
  if (!PIXEL_SCENE_DATA) return [];
  return Object.keys(PIXEL_SCENE_DATA);
}
export let recolorPixelSceneForBiome: any;
export let recolorPixelScene: any;
export let MATERIAL_COLOR_CONVERSION: Record<number, number> = {};

/** Each execution context owns a catalogue. Never send expanded material
 * pixels or mutable RNG state between the UI and the painting workers. */
export function bindSceneInputs(pixelSceneMod: any, potionConfigMod: any, temporary = false) {
  temporaryPixels = temporary;
  PIXEL_SCENE_DATA = pixelSceneMod.PIXEL_SCENE_DATA;
  ensureScenePixels = pixelSceneMod.ensureScenePixels;
  recolorPixelSceneForBiome = pixelSceneMod.recolorPixelSceneForBiome;
  recolorPixelScene = pixelSceneMod.recolorPixelScene;
  MATERIAL_COLOR_CONVERSION = potionConfigMod.MATERIAL_COLOR_CONVERSION;
}
