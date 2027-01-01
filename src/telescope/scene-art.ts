import { cleanSceneColors, clipCavernBackdrop, sceneBitmapColors } from './scene-colors';
import { preparedArtLayer, sceneTexturePeriod } from './prepared-scene-pixels';
import { exitCapsuleBackgrounds, resolveScenePath, decodeScenePng } from './scene-png';
import { pixelSceneConfig } from './scene-options';
import { getDataZip } from '../data-archive';
import { pitPart, pitBackground } from './nightmare-lava-pit';
import { applyFlatLiquidArt } from './scene-liquid-art';
import { encodeSceneBitmap, sceneContext } from './scene-bitmap-storage';
import { GOLD_ROOM_KEY, GOLD_ROOM_REPAIR_KEY, capturedGoldRepairPixels } from './captured-gold-room';
import { NG_PLUS_WALL_TEXTURE, biomeShopVisualPath, carvedRoomBiome, isSkyOrHellRoom, isHourglassCavern, isWaterCaveLayout } from './terrain-metadata';
import { decodePngToRgba } from './png-decode';
import { getPixelSceneImgElement, ensurePixelSceneData, recolorPixelSceneForBiome, recolorPixelScene,
  MATERIAL_COLOR_CONVERSION } from './scene-inputs';
import type { SceneEdgeWorld } from './scene-material-edges';

export { getScenePngIndex, exitCapsuleBackgrounds } from './scene-png';
export { pixelSceneConfig } from './scene-options';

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
    if ((typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) ||
        (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas)) {
      return await createImageBitmap(img);
    }
    const fixed = sceneBitmapColors(img as Uint8ClampedArray | Uint8Array);
    const imageData = new ImageData(fixed, width, height);
    return await createImageBitmap(imageData);
  } catch (e) {
    console.warn('[OSD Bridge] imgElementToBitmap failed:', e);
    return null;
  }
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
  config: Pick<typeof pixelSceneConfig, 'layers' | 'layerOverrides'> & { imageOnly?: boolean } = pixelSceneConfig,
  publish?: import('./scene-bitmap-storage').PublishBitmap,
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
    let texture: import('./terrain-backgrounds').TerrainTexture | undefined =
      preparedArtLayer(GOLD_ROOM_KEY, 'border', NG_PLUS_WALL_TEXTURE, true);
    if (!texture) {
      const file = (await getDataZip('render'))?.file(NG_PLUS_WALL_TEXTURE);
      if (file) texture = decodePngToRgba(await file.async('arraybuffer'));
    }
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement) || !texture)
      throw new Error('Missing captured gold room repair data');
    const pixels = capturedGoldRepairPixels(raw, texture, { ...scene, x: scene.x ?? 0, y: scene.y ?? 0 });
    const ctx = sceneContext(scene.width, scene.height);
    const { canvas } = ctx;
    const image = ctx.createImageData(scene.width, scene.height);
    image.data.set(pixels);
    ctx.putImageData(image, 0, 0);
    const bitmap = await createImageBitmap(canvas);
    // The published bitmap is independent of the canvas used for storage.
    if (publish) await publish(bitmap, scene.width, scene.height, 'composite');
    let blob: Blob | null = null;
    try { if (!config.imageOnly) blob = await encodeSceneBitmap(ctx); }
    catch (error) { console.warn("[OSD Bridge] Scene encoding failed:", key, error); }
    canvas.width = canvas.height = 0;
    return { bitmap, blob, width: scene.width, height: scene.height, kind: 'composite' };
  }
  const slashIdx = key.indexOf('/');
  const biome = slashIdx >= 0 ? key.substring(0, slashIdx) : '';
  const name = slashIdx >= 0 ? key.substring(slashIdx + 1) : key;

  const caveBiome = carvedRoomBiome(key);
  const cavern = isHourglassCavern(key);
  const waterCave = isWaterCaveLayout(key);
  const room = isSkyOrHellRoom(key);
  const exitCapsule = exitCapsuleBackgrounds.has(key);
  const biomeShop = !!biomeShopVisualPath(key);
  const texturedArt = biomeShop || cavern;
  const skipBg = biome === 'temple' || (biome === 'general' && !caveBiome);

  const override = config.layerOverrides[name] || config.layerOverrides[key];
  const wantBg = override?.background ?? config.layers.background;
  const wantMid = override?.mid ?? config.layers.mid;
  const wantVis = override?.visual ?? config.layers.visual;

  const part = pitPart(key);
  const visualPath = wantVis && !room && !waterCave && !(texturedArt && wantMid) && part < 0 ? resolveScenePath(idx, key, 'visual') : undefined;
  const bgPath = room || skipBg || !wantBg ? undefined : part >= 0 ? pitBackground(part)
    : resolveScenePath(idx, key, 'background');

  const zip = bgPath || visualPath ? await getDataZip('render') : undefined;
  // A single room can span three different archive pages. Read the selected
  // layers in parallel within this paint job, then composite in draw order.
  const preserve = !!caveBiome || exitCapsule;
  const [background, visualData, raw] = await Promise.all([
    zip && bgPath ? preparedArtLayer(key, 'background', bgPath, preserve) ??
      decodeScenePng(zip, bgPath, preserve, MATERIAL_COLOR_CONVERSION).catch(error => {
        if (exitCapsule) throw error;
        return null;
      }) : null,
    zip && visualPath ? preparedArtLayer(key, 'visual', visualPath, biomeShop) ??
      decodeScenePng(zip, visualPath, biomeShop, MATERIAL_COLOR_CONVERSION).catch(() => null) : null,
    wantMid || (cavern && bgPath) ? ensurePixelSceneData(exitCapsule || texturedArt || room ? key : scene.key,
      { art: texturedArt && wantVis && wantMid }) : null,
  ]);
  const bgData = background && scene.width > 0 && background.width < scene.width / 2 ? null : background;
  if (cavern && bgData) clipCavernBackdrop(bgData, raw);
  if (exitCapsule && bgPath && !bgData) throw new Error(`Missing exit capsule background: ${bgPath}`);

  let midBitmap: ImageBitmap | null = null;
  let midPixels: ImageData | undefined;
  if (wantMid && (exitCapsule || texturedArt || room)) {
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement) || scene.x === undefined || scene.y === undefined)
      throw new Error(`Missing scene materials or placement: ${key}`);
    const { loadSceneMaterialPainter } = await import('./terrain-scenes');
    const placed = { ...scene, x: scene.x, y: scene.y };
    const source = { data: raw.imgElement, width: raw.width, height: raw.height, skipEdgeTextures: !!raw.skipEdgeTextures,
      visualArt: texturedArt && wantVis ? raw.visualArt : null };
    const image = new ImageData(raw.width, raw.height);
    image.data.set((await loadSceneMaterialPainter())(placed, source).pixels);
    if (world) {
      const { paintSceneEdges } = await import('./scene-material-edges');
      await paintSceneEdges(image.data, placed, source, await world());
    }
    if (publish || (config.imageOnly && !bgData)) midPixels = image;
    else midBitmap = await createImageBitmap(image);
  } else if (wantMid && waterCave) {
    // Always use the raw source, not a legacy scene instance's flat recolor.
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement))
      throw new Error(`Missing Water Cave material pixels: ${scene.key}`);
    const { paintWaterCaveScene } = await import('./watercave-scene');
    const pixels = await paintWaterCaveScene({ ...scene, x: scene.x ?? 0, y: scene.y ?? 0 },
      { data: raw.imgElement, width: raw.width, height: raw.height, skipEdgeTextures: raw.skipEdgeTextures }, wantBg, await world?.());
    if (publish && (pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray))
      midPixels = new ImageData(sceneBitmapColors(pixels), raw.width, raw.height);
    else midBitmap = await imgElementToBitmap(pixels, raw.width, raw.height);
  } else if (wantMid) {
    const arr =
      scene.imgElement instanceof Uint8Array || scene.imgElement instanceof Uint8ClampedArray ? scene.imgElement : null;
    const baseImg = arr || raw?.imgElement || getPixelSceneImgElement(scene.key);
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
        if (sceneTexturePeriod(key) && scene.x !== undefined && scene.y !== undefined && raw?.imgElement) {
          // Use the bake's world-space material selection under the original
          // foreground. Keep FORCE AIR's backdrop and clear markers intact.
          const { loadSceneMaterialPainter } = await import('./terrain-scenes');
          const source = { data: raw.imgElement, width: raw.width, height: raw.height };
          const placed = { ...scene, x: scene.x, y: scene.y };
          const { pixels } = (await loadSceneMaterialPainter())(placed, source);
          const d = source.data;
          for (let i = 0; i < pixels.length; i += 4) {
            if (!d[i + 3] || (!d[i] && !d[i + 1] && d[i + 2] === 66)) continue;
            recolored[i] = pixels[i];
            recolored[i + 1] = pixels[i + 1];
            recolored[i + 2] = pixels[i + 2];
            recolored[i + 3] = pixels[i + 3];
          }
        }
        cleanSceneColors(recolored);
        if (raw?.imgElement instanceof Uint8Array || raw?.imgElement instanceof Uint8ClampedArray) {
          applyFlatLiquidArt({ data: raw.imgElement, width: raw.width, height: raw.height },
            recolored, visualData, scene.variantKey);
        }
      } catch (e) {
        // A texture load failure must not expose the raw material/spawn
        // codes. The flat recolor still contains the original scene art.
        if (recolored === baseImg) throw e;
        console.warn('[OSD Bridge] Failed to recolor pixel scene:', scene.key, e);
      }
      if (publish && (recolored instanceof Uint8Array || recolored instanceof Uint8ClampedArray))
        midPixels = new ImageData(sceneBitmapColors(recolored), scene.width, scene.height);
      else midBitmap = await imgElementToBitmap(recolored, scene.width, scene.height);
    } else if (scene.imgElement) {
      midBitmap = await imgElementToBitmap(scene.imgElement, scene.width, scene.height);
    }
  }

  const hasBg = !!bgData;
  const hasMid = !!midBitmap || !!midPixels;
  const hasVis = !!visualData;
  if (!hasBg && !hasMid && !hasVis) return null;

  // Determine canvas dimensions matching the original per-branch behavior:
  // single-layer paths used the source's own dimensions, multi-layer used
  // scene.width/height (or max of bg/vis as fallback). Going through a canvas
  // for every path lets the cache preserve the drawn colors.
  let cw: number;
  let ch: number;
  let kind: 'composite' | 'fallback';
  if (hasMid && !hasBg && !hasVis) {
    cw = (midPixels ?? midBitmap)!.width;
    ch = (midPixels ?? midBitmap)!.height;
    kind = waterCave || exitCapsule || texturedArt || room ? 'composite' : 'fallback';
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

  // These inputs are decoded CPU pixels and the result is encoded
  // for persistence. A GPU canvas forces a readback for every scene
  // and competes with the first terrain draw; only the preparatory canvas
  // uses CPU rasterization. The displayed ImageBitmap stays unchanged.
  const ctx = sceneContext(cw, ch);
  const { canvas } = ctx;
  ctx.imageSmoothingEnabled = false;

  // The worker already has the original pixels. A draw onto another CPU
  // surface avoids round trips to the main thread for each layer. Keep
  // source-over blending with the same browser implementation.
  const draw = (source: ImageData, first: boolean) => {
    if (first) {
      ctx.putImageData(source, 0, 0);
      return;
    }
    const scratch = sceneContext(source.width, source.height);
    try {
      scratch.putImageData(source, 0, 0);
      ctx.drawImage(scratch.canvas, 0, 0);
    } finally { scratch.canvas.width = scratch.canvas.height = 0; }
  };
  if (bgData) draw(bgData, true);
  if (midPixels) draw(midPixels, !bgData);
  else if (midBitmap) ctx.drawImage(midBitmap, 0, 0);
  if (visualData) draw(visualData, !hasBg && !hasMid);

  const bitmap = await createImageBitmap(canvas);
  if (publish) await publish(bitmap, cw, ch, kind);
  let blob: Blob | null = null;
  try {
    if (!config.imageOnly) blob = await encodeSceneBitmap(ctx);
  } catch (e) {
    console.warn("[OSD Bridge] Scene encoding failed:", key, e);
  }

  if (midBitmap) midBitmap.close();
  canvas.width = canvas.height = 0;

  return { bitmap, blob, width: cw, height: ch, kind };
}
