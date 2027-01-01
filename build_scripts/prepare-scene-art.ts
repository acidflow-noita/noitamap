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
import { MATERIAL_COLOR_LOOKUP } from '../src/worldgen/materials/full';
import { getMaterialAtlas } from '../src/telescope/terrain-material-atlas';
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

// Opaque foreground art hides the material underneath. Exposed material
// textures can share a bitmap only when their world coordinates wrap to
// the same texels. Biome fill uses noise at absolute coordinates.
function materialPeriod(raw: Raw, visual: { data: Uint8ClampedArray; width: number; height: number } | null,
  periods: Map<number, [number, number]>) {
  let w = 1, h = 1;
  const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
  const data = raw.imgElement;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    if (visual) {
      const x = i / 4 % raw.width, y = Math.floor(i / 4 / raw.width);
      if (x < visual.width && y < visual.height && visual.data[4 * (y * visual.width + x) + 3] === 255) continue;
    }
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r && r === g && g === b) return [0, 0];
    const size = periods.get(r << 16 | g << 8 | b);
    if (!size) continue;
    w = w / gcd(w, size[0]) * size[0];
    h = h / gcd(h, size[1]) * size[1];
  }
  if (w > 1 || h > 1) return [w, h];
}

/** Build from the same scene catalogue and colour rules as the fallback.
 * Large or position-specific scenes stay on their ordinary painting path. */
export async function prepareSceneArt(materials: Record<number, number>, paint: Paint, texturePeriods: Record<string, number[]>) {
  const [index, zip] = await Promise.all([getScenePngIndex(), getDataZip()]);
  const atlas = getMaterialAtlas();
  if (!atlas) throw new Error('Missing scene material atlas');
  const periods = new Map<number, [number, number]>();
  const cutouts = new Map<number, number>();
  const entries = new Map<number, number>();
  for (const [hex, name] of Object.entries(MATERIAL_COLOR_LOOKUP)) {
    const entry = atlas.entryByMaterial.get(name);
    const color = parseInt(hex, 16) & 0xffffff;
    cutouts.delete(color);
    entries.delete(color);
    if (!entry) periods.delete(color);
    else {
      const [x, y, w, h] = atlas.meta.subarray(entry * 4 - 4, entry * 4);
      entries.set(color, entry);
      periods.set(color, [w, h]);
      let binary = true;
      for (let j = y; binary && j < y + h; j++)
        for (let i = x; i < x + w; i++) {
          const alpha = atlas.data[(j * atlas.width + i) * 4 + 3];
          if (alpha !== 0 && alpha !== 255) { binary = false; break; }
        }
      if (binary) cutouts.set(color, entry);
    }
  }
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
      const period = materialPeriod(raw, visual, periods);
      if (period) texturePeriods[key] = period;
      const { width, height } = raw;
      if (period && (!period[0] || variants.has(name))) return { background: art.background, visual: art.visual };
      const painted = paint(name, raw.imgElement, biome);
      cleanSceneColors(painted);
      // The liquid pass consumes visual alpha. Layer records already own a
      // private copy, so a later fill variant can still use the original art.
      applyFlatLiquidArt({ data: raw.imgElement, width, height }, painted, visual, 'biome=' + biome);
      const mid = { data: sceneBitmapColors(painted), width, height };
      const result = flattenOpaqueLayers(width, height,
        [background && background.width >= width / 2 ? background : null, mid, visual]);
      if (result) {
        if (period) {
          // flattenOpaqueLayers leaves only alpha 0 or 255. A tag of 1
          // stores an atlas entry in RG until the placement is known.
          // A transparent texel can expose the original backdrop. Keep
          // mismatched backgrounds and alpha blending on the full painter.
          if (background && (!art.background || background.width !== width || background.height !== height))
            return { background: art.background, visual: art.visual };
          const data = raw.imgElement;
          for (let i = 0; i < result.length; i += 4) {
            if (!data[i + 3]) continue;
            const rgb = data[i] << 16 | data[i + 1] << 8 | data[i + 2];
            if (!periods.has(rgb)) continue;
            const x = i / 4 % width, y = Math.floor(i / 4 / width);
            if (visual && x < visual.width && y < visual.height && visual.data[4 * (y * visual.width + x) + 3]) continue;
            const entry = (background ? cutouts : entries).get(rgb);
            if (!entry) return { background: art.background, visual: art.visual };
            result[i] = entry & 255; result[i + 1] = entry >>> 8;
            result[i + 2] = 0; result[i + 3] = 1;
          }
          const stamp = encode(result, width, height);
          return { background: art.background, visual: art.visual, stamp };
        }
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
