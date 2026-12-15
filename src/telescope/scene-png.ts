import { getDataZip } from '../data-archive';
import { biomeShopVisualPath, carvedRoomBiome, isWaterCaveLayout } from './terrain-metadata';
import { decodePngToRgba } from './png-decode';

/**
 * Pre-indexed lookup of _visual.png and _background.png files in data.zip.
 */
interface ScenePngIndex {
  visualByPath: Map<string, string>;
  visualByName: Map<string, string>;
  bgByPath: Map<string, string>;
  bgByName: Map<string, string>;
}
let _pngIndex: ScenePngIndex | null = null;

// _pixel_scenes.xml declares no foreground art for these material scenes.
// Only the Hiisi Base exit has a background. Never inherit the unrelated altar art.
export const exitCapsuleBackgrounds = new Map<string, string | null>([
  ['snowcave/altar_snowcave_capsule', null],
  ['snowcastle/altar_snowcastle_capsule', 'data/biome_impl/temple/altar_snowcastle_capsule_background.png'],
  ['vault/altar_vault_capsule', null],
]);

export async function getScenePngIndex(): Promise<ScenePngIndex> {
  if (_pngIndex) return _pngIndex;
  const zip = await getDataZip('render');
  const visualByPath = new Map<string, string>();
  const visualByName = new Map<string, string>();
  const bgByPath = new Map<string, string>();
  const bgByName = new Map<string, string>();
  // Collect plain .png as fallback visuals (used when no _visual.png exists)
  // NOTE: plain .png in biome_impl are material color maps, NOT visuals.
  // Do not use them as visual fallbacks.
  if (zip) {
    const plainPngCandidates: Array<{ key: string; path: string }> = [];
    zip.forEach((relativePath: string) => {
      if (!relativePath.startsWith('data/biome_impl/') || !relativePath.endsWith('.png')) return;
      const inner = relativePath.substring('data/biome_impl/'.length);
      const addTo = (suffix: string, pathMap: Map<string, string>, nameMap: Map<string, string>) => {
        if (!inner.endsWith(suffix)) return;
        const key = inner.substring(0, inner.length - suffix.length);
        pathMap.set(key, relativePath);
        const slash = key.lastIndexOf('/');
        const nameOnly = slash >= 0 ? key.substring(slash + 1) : key;
        if (!nameMap.has(nameOnly)) nameMap.set(nameOnly, relativePath);
      };
      addTo('_visual.png', visualByPath, visualByName);
      addTo('_background.png', bgByPath, bgByName);
      addTo('_bg.png', bgByPath, bgByName);
      // Temple foreground scenes use _fg.png instead of _visual.png
      addTo('_fg.png', visualByPath, visualByName);
      // Top-level plain .png files (no subdirectory, no _visual/_background suffix) —
      // keep the legacy artwork fallback except for known material maps. Defer
      // to a second pass: a plain .png that has a sibling _visual/_background (e.g.
      // essenceroom.png next to essenceroom_visual.png) is a MATERIAL COLORMAP, not
      // a visual, and must not shadow the real visual in visualByName.
      if (
        !inner.includes('/') &&
        !inner.endsWith('_visual.png') &&
        !inner.endsWith('_background.png') &&
        !inner.endsWith('_bg.png')
      ) {
        const key = inner.substring(0, inner.length - '.png'.length);
        plainPngCandidates.push({ key, path: relativePath });
      }
    });
    for (const { key, path } of plainPngCandidates) {
      // These are material/force-air maps, not visual artwork.
      if (carvedRoomBiome(`general/${key}`) || isWaterCaveLayout(`general/${key}`)) continue;
      if (visualByPath.has(key) || bgByPath.has(key)) continue; // colormap with dedicated layers
      if (!visualByName.has(key)) visualByName.set(key, path);
    }
  }
  _pngIndex = { visualByPath, visualByName, bgByPath, bgByName };
  console.log(`[OSD Bridge] Scene PNG index: ${visualByPath.size} visual, ${bgByPath.size} background`);
  return _pngIndex;
}

/** Resolve best matching zip path for a scene across lookup maps, with suffix-stripping fallback. */
export function resolveScenePath(
  index: ScenePngIndex, sceneKey: string, layer: 'visual' | 'background'
): string | undefined {
  const shopVisual = biomeShopVisualPath(sceneKey);
  if (shopVisual) return layer === 'visual' ? shopVisual : undefined;
  if (exitCapsuleBackgrounds.has(sceneKey)) {
    return layer === 'background' ? exitCapsuleBackgrounds.get(sceneKey) ?? undefined : undefined;
  }
  const split = sceneKey.indexOf('/');
  const biome = split < 0 ? '' : sceneKey.slice(0, split), name = sceneKey.slice(split + 1);
  const byPath = layer === 'visual' ? index.visualByPath : index.bgByPath;
  const byName = layer === 'visual' ? index.visualByName : index.bgByName;
  let found = byPath.get(sceneKey) || byName.get(name);
  if (found) return found;
  let base = name;
  while (base.includes('_')) {
    base = base.substring(0, base.lastIndexOf('_'));
    found = byPath.get(`${biome}/${base}`) || byName.get(base);
    if (found) return found;
  }
  return undefined;
}

// Spawn-marker colors found in temple wang templates (DEFAULT_SPAWNS + TEMPLES_COMMON_SPAWNS).
// These would otherwise show as visible dots on the map since the temple _fg.png bypasses
// telescope's normal spawn-pixel scanning pipeline.
const TEMPLE_SPAWN_STRIP_COLORS = new Set<number>([
  0xff0000, 0x800000, 0x00ff00, 0xc88d1a, 0xc88000, 0xc80040, 0xffff00, 0xff0aff, 0xff0080, 0xff8000, 0xc84040,
  0x804040, 0x96c850, 0x60a064, 0x50a000, 0xbca0f0, 0x00ff5a, 0x78ffff, 0x50a0f0, 0xbf26a6, 0x04a977, 0xffd171,
  0xffd181, 0xffff81, 0xc7eb28, 0xe8ff80, 0x2768de, 0x2768df, 0x6b4f9b, 0xd7b3e8, 0x805000, 0x397780, 0x00ffa0,
  0x1ca7ff, 0xffeed0, 0xffeed1, 0xffeed2, 0xffeed3, 0xffeed4, 0xffeed5, 0xffeed6, 0xffeeda, 0xffeedb, 0xffeedc,
  0xffeedd, 0xffeede, 0xffeedf, 0xffaaaa, 0xffaadd,
]);

/** Decode a PNG from data.zip, applying background transparency. */
export async function decodeScenePng(zip: any, path: string, preserveAlpha: boolean, materials: Readonly<Record<number, number>>): Promise<ImageData | null> {
  const file = zip.file(path);
  if (!file) return null;
  const buf = await file.async('arraybuffer');
  const decoded = decodePngToRgba(buf);
  const d = decoded.data;
  if (preserveAlpha) {
    const image = new ImageData(decoded.width, decoded.height);
    image.data.set(d);
    return image;
  }
  const tlR = d[0],
    tlG = d[1],
    tlB = d[2],
    tlA = d[3];
  if (tlA === 0) {
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 0 && d[i + 3] === 255) d[i + 3] = 0;
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 66) d[i + 3] = 0; // Noita air color
      if (d[i] === 255 && d[i + 1] === 0 && d[i + 2] === 255) d[i + 3] = 0; // Magenta placeholder
    }
  } else {
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] === tlR && d[i + 1] === tlG && d[i + 2] === tlB) d[i + 3] = 0;
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 66) d[i + 3] = 0; // Noita air color
      if (d[i] === 255 && d[i + 1] === 0 && d[i + 2] === 255) d[i + 3] = 0; // Magenta placeholder
    }
  }
  if (path.includes('/temples-assets/') && path.endsWith('_fg.png')) {
    // The _fg.png is the temple biome's wang template (BIOME_WANG_TILE per
    // biome_darkness.xml / biome_potion_mimics.xml), NOT finished art. Drawing
    // it raw shows the template's white slab fill + spawn-marker dots ("mostly
    // white"). Recolor it like the main-world wang renderer: known wang colors
    // -> material texture color, grayscale/white slab fill -> templeslab brown,
    // air/black/markers -> transparent. (templeslab_static texture = 0x4b413f.)
    const TEMPLESLAB = 0x4b413f;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      const r = d[i],
        g = d[i + 1],
        b = d[i + 2];
      const c = (r << 16) | (g << 8) | b;
      if (c === 0x000000 || c === 0x000042 || TEMPLE_SPAWN_STRIP_COLORS.has(c)) {
        d[i + 3] = 0;
        continue;
      }
      const tex = materials[c];
      if (tex !== undefined) {
        d[i] = (tex >> 16) & 0xff;
        d[i + 1] = (tex >> 8) & 0xff;
        d[i + 2] = tex & 0xff;
      } else if (r === g && g === b) {
        d[i] = (TEMPLESLAB >> 16) & 0xff;
        d[i + 1] = (TEMPLESLAB >> 8) & 0xff;
        d[i + 2] = TEMPLESLAB & 0xff;
      }
      // else: leave unknown template colors untouched
    }
  }
  return new ImageData(new Uint8ClampedArray(d as any), decoded.width, decoded.height);
}
