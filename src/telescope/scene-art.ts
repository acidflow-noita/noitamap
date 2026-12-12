import { getDataZip } from '../data-archive';
import { pitPart, pitBackground } from './nightmare-lava-pit';
import { applyFlatLiquidArt } from './scene-liquid-art';
import { GOLD_ROOM_KEY, GOLD_ROOM_REPAIR_KEY, capturedGoldRepairPixels } from './captured-gold-room';
import { biomeShopVisualPath, carvedRoomBiome, isWaterCaveLayout } from './terrain-metadata';
import { decodePngToRgba } from './png-decode';
import { getPixelSceneImgElement, ensurePixelSceneData, recolorPixelSceneForBiome, recolorPixelScene,
  MATERIAL_COLOR_CONVERSION } from './scene-inputs';
import type { SceneEdgeWorld } from './scene-material-edges';

/** Runtime pixel scene toggle config. Categories can be turned on/off. */
export const pixelSceneConfig = {
  /** Master toggle — disables all pixel scenes when false */
  enabled: true,
  /** Skip lists by scene name */
  skipNames: new Set([
    // Player rooms — not relevant for map
    'essence_altar',
    'essence_altar_desert',
    'fishing_hut',
    'scale',
    'meatroom',
    'roboroom',
    'gourd_room',
    'ocarina',
    'funroom',
    'lavalake_racing',
    'secret_lab',
    'altar_top',
    'altar_top_ending',
    'hourglass_chamber',
    'watercave',
    'altar_top_water',
    'altar_top_lava',
    'altar_top_blood',
    'altar_top_oil',
    'altar_top_radioactive',
    // Holy-mountain altars are fully rendered into the prebaked background map;
    // the pixel scene would repaint slab + art on top. Same names cover both the
    // spawn-function ("temple/altar*") and biome-color ("temple_altar*/altar*")
    // sources. No collision: coalmine/snowcave altars use distinct *_capsule names.
    'altar',
    'altar_left',
    'altar_right',
    'altar_right_snowcastle',
    'teleportroom',
    'mystery_teleport',
    'robot_egg',
    'secret_chamber',
    'cube_chamber',
    'alchemist_secret',
    'alchemist_secret_music',
    'null_room',
    'eyespot',
    'yourroom',
    'yourroom_entrance',
    'yourroom_npc',
    'yourroom_coffin',
    'yourroom_coffin_entrance',
    'yourroom_coffin_npc',
    // Boss/special scenes — misplaced if duplicated from scanner
    'boss_arena',
    'boss_arena_top',
    'boss_victoryroom',
    // Spliced scenes prebaked in map capture
    'tree',
    'mountain_lake',
    'lavalake2',
    'lavalake_pit_bottom',
    'skull',
    'skull_in_desert',
    'lake_statue',
    // Static scenes prebaked in map capture
    'lavalake_pit',
    'lavalake_pit_cracked',
    'cauldron',
    'cliff',
    'rainbow_cloud',
    'huussi',
    'snowy_ruins_eye_pillar',
    'desert_ruins_base_01',
    'music_machine_stand',
    'bunker',
    'bunker2',
    'greed_treasure',
    // Biome color scenes prebaked in map capture
    'dragoncave',
    'roadblock',
    'wizardcave_entrance',
    // Pyramid scenes - prebaked in map art
    'left',
    'right',
  ]),
  /** Skip lists by biome prefix in scene key */
  skipBiomes: new Set([
    'dragoncave', // prebaked in static map art
    'mountain', // mountain scenes are prebaked in map capture
    'pyramid', // pyramid scenes are prebaked in map capture
  ]),
  /** Category toggles */
  categories: {
    static: true, // hardcoded-position scenes (pyramid boss, fishing hut, etc.)
    biomeChunk: true, // biome-color-driven chunk scenes (orbrooms, essencerooms, etc.)
    spawned: true, // scenes placed by spawn functions (shops, oiltanks, etc.)
    spliced: true, // spliced scenes (watercave edges, mountain_lake, etc.)
    temple: true, // holy mountain altar scenes
    friendRoom: true, // friend caves
    watercave: true, // watercave layouts
    snowcastle: true, // snowcastle_cavern (hiisi hourglass shop)
  } as Record<string, boolean>,
  /** Custom skip function — return true to skip a scene. */
  skipFn: ((s: { name: string; key: string; x: number; y: number }) => {
    // Skip lake essenceroom (prebaked at ~-14000,13570) but keep tower one (~10000,4350)
    if (s.name === 'essenceroom' && s.x < 0) return true;
    return false;
  }) as ((scene: { name: string; key: string; x: number; y: number }) => boolean) | null,
  /** Global per-layer toggles for compositing */
  layers: {
    background: true, // _background.png (bottom layer)
    mid: true, // imgElement/recolored (middle layer from telescope)
    visual: true, // _visual.png (top layer)
  },
  /**
   * Per-scene layer overrides. Keyed by scene name (e.g. "friendroom", "altar_top").
   * Each value: { background?: boolean, mid?: boolean, visual?: boolean }
   * Unset properties fall back to global `layers` defaults.
   * Example: layerOverrides["friendroom"] = { background: false, mid: true, visual: true }
   */
  layerOverrides: {} as Record<string, { background?: boolean; mid?: boolean; visual?: boolean }>,
};

/**
 * Convert a telescope imgElement (Uint8Array, Uint8ClampedArray, Canvas, or OffscreenCanvas)
 * to an ImageBitmap for drawing. Fixes magenta placeholder pixels (0xff00ff) and
 * air color (0x000042) by making them transparent.
 */
async function imgElementToBitmap(
  img: HTMLCanvasElement | OffscreenCanvas | Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): Promise<ImageBitmap | null> {
  try {
    if ((typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) || img instanceof OffscreenCanvas) {
      return await createImageBitmap(img);
    }
    // Raw RGBA pixel data — fix placeholder colors
    const src = img as Uint8ClampedArray | Uint8Array;
    const fixed = new Uint8ClampedArray(src.length);
    for (let i = 0; i < src.length; i += 4) {
      const r = src[i],
        g = src[i + 1],
        b = src[i + 2];
      // Magenta placeholder (0xff00ff) → transparent
      if (r === 0xff && g === 0x00 && b === 0xff) {
        fixed[i + 3] = 0;
        continue;
      }
      // Air color (0x000042) → transparent
      if (r === 0x00 && g === 0x00 && b === 0x42) {
        fixed[i + 3] = 0;
        continue;
      }
      fixed[i] = r;
      fixed[i + 1] = g;
      fixed[i + 2] = b;
      fixed[i + 3] = src[i + 3];
    }
    const imageData = new ImageData(fixed, width, height);
    return await createImageBitmap(imageData);
  } catch (e) {
    console.warn('[OSD Bridge] imgElementToBitmap failed:', e);
    return null;
  }
}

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
  const zip = await getDataZip();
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
function resolveScenePath(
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
async function decodeScenePng(zip: any, path: string, preserveAlpha = false): Promise<ImageData | null> {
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
      const tex = MATERIAL_COLOR_CONVERSION[c];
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

/**
 * Recolor a pixel scene's base image the way telescope's overlay worker does
 * (overlay_worker.js): walk variantKey parts in order — `biome=X` runs the
 * biome recolor (grays->terrain, air->bg, wang->material texture); any other
 * `marker=wang` pair recolors that fill marker to the chosen material's wang
 * color, which the following biome pass then turns into the texture color.
 * Falls back to a plain biome recolor when variantKey has no biome segment.
 */
function recolorSceneVariant(
  base: Uint8Array | Uint8ClampedArray,
  scene: { name: string; variantKey?: string },
  biome: string
): Uint8Array | Uint8ClampedArray {
  let out: any = base;
  let didBiome = false;
  const vk = scene.variantKey || '';
  if (vk) {
    for (const part of vk.split('&')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const l = part.slice(0, eq);
      const r = part.slice(eq + 1);
      if (l === 'biome') {
        out = recolorPixelSceneForBiome(scene.name, out, r);
        didBiome = true;
      } else if (l && r) {
        out = recolorPixelScene(out, parseInt(l, 16), parseInt(r, 16));
      }
    }
  }
  if (!didBiome) out = recolorPixelSceneForBiome(scene.name, out, biome);
  return out;
}

/**
 * Composite a single pixel scene's three layers into one ImageBitmap (and
 * return its PNG-encoded blob for caching). Centralized here so both the
 * render path and the background prefetch use the same logic.
 *
 * Returns null when no layers can be loaded for this key.
 */
export async function compositeSceneBitmap(
  key: string,
  scene: { imgElement: any; width: number; height: number; name: string; key: string; variantKey?: string; x?: number; y?: number },
  idx: {
    visualByPath: Map<string, string>;
    visualByName: Map<string, string>;
    bgByPath: Map<string, string>;
    bgByName: Map<string, string>;
  },
  seed: number,
  world?: () => Promise<SceneEdgeWorld>,
  config: Pick<typeof pixelSceneConfig, 'layers' | 'layerOverrides'> = pixelSceneConfig,
): Promise<{
  bitmap: ImageBitmap;
  blob: Blob | null;
  width: number;
  height: number;
  kind: 'composite' | 'fallback';
} | null> {
  if (key === 'general/orbroom' || key.startsWith('general/orbroom#')) {
    const { renderOrbRoomArt } = await import('./orb-room-art');
    const layers = { ...config.layers, ...(config.layerOverrides.orbroom ?? config.layerOverrides['general/orbroom']) };
    if (scene.x === undefined || scene.y === undefined) throw new Error('Orb-room art requires its world placement');
    return renderOrbRoomArt({ ...scene, x: scene.x, y: scene.y }, layers,
      layers.mid && !key.endsWith('#upper') && !key.endsWith('#preview') ? await world?.() : undefined);
  }
  if (key === GOLD_ROOM_REPAIR_KEY) {
    const raw = await ensurePixelSceneData(GOLD_ROOM_KEY, { art: false });
    const file = (await getDataZip())?.file('data/materials_gfx/rock_hard_border.png');
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement) || !file)
      throw new Error('Missing captured gold room repair data');
    const texture = decodePngToRgba(await file.async('arraybuffer'));
    const pixels = capturedGoldRepairPixels(raw, texture, { ...scene, x: scene.x ?? 0, y: scene.y ?? 0 });
    const canvas = new OffscreenCanvas(scene.width, scene.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const image = ctx.createImageData(scene.width, scene.height);
    image.data.set(pixels);
    ctx.putImageData(image, 0, 0);
    const bitmap = await createImageBitmap(canvas);
    let blob: Blob | null = null;
    try { blob = await canvas.convertToBlob({ type: 'image/png' }); }
    catch (error) { console.warn("[OSD Bridge] convertToBlob failed (scene won't be cached):", key, error); }
    canvas.width = canvas.height = 0;
    return { bitmap, blob, width: scene.width, height: scene.height, kind: 'composite' };
  }
  const slashIdx = key.indexOf('/');
  const biome = slashIdx >= 0 ? key.substring(0, slashIdx) : '';
  const name = slashIdx >= 0 ? key.substring(slashIdx + 1) : key;

  const caveBiome = carvedRoomBiome(key);
  const waterCave = isWaterCaveLayout(key);
  const exitCapsule = exitCapsuleBackgrounds.has(key);
  const biomeShop = !!biomeShopVisualPath(key);
  const skipBg = biome === 'temple' || (biome === 'general' && !caveBiome);

  const override = config.layerOverrides[name] || config.layerOverrides[key];
  const wantBg = override?.background ?? config.layers.background;
  const wantMid = override?.mid ?? config.layers.mid;
  const wantVis = override?.visual ?? config.layers.visual;

  const part = pitPart(key);
  const visualPath = wantVis && !waterCave && !(biomeShop && wantMid) && part < 0 ? resolveScenePath(idx, key, 'visual') : undefined;
  const bgPath = skipBg || !wantBg ? undefined : part >= 0 ? pitBackground(part)
    : resolveScenePath(idx, key, 'background');

  const zip = await getDataZip();
  let bgData: ImageData | null = null;
  let visualData: ImageData | null = null;

  if (zip && bgPath) {
    const decoded = decodeScenePng(zip, bgPath, !!caveBiome || exitCapsule);
    bgData = exitCapsule ? await decoded : await decoded.catch(() => null);
    if (bgData && scene.width > 0 && bgData.width < scene.width / 2) bgData = null;
  }
  if (exitCapsule && bgPath && !bgData) throw new Error(`Missing exit capsule background: ${bgPath}`);
  if (zip && visualPath) {
    visualData = await decodeScenePng(zip, visualPath, biomeShop).catch(() => null);
  }

  let midBitmap: ImageBitmap | null = null;
  if (wantMid && (exitCapsule || biomeShop)) {
    const raw = await ensurePixelSceneData(key, { art: biomeShop && wantVis });
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement) || scene.x === undefined || scene.y === undefined)
      throw new Error(`Missing scene materials or placement: ${key}`);
    const { loadSceneMaterialPainter } = await import('./terrain-scenes');
    const placed = { ...scene, x: scene.x, y: scene.y };
    const source = { data: raw.imgElement, width: raw.width, height: raw.height, skipEdgeTextures: !!raw.skipEdgeTextures,
      visualArt: biomeShop && wantVis ? raw.visualArt : null };
    const image = new ImageData(raw.width, raw.height);
    image.data.set((await loadSceneMaterialPainter())(placed, source).pixels);
    if (world) {
      const { paintSceneEdges } = await import('./scene-material-edges');
      await paintSceneEdges(image.data, placed, source, await world());
    }
    midBitmap = await createImageBitmap(image);
  } else if (wantMid && waterCave) {
    // Always use the raw source, not a legacy scene instance's flat recolor.
    const raw = await ensurePixelSceneData(scene.key, { art: false });
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement))
      throw new Error(`Missing Water Cave material pixels: ${scene.key}`);
    const { paintWaterCaveScene } = await import('./watercave-scene');
    const pixels = await paintWaterCaveScene({ ...scene, x: scene.x ?? 0, y: scene.y ?? 0 },
      { data: raw.imgElement, width: raw.width, height: raw.height, skipEdgeTextures: raw.skipEdgeTextures }, wantBg, await world?.());
    midBitmap = await imgElementToBitmap(pixels, raw.width, raw.height);
  } else if (wantMid) {
    const rawScene = await ensurePixelSceneData(scene.key, { art: false });
    const arr =
      scene.imgElement instanceof Uint8Array || scene.imgElement instanceof Uint8ClampedArray ? scene.imgElement : null;
    const baseImg = arr || rawScene?.imgElement || getPixelSceneImgElement(scene.key);
    if (baseImg) {
      let recolored: any = baseImg;
      try {
        recolored = recolorSceneVariant(baseImg, caveBiome ? {
          ...scene, variantKey: (scene.variantKey || 'biome=general').replace(/biome=[^&]+/, `biome=${caveBiome}`),
        } : scene, caveBiome || biome);
        if (caveBiome && wantBg) {
          const { loadTerrainBackgrounds, textureColor, compositeTerrain } = await import('./terrain-backgrounds');
          const background = (await loadTerrainBackgrounds([caveBiome])).get(caveBiome)!;
          for (let i = 0; i < baseImg.length; i += 4) {
            if (!baseImg[i + 3] || baseImg[i] !== 0 || baseImg[i + 1] !== 0 || baseImg[i + 2] !== 66) continue;
            const x = (i / 4) % scene.width, y = Math.floor(i / 4 / scene.width);
            let color = textureColor(background, (scene.x ?? 0) + x + 17920, (scene.y ?? 0) + y + 7168);
            if (bgData && x < bgData.width && y < bgData.height) {
              const p = (y * bgData.width + x) * 4, d = bgData.data;
              color = compositeTerrain(((d[p + 3] << 24) | (d[p] << 16) | (d[p + 1] << 8) | d[p + 2]) >>> 0, color);
            }
            recolored[i] = (color >>> 16) & 255;
            recolored[i + 1] = (color >>> 8) & 255;
            recolored[i + 2] = color & 255;
            recolored[i + 3] = color >>> 24;
          }
        }
        for (let i = 0; i < recolored.length; i += 4) {
          const pr = recolored[i],
            pg = recolored[i + 1],
            pb = recolored[i + 2];
          if (pr === 0xff && pg === 0x00 && pb === 0xff) {
            if (recolored[i + 3] === 0xff) {
              recolored[i] = 0x5a;
              recolored[i + 1] = 0x63;
              recolored[i + 2] = 0x69;
            }
          } else if (pr === 0x23 && pg === 0x5a && pb === 0x15) {
            // Music-machine spawn pixel (0x235a15) is registered as a spawn
            // function only in snowchasm, so telescope's clearSpawnPixels never
            // recognizes it in overworld scenes (music_machine_stand) and leaves
            // it as a raw teal dot. Scrub it to transparent.
            recolored[i + 3] = 0;
          }
        }
        if (rawScene?.imgElement instanceof Uint8Array || rawScene?.imgElement instanceof Uint8ClampedArray) {
          applyFlatLiquidArt({ data: rawScene.imgElement, width: rawScene.width, height: rawScene.height },
            recolored, visualData, scene.variantKey);
        }
      } catch (e) {
        recolored = baseImg;
        console.warn('[OSD Bridge] Failed to recolor pixel scene:', scene.key, e);
      }
      midBitmap = await imgElementToBitmap(recolored, scene.width, scene.height);
    } else if (scene.imgElement) {
      midBitmap = await imgElementToBitmap(scene.imgElement, scene.width, scene.height);
    }
  }

  const hasBg = !!bgData;
  const hasMid = !!midBitmap;
  const hasVis = !!visualData;
  if (!hasBg && !hasMid && !hasVis) return null;

  // Determine canvas dimensions matching the original per-branch behavior:
  // single-layer paths used the source's own dimensions, multi-layer used
  // scene.width/height (or max of bg/vis as fallback). Going through a canvas
  // for every path is necessary so we can convertToBlob for the IDB cache.
  let cw: number;
  let ch: number;
  let kind: 'composite' | 'fallback';
  if (hasMid && !hasBg && !hasVis) {
    cw = midBitmap!.width;
    ch = midBitmap!.height;
    kind = waterCave || exitCapsule || biomeShop ? 'composite' : 'fallback';
  } else if (hasVis && !hasBg && !hasMid) {
    cw = visualData!.width;
    ch = visualData!.height;
    kind = 'composite';
  } else if (hasBg && !hasMid && !hasVis) {
    cw = bgData!.width;
    ch = bgData!.height;
    kind = 'composite';
  } else {
    cw = scene.width || Math.max(bgData?.width ?? 0, visualData?.width ?? 0);
    ch = scene.height || Math.max(bgData?.height ?? 0, visualData?.height ?? 0);
    kind = 'composite';
  }
  if (cw <= 0 || ch <= 0) return null;

  const canvas = new OffscreenCanvas(cw, ch);
  // These inputs are decoded CPU pixels and the result is PNG-encoded
  // for persistence. A GPU canvas forces a readback for every scene
  // and competes with the first terrain draw; only the preparatory canvas
  // uses CPU rasterization. The displayed ImageBitmap stays unchanged.
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = false;

  let bgBmp: ImageBitmap | null = null;
  let visBmp: ImageBitmap | null = null;
  if (bgData) {
    bgBmp = await createImageBitmap(bgData);
    ctx.drawImage(bgBmp, 0, 0);
  }
  if (midBitmap) ctx.drawImage(midBitmap, 0, 0);
  if (visualData) {
    visBmp = await createImageBitmap(visualData);
    ctx.drawImage(visBmp, 0, 0);
  }

  const bitmap = await createImageBitmap(canvas);
  let blob: Blob | null = null;
  try {
    blob = await canvas.convertToBlob({ type: 'image/png' });
  } catch (e) {
    console.warn("[OSD Bridge] convertToBlob failed (scene won't be cached):", key, e);
  }

  if (bgBmp) bgBmp.close();
  if (midBitmap) midBitmap.close();
  if (visBmp) visBmp.close();
  canvas.width = canvas.height = 0;

  return { bitmap, blob, width: cw, height: ch, kind };
}
