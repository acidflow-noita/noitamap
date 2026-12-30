import { encode as encodePng, decode as decodePng, convertIndexedToRgb } from 'fast-png';
import { pixelSceneConfig } from '../src/telescope/scene-options';
import { questMoonEffect } from '../src/telescope/quest-moon';
import { getDataZip } from '../src/data-archive';
import { cleanSceneColors, clipCavernBackdrop, sceneBitmapColors } from '../src/telescope/scene-colors';
import { applyFlatLiquidArt } from '../src/telescope/scene-liquid-art';
import { flattenOpaqueLayers, type SceneArt } from '../src/telescope/scene-art-pack';
import { decodeScenePixelRuns, encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import { decodeScenePng, getScenePngIndex, exitCapsuleBackgrounds, resolveScenePath } from '../src/telescope/scene-png';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { GOLD_ROOM_KEY } from '../src/telescope/captured-gold-room';
import { PIXEL_SCENE_BIOME_MAP } from '../src/worldgen/full-pools';
import { NG_PLUS_WALL_TEXTURE, biomeShopVisualPath, carvedRoomBiome, isSkyOrHellRoom, isHourglassCavern, isWaterCaveLayout } from '../src/telescope/terrain-metadata';

const maxBytes = 256 * 1024;

function encode(data: Uint8ClampedArray, width: number, height: number) {
  const record = encodeScenePixelRuns(data, width, height);
  if (record.bytes.length > maxBytes) return;
  if (decodeScenePixelRuns(record).some((v, i) => v !== data[i])) throw Error('Scene art changed during compression');
  return record;
}

/** A PNG palette preserves all four channels, including RGB under zero
 * alpha. Keep the ordinary RGBA PNG when a palette would make it larger. */
export function flatPng(data: Uint8ClampedArray, width: number, height: number) {
  const rgba = encodePng({ width, height, channels: 4, depth: 8, data }, { zlib: { level: 9 } });
  const colors = new Map<number, number>(), pixels = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += 4) {
    colors.set(pixels.getUint32(i, true), 0);
    if (colors.size > 256) return rgba;
  }
  // fast-png writes the non-opaque alpha entries as a prefix of the palette.
  const palette = [...colors.keys()].sort((a, b) => (a >>> 24) - (b >>> 24)).map((color, index) => {
    colors.set(color, index);
    return [color & 255, (color >>> 8) & 255, (color >>> 16) & 255, color >>> 24];
  });
  if (palette[0][3] === 255) return rgba; // Avoid an empty PNG transparency chunk.
  const indices = new Uint8Array(width * height);
  for (let i = 0; i < indices.length; i++) indices[i] = colors.get(pixels.getUint32(i * 4, true))!;
  const indexed = encodePng({ width, height, channels: 1, depth: 8, data: indices, palette }, { zlib: { level: 9 } });
  return indexed.length < rgba.length ? indexed : rgba;
}

type Raw = { width: number; height: number; imgElement: Uint8Array | Uint8ClampedArray };
type Paint = (name: string, source: Raw['imgElement'], biome: string) => Uint8Array;

/** Build from the same scene catalogue and colour rules as the fallback.
 * Large or position-specific scenes stay on their ordinary painting path. */
export async function prepareSceneArt(materials: Record<number, number>, paint: Paint) {
  const [index, zip] = await Promise.all([getScenePngIndex(), getDataZip()]);
  // Rolled fills reuse the same ornament and backdrop but change the
  // material underneath. Keep both layers for those rooms even if their
  // default artwork can be flattened into a single PNG.
  const variants = new Set<string>();
  type Lists = Record<string, readonly { name: string; color_material?: unknown }[] | undefined>;
  for (const groups of Object.values(PIXEL_SCENE_BIOME_MAP) as Lists[]) {
    for (const entries of Object.values(groups))
      for (const entry of entries ?? []) if (entry.color_material) variants.add(entry.name);
  }
  return async (key: string, raw: Raw): Promise<SceneArt | undefined> => {
    if (key === GOLD_ROOM_KEY) {
      const file = zip?.file(NG_PLUS_WALL_TEXTURE);
      if (file) {
        const { data, width, height } = decodePngToRgba(await file.async('arraybuffer'));
        const record = encode(data, width, height);
        if (record) return { border: { ...record, path: NG_PLUS_WALL_TEXTURE, preserveAlpha: true } };
      }
    }
    const slash = key.indexOf('/'), biome = key.slice(0, slash), name = key.slice(slash + 1);
    if (slash < 1 || questMoonEffect(key) || pixelSceneConfig.skipNames.has(name) ||
        pixelSceneConfig.skipBiomes.has(biome) || key === 'general/orbroom' || biomeShopVisualPath(key) ||
        isWaterCaveLayout(key) || isSkyOrHellRoom(key) || raw.width * raw.height > 1024 * 1024) return;
    const cave = carvedRoomBiome(key), exit = exitCapsuleBackgrounds.has(key);
    const art: SceneArt = {};
    async function layer(kind: 'visual' | 'background') {
      const path = resolveScenePath(index, key, kind);
      if (!path) return null;
      const preserveAlpha = kind === 'background' && (!!cave || exit);
      const image = await decodeScenePng(zip, path, preserveAlpha, materials);
      if (!image) return null;
      if (kind === 'background' && isHourglassCavern(key)) clipCavernBackdrop(image, raw);
      const record = encode(image.data, image.width, image.height);
      if (record) art[kind] = { ...record, path, preserveAlpha };
      return image;
    }
    const skipBg = biome === 'temple' || (biome === 'general' && !cave);
    const [background, visual] = await Promise.all([skipBg ? null : layer('background'), layer('visual')]);
    if (!exit && !cave && !isHourglassCavern(key) && !key.startsWith('general/the_end_shop')) {
      const { width, height } = raw;
      const painted = paint(name, raw.imgElement, biome);
      cleanSceneColors(painted);
      // The liquid pass consumes visual alpha. Layer records already own a
      // private copy, so a later fill variant can still use the original art.
      applyFlatLiquidArt({ data: raw.imgElement, width, height }, painted, visual, 'biome=' + biome);
      const mid = { data: sceneBitmapColors(painted), width, height };
      const result = flattenOpaqueLayers(width, height,
        [background && background.width >= width / 2 ? background : null, mid, visual]);
      if (result) {
        // Use a browser-decodable entry directly in the persistent bitmap
        // cache. An F5 never needs the material pack just to reopen this art.
        const bytes = flatPng(result, width, height);
        if (bytes.length <= maxBytes) {
          const decoded = decodePng(bytes);
          const pixels = decoded.palette ? convertIndexedToRgb(decoded) : decoded.data;
          if (decoded.width !== width || decoded.height !== height || pixels.length !== result.length ||
              pixels.some((v, i) => v !== result[i])) throw Error('Prepared scene PNG differs: ' + key);
          const flat = { width, height, bytes };
          return variants.has(name) ? { flat, background: art.background, visual: art.visual } : { flat };
        }
      }
    }
    // Parallel file reads can finish in either order. Emit stable field order
    // so rebuilding the same sources keeps the same immutable asset URL.
    return art.background || art.visual ? { background: art.background, visual: art.visual } : undefined;
  };
}
