import { encode as encodePng, decode as decodePng } from 'fast-png';
import { pixelSceneConfig } from '../src/telescope/scene-options';
import { questMoonEffect } from '../src/telescope/quest-moon';
import { getDataZip } from '../src/data-archive';
import { cleanSceneColors, sceneBitmapColors } from '../src/telescope/scene-colors';
import { applyFlatLiquidArt } from '../src/telescope/scene-liquid-art';
import { flattenOpaqueLayers, type SceneArt } from '../src/telescope/scene-art-pack';
import { decodeScenePixelRuns, encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import { decodeScenePng, getScenePngIndex, exitCapsuleBackgrounds, resolveScenePath } from '../src/telescope/scene-png';
import { biomeShopVisualPath, carvedRoomBiome, isWaterCaveLayout } from '../src/telescope/terrain-metadata';

const maxBytes = 256 * 1024;

function encode(data: Uint8ClampedArray, width: number, height: number) {
  const record = encodeScenePixelRuns(data, width, height);
  if (record.bytes.length > maxBytes) return;
  if (decodeScenePixelRuns(record).some((v, i) => v !== data[i])) throw Error('Scene art changed during compression');
  return record;
}

type Raw = { width: number; height: number; imgElement: Uint8Array | Uint8ClampedArray };
type Paint = (name: string, source: Raw['imgElement'], biome: string) => Uint8Array;

/** Build from the same scene catalogue and colour rules as the fallback.
 * Large or position-specific scenes stay on their ordinary painting path. */
export async function prepareSceneArt(materials: Record<number, number>, paint: Paint) {
  const [index, zip] = await Promise.all([getScenePngIndex(), getDataZip()]);
  return async (key: string, raw: Raw) => {
    const slash = key.indexOf('/'), biome = key.slice(0, slash), name = key.slice(slash + 1);
    if (slash < 1 || questMoonEffect(key) || pixelSceneConfig.skipNames.has(name) ||
        pixelSceneConfig.skipBiomes.has(biome) || key === 'general/orbroom' || biomeShopVisualPath(key) ||
        isWaterCaveLayout(key) || raw.width * raw.height > 1024 * 1024) return;
    const cave = carvedRoomBiome(key), exit = exitCapsuleBackgrounds.has(key);
    const art: SceneArt = {};
    async function layer(kind: 'visual' | 'background') {
      const path = resolveScenePath(index, key, kind);
      if (!path) return null;
      const preserveAlpha = kind === 'background' && (!!cave || exit);
      const image = await decodeScenePng(zip, path, preserveAlpha, materials);
      if (!image) return null;
      const record = encode(image.data, image.width, image.height);
      if (record) art[kind] = { ...record, path, preserveAlpha };
      return image;
    }
    const skipBg = biome === 'temple' || (biome === 'general' && !cave);
    const [background, visual] = await Promise.all([skipBg ? null : layer('background'), layer('visual')]);
    if (!exit && !cave && !key.startsWith('general/the_end_shop')) {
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
        const bytes = encodePng({ width, height, channels: 4, depth: 8, data: result }, { zlib: { level: 9 } });
        if (bytes.length <= maxBytes) {
          const decoded = decodePng(bytes);
          if (decoded.width !== width || decoded.height !== height || decoded.data.length !== result.length ||
              decoded.data.some((v, i) => v !== result[i])) throw Error('Prepared scene PNG differs: ' + key);
          return { flat: { width, height, bytes } };
        }
      }
    }
    return Object.keys(art).length ? art : undefined;
  };
}
