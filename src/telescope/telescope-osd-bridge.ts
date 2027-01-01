import { wrapsCaveTexture } from "virtual:noitamap-telescope-asset-identity";
import { templeShelfPng } from 'virtual:noitamap-asset-pages';
import { collectedOrbIcon, startupIcon } from "virtual:noitamap-marker-atlas";
import { eyeCanvas } from './eye-art';
import { primeSearchText } from '../search/world-search';
import { entranceBackdrops } from './entrance-backdrops';
import { cavernEdges } from '../regular-background/cavern-edges';
import { loadOnce } from './load-once';
import { sceneArtists, releaseSceneArtists } from './scene-art-client';
import { decodeMarkerSheet } from './marker-sheet';
import { primeEdgePatches } from "./edge-patch-cache";
import { preparedWorldPart, primeWorldPart } from "./prepared-world-cache";
import { pipelineBudget, useParallelPipeline } from './parallel-pipeline';
import { clippingPart, worldBounds } from './viewport-clipping-key';
import { pitPart } from './nightmare-lava-pit';
import { getScenePngIndex, compositeSceneBitmap, pixelSceneConfig, exitCapsuleBackgrounds } from './scene-art';
export { pixelSceneConfig };
import { entranceInput, MINE_ENTRANCE_SUFFIX, backdropCropKey, renderEntranceTile, entranceBackdrop, primeEntranceBackdrops, entranceTileSource, entranceTileKey, minesEntranceScenes, minesEntranceTiles } from './mines-entrance';
import type { SceneEdgeWorld } from './scene-material-edges';
import { visibleWorldSpan } from "./world-coverage";
import * as bootstrap from "../bootstrap";
import { clearPortalAnimations, installPortalAnimations, prepareVisibleSuns } from "../portals";
import { clearLiquidWobble, installLiquidWobble, prepareLiquidOpening } from "../liquids";
import type { LiquidMaskInputs } from "../liquids/mask-provider";
import { materialPreview, settleMaterials } from '../liquids/simulation/mode';
import { basinPlacements, type BasinPlacements } from '../liquids/basin-placements';
import { BASIN_VERSION } from '../liquids/basin-art';
import { liquidMarkerExclusions } from "../liquids/marker-exclusions";
import { capturedWaterMap } from "../liquids/capture-identity";
import { labFloors } from "../liquids/lab-floor";
import { createDustAttribution, usesDustAnimation } from "../portals/attribution";
import { particleIcon, type ParticleIconPOI } from '../portals/icons';
import { canOpenPOIFromCanvas, drawingOwnsMapPointer, onDrawingMapOwnershipChange } from "../drawing/poi-interaction";
import { onProSidebarIntent } from "../pro-sidebar-intent";
import { isDropOverlayActive } from '../drop-overlay';
import { markerCardAnchor, mountPOICardPlacement, type CardAnchor } from './poi-card-placement';
import { POICardLifecycle, type POICardOwner, type POICardRequest } from './poi-card-lifecycle';
import Flatbush from "flatbush";
import { CONTAINER_TYPES } from "./poi-containers";
import { preparedSceneMask, prepareScenePixelInputs, joinScenePixelInputs, openPreparedArt, preparedSceneArt, sceneTexturePeriod } from './prepared-scene-pixels';
import { EGG_SPAWNS } from './egg-spawns';
import { getPOISpawnDetails } from './poi-spawn-details';
import { prepareAssetJobs } from './background-idle';
import type { StaticTerrainMask } from "./static-terrain-mask";
import { loadInstantSceneMasks } from "./instant-scene-masks";
import { GOLD_ROOM_REPAIR_KEY, isCapturedGoldRoom, capturedGoldRepairs } from './captured-gold-room';
import type { TerrainSceneData, TerrainSceneSource } from "./terrain-scenes";
import { questMoonEffect } from './quest-moon';
import { STATIC_TERRAIN_BIOMES as SKIP_BIOMES, BIOME_BACKGROUND_MAP, repeatBottomOrbRooms, isRepeatedTempleTemplate, carvedRoomBiome, isSkyOrHellRoom, isHourglassCavern, isWaterCaveLayout, biomeShopVisualPath } from "./terrain-metadata";
import { clipCavernBackdrop } from './scene-colors';
import { loadWorldArt } from '../worldgen/art';
import { getWorldSize, getWorldCenter } from '../worldgen/biome-layout';
import { isGLTerrainEnabled, isInstantTerrainEnabled, useRenderPerfGeneration } from "../renderer_settings";
import { getWorldMaterialGrid, hasEarlyMaterialGrid, prepareInstantTerrain, primeSavedClip, updateMaterialPreview } from './instant-terrain-backend';
import { installViewportLayerDrawing } from './instant-terrain-viewport';
import { loadTempleMaskPixels, templeExitMask, templeMaskPlacements } from './temple-mask-placements';
import { TEMPLE_SHELF, templeShelfImage, templeShopShelves } from './temple-shop-shelves';
import { WAND_POSITION_VERSION } from './wand-position';
import { TEMPLE_OBJECTS_VERSION } from './temple-objects';
import { saveSpellLandings } from './spell-records';
import { clearTerrainPngEncoders } from './terrain-png-encoder';
import { createScenePrefetch } from "./scene-prefetch";
import { roomArtwork, roomMaterials } from './room-inputs';
import { liveSceneBitmaps, type restoreRecentSceneBitmaps } from './recent-scene-bitmaps';
import { prepareBiomeBackgroundLayer, prepareGeneratedBiomeBackground, attachBiomeBackgroundLayer, clearBiomeBackgroundLayers } from "./biome-background-layer";


const sceneTiles = loadOnce(() => import('./pixel-scene-tile-source'));
const sceneEdges = loadOnce(() => import('./world-edge-detail'));
const sceneGeometry = loadOnce(() => Promise.all([import('./scene-material-edges'), import('./scene-material-grid')]));

let instantTerrainModule: typeof import('./instant-terrain') | undefined;
let instantTerrainLoading: Promise<typeof import('./instant-terrain')> | undefined;
function loadInstantTerrain() {
  return instantTerrainLoading ??= import('./instant-terrain').then(module => {
    instantTerrainModule = module;
    return module;
  }).catch(error => {
    instantTerrainLoading = undefined;
    throw error;
  });
}
function clearInstantTerrain() {
  instantTerrainModule?.clearInstantTerrain();
}
/**
 * telescope-osd-bridge.ts
 *
 * Renders telescope generation results onto an OpenSeadragon viewer.
 * Adds biome overlays progressively (per-biome, per-PW) for visual feedback.
 */

import type { GenerationResult, POI, PixelScene, TileLayer } from './telescope-adapter';
import {
  getPixelSceneData,
  ensurePixelSceneData,
  getAllPixelSceneKeys,
  tryWorldClip,
} from './telescope-adapter';
import { getDataZip, getZip } from '../data-archive';
import { readTelescopeAsset } from './telescope-assets';
import { decodePngToRgba, rgbaToPngBlobUrl, rgbaToPngBlob } from './png-decode';
import { readWandFrame } from './wand-frame';
import { decodeSceneBitmap } from './scene-bitmap-storage';
import {
  getCachedBiomeRender,
  cacheBiomeRender,
  getCachedSceneBitmap,
  cacheSceneBitmap,
  createSceneBitmapBatch,
  getCachedSceneBitmapKeys,
  getCachedSceneBitmapsBulk,
  getCachedBiomeRendersForKey,
} from './tile-cache';
import i18next from '../i18n';
import { attachAlwaysCastPopover, attachWikiLinkPopover, dismissPopovers } from '../popover-util';
import type { GLTerrainDeps } from './gl-terrain-tile-source';
import {
  getActiveDescriptor,
  getActiveSunUnlocks,
  setActiveDescriptor,
  primaryDescriptor,
  isModSourced,
  isVariantReady,
  onAltReady,
  getPoiVariant,
  requestVariant,
  type UnlockDescriptor,
} from '../unlocks-toggle';
import { getCurrentIsDaily, getCurrentDynamicSeed } from '../dynamic-map';
import {
  buildMarkerData,
  buildMarkerIndex,
  canPrepareMarkersInWorker,
  primeMarkerRecords,
  getAtlas,
  getSpritesheet,
  getSpriteKey,
  resolveSpellKey,
  loadSpritesheetAndAtlas,
  FIRST_FRAME_SIZE,
  drawSpriteToCanvas,
  getSpriteNativeSize,
} from './poi-spatial-index';
import type { MarkerData, MarkerIndex, MarkerItem } from './poi-spatial-index';
import { markerAnchor, touchesMarker } from './marker-projection';
import { drawMarkerLayers } from './marker-layers';
import { saveLukkiPoses } from './lukki-records';
import { sharedMarker } from './shared-marker';
import {
  pillarSegmentTitle,
  pillarReqSpec,
  resolvePillarLinkLabel,
  resolvePillarItemName,
  ITEM_LOCALE_NAME_KEYS,
  poiPillarAssociation,
  pillarPlaceAssociation,
  pillarLocationForFlag,
  ITEM_SEARCH_NAME_KEYS,
} from '../data/pillars';
import { createMarkerTileSource } from './marker-tile-source';
import type { SceneTileItem } from './pixel-scene-tile-source';
import { perkNameKey, perkDescKey } from './perk-i18n';
import { canonicalEntityId } from './entity-canonical';
import { formatWandName, getPOIDisplayName } from './poi-display-name';
import { getMimicEntityId, MIMIC_SPRITES_VERSION } from './poi-mimics';
import { legacyBakedMarkerData } from './legacy-baked-markers';
import { PHYSICS_SPRITES_VERSION } from './scale-stones';
import { poiNavigationOffsets } from './poi-navigation-offsets';
import { cameraPixelDelta, readCameraMatrix } from '../portals/geometry';
import { addBakedDZIsToOSD, clipLegacyStatueNuggets, clipPriorBosses, type BakedDziPlacement } from './baked-dzi-loader';
import { gameTranslator } from '../game-translations/translator';
import { isSpoilerFree, getSpoilerCategory, getSpoilerLabel, applySpoilerFree } from '../spoiler-free';
import { isLightMode } from '../light-mode';
import { clearTargetPoiId, updateURLWithUnlocks } from '../data_sources/url';
import spells from '../data/spells.json';
import { CREATURE_DATA } from '../data/creature-data';
import { SPECIAL_WAND_ALIAS } from '../data/special-wands';
import { buildExtendedSection } from '../extended-info';
import perkWiki from '../data/perk-wiki.json';

// Perk page links from the noita.wiki.gg Perks cargo table.
// (baked by build_scripts/generate-perk-wiki.cjs).
const PERK_WIKI: Record<string, { wikipage?: string }> = perkWiki;

declare const OpenSeadragon: any;

// Spell ID → English display name lookup (lazy-init)
let _spellNameById: Map<string, string> | null = null;
function getSpellName(id: string): string {
  if (!_spellNameById) {
    _spellNameById = new Map();
    for (const s of spells) _spellNameById.set(s.id, s.name);
  }
  // Spawners may emit lowercase ids ('rainbow_trail'); spells.json ids are
  // UPPERCASE — try the id verbatim, then uppercased, before the raw fallback.
  return _spellNameById.get(id) ?? _spellNameById.get(id.toUpperCase()) ?? id;
}

let GENERATOR_CONFIG: any;
let TILE_FOREGROUND_COLORS: any;
let createTileOverlaysCheap: any;
/** Set only when the aliased telescope fork ships js/gl/ (vitaminmoo render-perf). */
// A baked Daily never creates a native pyramid. Avoid importing the engine
// and all its material tables just to run an empty cleanup handler.
let clearGLTerrain: (() => void) | undefined;
let glTerrainDeps: GLTerrainDeps | null = null;
let _telescopeModulesLoaded = false;

// ─── Biome Render Order ─────────────────────────────────────────────────────

/** Ordered list of biome keys for progressive rendering. */
const BIOME_RENDER_ORDER: string[] = [
  // Main biomes
  'coalmine',
  'coalmine_alt',
  'excavationsite',
  'fungicave',
  'snowcave',
  'snowcastle',
  'rainforest',
  'rainforest_open',
  'vault',
  'crypt',
  'liquidcave',
  'pyramid',
  'wandcave',
  'sandcave',
  'the_end',
  'fungiforest',
  'rainforest_dark',
  'wizardcave',
  'robobase',
  'meat',
  'vault_frozen',
  'clouds',
  'the_sky',
  'snowchasm',
  // Tower variants
  'tower_end',
  'tower_crypt',
  'tower_vault',
  'tower_rainforest',
  'tower_fungicave',
  'tower_snowcastle',
  'tower_snowcave',
  'tower_excavationsite',
  'tower_coalmine',
  // Extra generation biomes
  'boss_arena',
  'snowcave_secret_chamber',
  'excavationsite_cube_chamber',
  'snowcastle_cavern',
  'snowcastle_hourglass_chamber',
  'pyramid_top',
  'robot_egg',
  'secret_lab',
  'wizardcave_entrance',
  'dragoncave',
];

/** Biomes already baked into the static OSD background map — skip overlay rendering AND biome backgrounds. */


// ─── Sprite Cache ───────────────────────────────────────────────────────────

const spriteUrlCache: Map<string, string> = new Map();
const rotatedSpriteUrlCache: Map<string, { url: string; w: number; h: number }> = new Map();

export async function getWandSprite(spriteName: string): Promise<string | null> {
  if (spriteUrlCache.has(spriteName)) return spriteUrlCache.get(spriteName)!;
  const frame = await readWandFrame(spriteName);
  if (!frame) return null;
  const url = await rgbaToPngBlobUrl(frame.data, frame.width, frame.height);
  spriteUrlCache.set(spriteName, url);
  return url;
}

/**
 * Fetch the wand_ghost (Taikasauva) bestiary icon from data.zip. Falls back
 * to the spell:summon_wandghost atlas sprite if the data.zip fetch fails.
 */
export async function getTaikasauvaIcon(): Promise<string | null> {
  const cacheKey = 'ui_animal_icons/wand_ghost';
  if (spriteUrlCache.has(cacheKey)) return spriteUrlCache.get(cacheKey)!;
  const path = 'data/ui_gfx/animal_icons/wand_ghost.png';
  const zip = await getZip('main', true, path);
  if (zip) {
    const file = zip.file(path);
    if (file) {
      const blob = await file.async('blob');
      const url = URL.createObjectURL(blob);
      spriteUrlCache.set(cacheKey, url);
      return url;
    }
  }
  // Fallback: summon_wandghost spell icon (always in atlas)
  return getPOISpriteFirstFrame({ type: 'spell', item: 'SUMMON_WANDGHOST' });
}

/**
 * Return a tip-up sprite with its native dimensions.
 */
export async function getRotatedWandSprite(spriteName: string): Promise<{ url: string; w: number; h: number } | null> {
  if (rotatedSpriteUrlCache.has(spriteName)) return rotatedSpriteUrlCache.get(spriteName)!;

  // The live sheet already holds the first frame, cropped before rotation.
  const frame = getSpritesheet() && getAtlas()?.[`wand:${spriteName}`];
  if (frame && !isSpoilerFree()) {
    const url = await getPOISpriteFirstFrame({ type: 'wand', sprite: spriteName });
    if (url) {
      const result = { url, w: frame.w, h: frame.h };
      rotatedSpriteUrlCache.set(spriteName, result);
      return result;
    }
  }
  const srcImg = await readWandFrame(spriteName);
  if (!srcImg) return null;
  const sw = srcImg.width;
  const sh = srcImg.height;

  // Rotate 90° CCW: output is sh wide, sw tall
  const outW = sh;
  const outH = sw;
  const rotated = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const srcIdx = (y * sw + x) * 4;
      // 90° CCW: new(x, y) = old(sw-1-y, x) ... actually CCW: new pixel at (y, sw-1-x)
      const dstX = y;
      const dstY = sw - 1 - x;
      const dstIdx = (dstY * outW + dstX) * 4;
      rotated[dstIdx] = srcImg.data[srcIdx];
      rotated[dstIdx + 1] = srcImg.data[srcIdx + 1];
      rotated[dstIdx + 2] = srcImg.data[srcIdx + 2];
      rotated[dstIdx + 3] = srcImg.data[srcIdx + 3];
    }
  }

  const url = await rgbaToPngBlobUrl(rotated, outW, outH);
  const result = { url, w: outW, h: outH };
  rotatedSpriteUrlCache.set(spriteName, result);
  return result;
}

async function ensureTelescopeModules(): Promise<void> {
  if (_telescopeModulesLoaded) return;

  // The interactive renderer has a small index for its opening images.
  // Other file readers open the complete catalog on first use.
  if (!isInstantTerrainEnabled()) await getDataZip();

  const art = await loadWorldArt();
  art.updateSettings({
    clearSpawnPixels: true,
    recolorMaterials: true,
    enableEdgeNoise: true,
    fixHolyMountainEdgeNoise: true,
    enableStaticPixelScenes: 'all',
    skipCosmeticScenes: false,
    excludeTaikasauva: false,
    excludeEdgeCases: false,
    showEnemies: true,
  });

  GENERATOR_CONFIG = art.GENERATOR_CONFIG;
  TILE_FOREGROUND_COLORS = art.TILE_FOREGROUND_COLORS;
  createTileOverlaysCheap = art.createTileOverlaysCheap;

  if (useRenderPerfGeneration() && art.GLTerrainRenderer) {
    glTerrainDeps = {
      tryWorldClip,
      GLTerrainRenderer: art.GLTerrainRenderer,
      initMaterialAtlas: art.initMaterialAtlas,
      getWorldCenter, getWorldSize, GENERATOR_CONFIG,
    };
  }

  // Apply truthy color hack: the library uses `if (foregroundColor)` which
  // fails for color 0 (black). Change 0→1 (near-black) to make it truthy.
  if (TILE_FOREGROUND_COLORS) {
    for (const [key, val] of Object.entries(TILE_FOREGROUND_COLORS)) {
      if (val === 0) (TILE_FOREGROUND_COLORS as any)[key] = 1;
    }
  }

  _telescopeModulesLoaded = true;
}

type OSDViewer = any;

/** Prepare GPU resources while POIs scan; complete scene masks are applied only
 * when renderGenerationResult presents the finished generation. */
export async function prepareInstantTerrainResources(
  terrain: Parameters<typeof prepareInstantTerrain>[0],
  isCurrent = () => true,
  layout?: import('./mines-entrance').EntranceWorld,
): Promise<void> {
  if (!isInstantTerrainEnabled()) return;
  if (layout && isCurrent() && pixelSceneConfig.enabled) prepareEntrance(layout, isCurrent);
  await ensureTelescopeModules();
  if (isCurrent() && glTerrainDeps) {
    // Only onTerrainReady supplies a newly generated entrance layout.
    await prepareInstantTerrain(terrain, glTerrainDeps, 0, undefined, { freshLayout: !!layout, daily: !!layout?.dailySeed });
  }
}

/** Begin the imports normally reached in sequence by the room painter and
 * mountain border, plus the edge texture. Each consumer still owns its
 * seed, material grid, atlas initialization and error handling. */
export function prewarmGeneratedSceneModules() {
  if (!pixelSceneConfig.enabled || isGLTerrainEnabled()) return;
  void Promise.allSettled([
    sceneGeometry(), roomArtwork(), roomMaterials(),
    import('../worldgen/full-scene-data'), import('./scene-paint'),
    import('./terrain-material-colors'), import('./terrain-material-atlas'),
    // Let the shared, versioned texture cache fill before the first
    // worker reaches the entrance stamp. The painter validates the bytes.
    import('../worldgen/terrain-assets').then(api => api.fetchWorldAsset('../data/edge_atlas.bin')),
  ]);
}

/** Start independent presentation downloads alongside generation. */
export function prewarmMapPresentation(gameMode = "normal", capturedBackground = false): Promise<PromiseSettledResult<unknown>[]> {
  const instant = isInstantTerrainEnabled();
  const markers = loadSpritesheetAndAtlas();
  if (instant && gameMode === 'normal' && useParallelPipeline())
    void markers.then(({ spritesheet }) => decodeMarkerSheet(spritesheet)).catch(() => {});
  return Promise.allSettled([markers,
    ...(instant ? [] : [getScenePngIndex()]),
    ...(gameMode === "normal" && !capturedBackground ? [prepareBiomeBackgroundLayer().then(layer => { _bgLayer = layer; })] : []),
    ...(useRenderPerfGeneration() ? [prepareScenePixelInputs()] : []),
    ...(instant && gameMode === 'normal'
      ? [import('../liquids/basin-backdrops').then(api => api.prewarmBasinArt()), cavernEdges()] : []),
    ...(instant ? [loadInstantTerrain(), primeEntranceBackdrops(),
      sceneTiles(), sceneEdges()] : [])]);
}

/**
 * Identify a tiled image as removable seed content, regardless of whether its
 * source.__bakedDzi tag has been set yet. The tag is only applied inside the
 * OSD `success` callback, which fires asynchronously after the first tile
 * loads — between addTiledImage() and success the item is already in the
 * world but un-tagged. A reseed in that window would otherwise treat the
 * in-flight DZI as a base layer (string tilesUrl, no tag) and leave it
 * lingering on top of the new map. Matching the worker hostnames closes the
 * race deterministically.
 */
function isDynamicSeedItem(item: any): boolean {
  const src = item?.source as any;
  if (!src) return false;
  if (src.__seededSkyOverview) return false;
  if (src.__bakedDzi) return true;
  const url: unknown = src.tilesUrl;
  if (typeof url !== 'string') {
    // Custom (non-DZI) tile sources: marker layers, biome bg blob URLs, etc.
    return true;
  }
  // Baked DZIs come from the daily-{left,middle,right}.acidflow.stream and
  // previous-daily-{left,middle,right}.acidflow.stream workers. Anything from
  // those origins is seed-content and must be removable on reseed.
  return /^https:\/\/(?:(?:ng-plus-)?(?:previous-)?daily|nightmare)-(?:left|middle|right)\.acidflow\.stream\//.test(url);
}

const dynamicTiledImages: Set<any> = new Set();
let dynamicOverlayElements: HTMLElement[] = [];
let dynamicBlobUrls: string[] = [];

/**
 * ID of the currently active generation. Used to abort rendering
 * if a newer generation starts while we're awaiting async operations.
 */
let currentGenerationId = 0;
let markerController: AbortController | undefined;
let pendingMarkerProgressGeneration: number | undefined;

/** Unlock variants share terrain, but only the latest marker request may publish. */
function beginMarkerRequest(generationId: number) {
  markerController?.abort();
  markerController = new AbortController();
  const { signal } = markerController;
  if (pendingMarkerProgressGeneration !== generationId) pendingMarkerProgressGeneration = undefined;
  const isCurrent = () => currentGenerationId === generationId && !signal.aborted;
  return {
    isCurrent, signal,
    // An unlock refresh inherits an initial marker layer's unfinished progress.
    // Ordinary unlock changes do not open a new loading interval.
    completeProgress: () => {
      if (!isCurrent() || pendingMarkerProgressGeneration !== generationId) return;
      pendingMarkerProgressGeneration = undefined;
      window.dispatchEvent(new CustomEvent('itemsGenerationProgress', { detail: { percentage: 100 } }));
    },
  };
}

/** Retire terrain work while keeping the outgoing map visible until first paint. */
export function cancelPendingDynamicTerrain(): void {
  // A retired presentation may still be waiting for modules or scene masks,
  // before addInstantTerrain creates the lifetime that clear can abort.
  currentGenerationId++;
  markerController?.abort();
  pendingMarkerProgressGeneration = undefined;
  clearInstantTerrain();
}

/**
 * Remove all dynamic map overlays from the viewer.
 */
export function clearDynamicOverlays(viewer: any, keepBiomeBackgrounds = false): void {
  resetPOICardContext(viewer);
  loadedSceneGroups = undefined;
  suspendedMarkerContext = null;
  clearLiquidWobble();
  clearPortalAnimations();
  cancelPendingDynamicTerrain();
  if (!keepBiomeBackgrounds) {
    releaseSceneArtists();
    liveSceneBitmaps.clear();
    entranceBackdrops.clear();
    resetPersistentBiomeBackgrounds();
    clearBiomeBackgroundLayers(viewer);
  }

  // Drop the GL terrain's GPU resources: they are keyed to the outgoing seed's
  // layer buffers, and the atlas alone is several MiB of texture.
  clearGLTerrain?.();
  clearTerrainPngEncoders();

  markerTiledImage = null;

  // Remove ALL world items that aren't base static DZI tiles.
  // This is more robust than tracking individual items, because addTiledImage
  // success callbacks are async and can slip past Set-based tracking.
  try {
    const world = viewer.world;
    for (let i = world.getItemCount() - 1; i >= 0; i--) {
      const item = world.getItemAt(i);
      // Keep the static capture. isDynamicSeedItem also matches baked
      // DZIs by worker hostname, so in-flight items whose success callback
      // hasn't yet set __bakedDzi still get cleaned up.
      if (item && isDynamicSeedItem(item) && !(keepBiomeBackgrounds && item.source.__biomeBg)) {
        world.removeItem(item);
      }
    }
  } catch {}
  dynamicTiledImages.clear();
  (viewer.viewer ?? viewer).forceRedraw?.();

  for (const el of dynamicOverlayElements) {
    try {
      viewer.removeOverlay(el);
      el.remove();
    } catch {}
  }
  dynamicOverlayElements = [];
  activeOrbTargets = [];

  // Drop any HV ring overlays from the previous generation. The predicate is
  // retained — when the new markerData is set the rings rebuild for that map.
  clearHighValueOverlays(viewer);
  activeMarkerData = null;

  // Delay revocation to give OSD time to release the resources
  const urlsToRevoke = [...dynamicBlobUrls];
  dynamicBlobUrls = [];
  setTimeout(() => {
    for (const url of urlsToRevoke) {
      URL.revokeObjectURL(url);
    }
  }, 2000);
}

/**
 * Check if dynamic overlays are still present in the OSD viewer.
 */
export function hasDynamicOverlays(): boolean {
  return dynamicTiledImages.size > 0;
}

// ─── Biome background layer ─────────────────────────────────────────────────

let _bgLayer: Awaited<ReturnType<typeof prepareBiomeBackgroundLayer>> | undefined;
let _bgEpoch = 0;

/** Prepare original artwork once and show native tiled backgrounds immediately. */
export async function ensurePersistentBiomeBackgrounds(viewer: any, isCurrent = () => true): Promise<void> {
  if (isGLTerrainEnabled() || (viewer.viewer ?? viewer).__regularBackground) return;
  const epoch = _bgEpoch;
  _bgLayer = await prepareBiomeBackgroundLayer();
  if (epoch !== _bgEpoch || !isCurrent()) return;
  // Once accepted, the ordinary background belongs to the map mode. A new
  // seed can arrive before OSD attaches it. Hard navigation retires its epoch.
  addBiomeBgToOSD(viewer);
}

/** Keep original textures and bounded tiles ready when returning to dynamic. */
export function resetPersistentBiomeBackgrounds(): void {
  _bgEpoch++;
}

/** Keep shared artwork below outgoing and incoming seed layers. */
export function addBiomeBgToOSD(viewer: any, isCurrent = () => true, layer = _bgLayer,
  worldSize = 70, worlds = isLightMode() ? [0] : [-1, 0, 1]): void {
  if (!layer) return;
  const epoch = _bgEpoch;
  const world = viewer.world;
  let index = 0;
  while (index < world.getItemCount() && !isDynamicSeedItem(world.getItemAt(index))) index++;
  attachBiomeBackgroundLayer(viewer, layer,
    worlds.map(pw => pw * worldSize * 512),
    () => epoch === _bgEpoch && isCurrent(),
    item => dynamicTiledImages.add(item), index);
}

/**
 * Convert an OffscreenCanvas to a blob URL.
 */
async function offscreenCanvasToBlobUrl(canvas: OffscreenCanvas): Promise<string> {
  const blob = await offscreenCanvasToBlob(canvas);
  const url = URL.createObjectURL(blob);
  dynamicBlobUrls.push(url);
  return url;
}

/**
 * Convert an OffscreenCanvas to a PNG Blob (used for caching to IndexedDB).
 * Mirrors offscreenCanvasToBlobUrl's fingerprint-protection-friendly path.
 */
async function offscreenCanvasToBlob(canvas: OffscreenCanvas): Promise<Blob> {
  const rawData = (canvas as any).__noitamap_rawImageData as ImageData | undefined;
  if (rawData) {
    return await rgbaToPngBlob(rawData.data, rawData.width, rawData.height);
  }
  try {
    const ctx = canvas.getContext('2d');
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return await rgbaToPngBlob(imageData.data, imageData.width, imageData.height);
    }
  } catch {}
  return await canvas.convertToBlob({ type: 'image/png' });
}

/**
 * Convert an HTMLCanvasElement to a blob URL.
 */
async function canvasToBlobUrl(canvas: HTMLCanvasElement): Promise<string> {
  const rawData = (canvas as any).__noitamap_rawImageData as ImageData | undefined;
  if (rawData) {
    const url = await rgbaToPngBlobUrl(rawData.data, rawData.width, rawData.height);
    dynamicBlobUrls.push(url);
    return url;
  }

  const blob = await new Promise<Blob | null>(resolve => {
    canvas.toBlob(b => resolve(b), 'image/png');
  });

  if (!blob) throw new Error('Failed to create blob from canvas');

  const url = URL.createObjectURL(blob);
  dynamicBlobUrls.push(url);
  return url;
}

// ─── Progressive Biome Rendering ────────────────────────────────────────────

/**
 * Progressively add biome tile overlays to OSD, one biome at a time.
 * Center world (PW 0) renders first, then east (PW 1), then west (PW -1).
 *
 * For each PW, we call createTileOverlaysCheap once to compute all overlays,
 * then iterate through biomes in render order — converting each small overlay
 * canvas to a blob URL and adding it to OSD individually. Each overlay canvas
 * is small (100-500px), so PNG encode per biome is near-instant.
 */
async function addBiomeLayersProgressively(
  viewer: OSDViewer,
  result: GenerationResult,
  generationId: number,
  onFirstPwReady?: () => void,
  cacheKey?: string
): Promise<void> {
  // Fire a 0% event before the blocking ensureTelescopeModules() call
  // so the loading bar becomes visible/active immediately.
  window.dispatchEvent(new CustomEvent('biomeGenerationProgress', { detail: { percentage: 0 } }));
  await ensureTelescopeModules();

  if (isGLTerrainEnabled()) {
    if (!glTerrainDeps) throw new Error("Full-resolution terrain modules are missing");
    const { addFullPixelLayers, clearGLTerrain: dispose } = await import('./full-pixel-layers');
    clearGLTerrain = dispose;
    const sceneData = await prepareTerrainSceneData(result);
    await addFullPixelLayers(viewer, { ...result, sceneData }, glTerrainDeps,
      () => currentGenerationId === generationId,
      item => dynamicTiledImages.add(item), onFirstPwReady);
    return;
  }

  const { tileLayers, biomeData, isNGP, worldCenter, parallelWorlds } = result;
  const w = result.worldSize;
  const pwOffsetPixels = w * 512;
  const pws = parallelWorlds || [-1, 0, 1];

  // Sort PWs: center (0) first, then positive (east), then negative (west)
  const pwOrder = [...pws].sort((a, b) => {
    if (a === 0) return -1;
    if (b === 0) return 1;
    return b - a;
  });

  // Build biomeName → layer indices lookup (biomes can have multiple parts)
  const layerIndicesByBiome = new Map<string, number[]>();
  for (let i = 0; i < tileLayers.length; i++) {
    const layer = tileLayers[i];
    if (layer.biomeName) {
      const arr = layerIndicesByBiome.get(layer.biomeName);
      if (arr) arr.push(i);
      else layerIndicesByBiome.set(layer.biomeName, [i]);
    }
  }

  // Build ordered render list (skip prebaked biomes, include fallbacks)
  const orderedBiomes = BIOME_RENDER_ORDER.filter(b => !SKIP_BIOMES.has(b));
  const orderedSet = new Set<string>(orderedBiomes);
  const unorderedBiomes: string[] = [];
  for (const [biomeName] of layerIndicesByBiome) {
    if (!orderedSet.has(biomeName) && !SKIP_BIOMES.has(biomeName)) {
      unorderedBiomes.push(biomeName);
    }
  }
  const allBiomesToRender = [...orderedBiomes, ...unorderedBiomes];
  console.log(`[OSD Bridge] biome layer names in tileLayers:`, Array.from(layerIndicesByBiome.keys()));
  console.log(`[OSD Bridge] unordered biomes to render:`, unorderedBiomes);

  const anchorY = -(14 * 512);

  // Count total steps for progress: each PW × number of active vertical planes
  // Order: main world first (0), then heaven (-1), then hell (1)
  const pvtList = [0, -1, 1].filter(pvt => {
    if (pvt < 0 && !biomeData.heavenPixels) return false;
    if (pvt > 0 && !biomeData.hellPixels) return false;
    return true;
  });
  const totalSteps = pwOrder.length * pvtList.length;
  let stepsDone = 0;

  // Bulk-fetch all cached biome renders for this seed in one IDB transaction.
  // Way faster than N separate IDB reads (each transaction has high overhead in
  // Brave/FF — ~5s extra on F5 with 9 PWs).
  const bulkBiomeCache = cacheKey && !isGLTerrainEnabled() ? await getCachedBiomeRendersForKey(cacheKey) : new Map();
  const [{ ApproximateCompositeReuse, canShareApproximateComposites }, { TerrainPngEncoder }] = await Promise.all([
    import('./approximate-composite-reuse'), import('./terrain-png-encoder'),
  ]);
  let pngEncoder: InstanceType<typeof TerrainPngEncoder> | undefined;
  let workerPngAvailable = typeof Worker !== 'undefined';
  const encodeComposite = async (canvas: OffscreenCanvas): Promise<Blob | null> => {
    if (workerPngAvailable) {
      try {
        pngEncoder ??= new TerrainPngEncoder();
        const pixels = (canvas as any).__noitamap_rawImageData as ImageData | undefined
          ?? canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        return await pngEncoder.encode(pixels.data, pixels.width, pixels.height);
      } catch (error) {
        pngEncoder?.dispose();
        if (currentGenerationId !== generationId) return null;
        workerPngAvailable = false;
        console.warn('[OSD Bridge] Terrain PNG worker unavailable; using local encoder:', error);
      }
    }
    return offscreenCanvasToBlob(canvas);
  };
  const shareHorizontal = canShareApproximateComposites(result);
  const composites = new ApproximateCompositeReuse(pwOffsetPixels, shareHorizontal);
  // Existing caches may contain any horizontal world. Reuse those pixels even
  // if the main-world entry is missing, without changing the cache schema.
  for (const cached of bulkBiomeCache.values()) composites.remember(cached.pw, cached.pvt, cached);
  const compositeURLs = new Map<Blob, string>();
  const urlForComposite = (blob: Blob): string => {
    let url = compositeURLs.get(blob);
    if (!url) {
      url = URL.createObjectURL(blob);
      compositeURLs.set(blob, url);
      dynamicBlobUrls.push(url);
    }
    return url;
  };

  try {
    for (let pwIdx = 0; pwIdx < pwOrder.length; pwIdx++) {
      const pw = pwOrder[pwIdx];
      const span = visibleWorldSpan(pw, pwOffsetPixels, result.gameMode, result.isNGP);
      if (currentGenerationId !== generationId) return;

      for (const pvt of pvtList) {
        // Report progress before CPU-heavy work
        const progress = Math.round((stepsDone / totalSteps) * 100);
        window.dispatchEvent(new CustomEvent('biomeGenerationProgress', { detail: { percentage: progress } }));

        // Yield briefly so the browser can paint the progress update before we block the main thread.
        await new Promise(r => setTimeout(r, 0));
        if (currentGenerationId !== generationId) return;

        const isFirstPw = pw === 0 && pvt === 0;

        // ── Cache fast path: blob already rendered for this (seed, pw, pvt) ──
        {
          const cached = composites.get(pw, pvt);
          if (cached) {
            const url = urlForComposite(cached.blob);
            viewer.addTiledImage({
              tileSource: { type: 'image', url, buildPyramid: false },
              x: cached.minX,
              y: cached.minY,
              width: cached.osdWidth,
              success: (event: any) => {
                if (currentGenerationId !== generationId) {
                  try {
                    viewer.world.removeItem(event.item);
                  } catch {}
                  return;
                }
                try {
                  event.item.source.__biomeComposite = true;
                } catch {}
                dynamicTiledImages.add(event.item);
              },
            });
            if (isFirstPw && onFirstPwReady) {
              try {
                onFirstPwReady();
              } catch (e) {
                console.warn('[OSD Bridge] onFirstPwReady threw:', e);
              }
              await new Promise(r => setTimeout(r, 0));
              await new Promise(r => requestAnimationFrame(() => r(null)));
            }
            stepsDone++;
            continue;
          }
        }

        // Render each vertical plane once. NG0 horizontal worlds reuse these
        // exact pixels above; scenes and POIs remain world-specific.
        const overlays: (OffscreenCanvas | null)[] = createTileOverlaysCheap(biomeData, tileLayers, pw, pvt, isNGP, result.gameMode);

        if (currentGenerationId !== generationId) return;

        // ── Composite all biome overlays into one canvas per PW ──────────────
        // Instead of adding 50+ individual TiledImages (which overwhelms the
        // canvas drawer in Firefox), we merge them into a single image.

        // First pass: determine bounding box across all non-empty overlays
        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        const validOverlays: { overlay: OffscreenCanvas; x: number; y: number; osdWidth: number }[] = [];
        for (const biomeName of allBiomesToRender) {
          const layerIdxArr = layerIndicesByBiome.get(biomeName);
          if (!layerIdxArr) continue;

          for (const layerIdx of layerIdxArr) {
            const overlay = overlays[layerIdx];
            if (!overlay || overlay.width === 0 || overlay.height === 0) continue;

            const layer = tileLayers[layerIdx];
            const x = -(worldCenter * 512) + pw * pwOffsetPixels + layer.correctedX;
            const y = anchorY + layer.correctedY + pvt * 24576;
            const osdWidth = overlay.width * 10;
            const osdHeight = overlay.height * 10;
            if (Math.abs(pw) === 2 && (result.gameMode === "nightmare" || result.isNGP) &&
              (x + osdWidth <= span.minX || x >= span.minX + span.width)) continue;

            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x + osdWidth);
            maxY = Math.max(maxY, y + osdHeight);

            validOverlays.push({ overlay, x, y, osdWidth });
          }
        }

        if (validOverlays.length === 0) {
          stepsDone++;
          continue;
        }

        if (currentGenerationId !== generationId) return;

        // Create a composited canvas at the same pixel density (1 pixel = 10 OSD units)
        const compositeW = Math.ceil((maxX - minX) / 10);
        const compositeH = Math.ceil((maxY - minY) / 10);
        const compositeCanvas = new OffscreenCanvas(compositeW, compositeH);
        const compositeCtx = compositeCanvas.getContext('2d')!;

        // ── GPU-accelerated compositing (all browsers) ──
        for (const { overlay, x, y } of validOverlays) {
          const px = Math.round((x - minX) / 10);
          const py = Math.round((y - minY) / 10);
          compositeCtx.drawImage(overlay, px, py);
        }
        const blob = await encodeComposite(compositeCanvas);
        if (!blob || currentGenerationId !== generationId) return;
        const url = urlForComposite(blob);

        const osdWidth = compositeW * 10;
        composites.remember(pw, pvt, { blob, minX, minY, osdWidth });
        // Store one horizontal copy per plane, including when only a side world
        // was requested. Older per-world cached entries remain readable.
        if (cacheKey) {
          const storedPw = shareHorizontal ? 0 : pw;
          const stored = composites.get(storedPw, pvt)!;
          cacheBiomeRender(cacheKey, storedPw, pvt, blob, stored).catch(e =>
            console.warn('[OSD Bridge] cacheBiomeRender failed:', e)
          );
        }
        viewer.addTiledImage({
          tileSource: { type: 'image', url, buildPyramid: false },
          x: minX,
          y: minY,
          width: osdWidth,
          success: (event: any) => {
            if (currentGenerationId !== generationId) {
              try {
                viewer.world.removeItem(event.item);
              } catch {}
              return;
            }
            try {
              event.item.source.__biomeComposite = true;
            } catch {}
            dynamicTiledImages.add(event.item);
          },
        });

        if (isFirstPw && onFirstPwReady) {
          // Fire after queueing PW 0,0 (don't wait for OSD's success callback —
          // it's blocked by the loop's subsequent CPU-heavy iterations).
          // Yield twice so the browser can paint the indicator hiding before
          // the next PW iteration blocks the main thread for ~100ms.
          try {
            onFirstPwReady();
          } catch (e) {
            console.warn('[OSD Bridge] onFirstPwReady threw:', e);
          }
          await new Promise(r => setTimeout(r, 0));
          await new Promise(r => requestAnimationFrame(() => r(null)));
        }

        stepsDone++;
      }
    }
  } finally {
    pngEncoder?.dispose();
  }

  // Report 100% completion
  window.dispatchEvent(new CustomEvent('biomeGenerationProgress', { detail: { percentage: 100 } }));
}

// ─── Headless biome-region export (build-daily-seed-images.cjs) ─────────────

export interface BiomeRegionImage {
  pw: number;
  pvt: number;
  /** OSD top-left corner (seed-anchored world coords) — the x/y the live render
   *  passes to viewer.addTiledImage. Use as-is when re-loading the pyramid. */
  minX: number;
  minY: number;
  /** OSD width of the placed image (= compositeW * scale). */
  osdWidth: number;
  /** Nearest-neighbour factor OSD applies on display. The 10x upscale + bg
   *  composite happens downstream in build-daily-seed-images.cjs. */
  scale: number;
  compositeW: number;
  compositeH: number;
  /** PNG bytes (base64) of the native overlay composite. */
  small: string;
  /** PNG bytes (base64) of the per-pixel biome-bg index mask, at the same
   *  scale as `small`. RGB encodes a biome index (look up in biomeIndex);
   *  alpha=255 means "use that biome's bg PNG", alpha=0 means "outside biome —
   *  transparent, let static bg show through". Only present for pvt=0 (main
   *  world); heaven/hell regions skip the mask and emit transparent gaps. */
  mask?: string;
}

export interface BiomeRegionExportResult {
  /** Per-region output. */
  regions: BiomeRegionImage[];
  /** Biome-index lookup: index -> biome bg PNG filename (basename of
   *  noitamap/public/biome_bg/<filename>). Indices are RGB-encoded in the
   *  per-region mask PNGs. Stable across one bake's regions. */
  biomeIndex: Record<number, string>;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as any);
  }
  return btoa(bin);
}

// ─── Decoration bake export (pixel scenes + POI marker sprites) ─────────────
//
// The bake page calls prepareDecorationExport() once (builds the full draw
// list: every scene composite + every marker sprite at world coords), then
// exportDecorationCell() per non-empty 2048px grid cell. The node compositor
// alpha-blends the cells onto the upscaled region fulls before stitching, so
// the deployed pyramids carry scenes + creatures in their pixels and the live
// map skips both visual layers entirely (clicks keep working off the spatial
// index; see renderGenerationResult's decorBaked path).

interface DecorDraw {
  img: CanvasImageSource;
  // Optional spritesheet source rect (markers); scenes draw the full bitmap.
  sx?: number;
  sy?: number;
  sw?: number;
  sh?: number;
  x: number;
  y: number;
  w: number;
  h: number;
  // Taikasauva ("alive") wands draw rotated 90deg CCW (tip-up -> tip-left).
  rot?: boolean;
}
const DECOR_CELL = 2048;
let _decorDraws: DecorDraw[] | null = null;

function showTempleShelves() {
  return pixelSceneConfig.enabled && pixelSceneConfig.categories.temple && pixelSceneConfig.layers.visual;
}

// The altar itself is in the captured background. The seed-dependent
// platforms remain a separate decoration, including on native terrain.
function sceneDecorations(result: GenerationResult, entrance: boolean) {
  const scenes = entrance ? minesEntranceTiles(result) : [];
  if (showTempleShelves()) scenes.push(...templeShopShelves(result));
  return scenes;
}

export async function prepareDecorationExport(
  result: GenerationResult,
  includeScenes = true
): Promise<{ cellSize: number; cells: { cx: number; cy: number }[]; mimicSpritesVersion: number; physicsSpritesVersion: number;
  templeShelvesBaked: boolean; templeCardsSettled: boolean; wandPositionVersion: number;
  templeObjectVersion: number; lukkiPoses: Record<number, string>; spellLandings: Record<number, string> } | null> {
  const draws: DecorDraw[] = [];

  // 1. Pixel scenes (z-order below markers, so pushed first).
  const decorationResult = includeScenes ? result : {
    ...result,
    pixelScenesByPW: Object.fromEntries(Object.entries(result.pixelScenesByPW).map(([key, scenes]) =>
      [key, scenes.filter(scene => scene.key.startsWith('static_tile/') && !isRepeatedTempleTemplate(scene))])),
  };
  const built = await buildSceneBitmaps(decorationResult, null, sceneDecorations(result, includeScenes), false, result);
  if (!built) return null;
  for (const scene of built.validScenes) {
    const bmp = built.bitmapByKey.get(built.renderKey(scene));
    if (scene.entranceParts && (!bmp || bmp.width !== scene.width || bmp.height !== scene.height))
      throw new Error(`Missing baked Mines entrance at ${scene.x},${scene.y}: ${scene.key}`);
    if (scene.key === TEMPLE_SHELF && (!bmp || bmp.width !== scene.width || bmp.height !== scene.height))
      throw new Error(`Missing baked Holy Mountain shelf at ${scene.x},${scene.y}`);
    if (!bmp) continue;
    draws.push({ img: bmp, x: scene.x, y: scene.y, w: scene.width, h: scene.height });
  }
  const sceneCount = draws.length;

  // 2. POI marker sprites. Mirrors marker-tile-source.ts at drawScale=1 with
  // no spoiler scrub (bake is always full-detail; spoiler-free is disabled on
  // baked seeds client-side).
  const md = await buildMarkerData(result);
  for (const item of md.items) {
    drawMarkerLayers(md.atlas, item.spriteKey, false, !!item.poi?.isTaikasauva, item.w, item.h,
      item.osdX, item.osdY, 0, 0, 0, 0, 1, 0, (sx, sy, sw, sh, x, y, w, h, rot) => {
        draws.push({ img: md.spritesheet, sx, sy, sw, sh, x, y, w, h, rot });
      });
  }
  _decorDraws = draws;

  // Non-empty cells on the absolute world grid (cell x0 = cx * DECOR_CELL).
  const cellSet = new Set<string>();
  for (const d of draws) {
    const cx0 = Math.floor(d.x / DECOR_CELL),
      cx1 = Math.floor((d.x + d.w - 1) / DECOR_CELL);
    const cy0 = Math.floor(d.y / DECOR_CELL),
      cy1 = Math.floor((d.y + d.h - 1) / DECOR_CELL);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) cellSet.add(`${cx},${cy}`);
  }
  const cells = [...cellSet].map(s => {
    const [cx, cy] = s.split(',').map(Number);
    return { cx, cy };
  });
  console.log(
    `[OSD Bridge] Decor export prepared: ${sceneCount} scenes + ${draws.length - sceneCount} sprite layers, ${cells.length} cells`
  );
  return { cellSize: DECOR_CELL, cells, mimicSpritesVersion: MIMIC_SPRITES_VERSION, physicsSpritesVersion: PHYSICS_SPRITES_VERSION,
    templeShelvesBaked: showTempleShelves(), templeCardsSettled: true, wandPositionVersion: WAND_POSITION_VERSION,
    templeObjectVersion: TEMPLE_OBJECTS_VERSION,
    spellLandings: saveSpellLandings(md.items, result.worldSize),
    lukkiPoses: saveLukkiPoses(md.items, result.worldSize) };
}

/** Render one decor grid cell; returns a PNG data URL or null when empty. */
export function exportDecorationCell(cx: number, cy: number): string | null {
  if (!_decorDraws) return null;
  const x0 = cx * DECOR_CELL,
    y0 = cy * DECOR_CELL;
  const hits = _decorDraws.filter(
    d => d.x < x0 + DECOR_CELL && d.x + d.w > x0 && d.y < y0 + DECOR_CELL && d.y + d.h > y0
  );
  if (hits.length === 0) return null;
  const canvas = document.createElement('canvas');
  canvas.width = DECOR_CELL;
  canvas.height = DECOR_CELL;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  for (const d of hits) {
    if (d.sw !== undefined) {
      if (d.rot) {
        const cx = d.x - x0 + d.w / 2;
        const cy = d.y - y0 + d.h / 2;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(-Math.PI / 2); // tip-up -> tip-left
        ctx.drawImage(d.img, d.sx!, d.sy!, d.sw!, d.sh!, -d.w / 2, -d.h / 2, d.w, d.h);
        ctx.restore();
      } else {
        ctx.drawImage(d.img, d.sx!, d.sy!, d.sw!, d.sh!, d.x - x0, d.y - y0, d.w, d.h);
      }
    } else {
      ctx.drawImage(d.img, d.x - x0, d.y - y0, d.w, d.h);
    }
  }
  return canvas.toDataURL('image/png');
}

export function releaseDecorationExport(): void {
  _decorDraws = null;
}

/**
 * Re-render the 9 biome regions (3 horizontal PWs × 3 verticals: main/heaven/
 * hell) for a finished generation, plus per-region biome-bg masks (main world
 * only) so a downstream Node compositor can stamp the live map's biome
 * backgrounds in at native scale before stitching. Heaven/hell regions get a
 * solid black bg downstream (matches the live map, which doesn't paint biome
 * bgs in those planes). Empty regions are skipped and logged.
 */
export async function exportBiomeRegionImages(result: GenerationResult): Promise<BiomeRegionExportResult> {
  await ensureTelescopeModules();

  const { tileLayers, biomeData, isNGP, worldCenter, parallelWorlds } = result;
  const w = result.worldSize;
  const pwOffsetPixels = w * 512;
  const pws = parallelWorlds || [-1, 0, 1];
  const pwOrder = [...pws].sort((a, b) => {
    if (a === 0) return -1;
    if (b === 0) return 1;
    return b - a;
  });

  const layerIndicesByBiome = new Map<string, number[]>();
  for (let i = 0; i < tileLayers.length; i++) {
    const layer = tileLayers[i];
    if (layer.biomeName) {
      const arr = layerIndicesByBiome.get(layer.biomeName);
      if (arr) arr.push(i);
      else layerIndicesByBiome.set(layer.biomeName, [i]);
    }
  }
  const orderedBiomes = BIOME_RENDER_ORDER.filter(b => !SKIP_BIOMES.has(b));
  const orderedSet = new Set<string>(orderedBiomes);
  const unorderedBiomes: string[] = [];
  for (const [biomeName] of layerIndicesByBiome) {
    if (!orderedSet.has(biomeName) && !SKIP_BIOMES.has(biomeName)) unorderedBiomes.push(biomeName);
  }
  const allBiomesToRender = [...orderedBiomes, ...unorderedBiomes];

  const anchorY = -(14 * 512);
  const pvtList = [0, -1, 1].filter(pvt => {
    if (pvt < 0 && !biomeData.heavenPixels) return false;
    if (pvt > 0 && !biomeData.hellPixels) return false;
    return true;
  });

  // Load the static-map biome boundary polygons (same source the live bg
  // renderer uses). Polygons live in static-map coords:
  //   gx = svgX * CHUNK_SIZE + MAP_TOP_LEFT_X
  //   gy = svgY * CHUNK_SIZE + BIOME_IMAGE_TOP_Y
  // Per pw the bg translates by pw * pwOffsetPixels horizontally.
  const boundaryData = (await import('../data/biome_boundries_py.json')).default as any;
  const biomesWithBg = (boundaryData?.biomes ?? []).filter(
    (b: any) => b.filename && BIOME_BACKGROUND_MAP[b.filename] && !SKIP_BIOMES.has(b.filename)
  );
  // Stable index assignment: each biome's `filename` -> integer index ≥ 1.
  // 0 is reserved for "no biome" (alpha=0 in the mask).
  const biomeIndex: Record<number, string> = {};
  const indexByFilename = new Map<string, number>();
  biomesWithBg.forEach((b: any, i: number) => {
    const idx = i + 1;
    indexByFilename.set(b.filename, idx);
    // Value is the bg PNG basename so the Node side can fetch
    // noitamap/public/biome_bg/<file>.
    const bgPath = BIOME_BACKGROUND_MAP[b.filename];
    biomeIndex[idx] = bgPath.split('/').pop() || bgPath;
  });

  const CHUNK = 512;
  const MAP_TOP_LEFT_X = -17920;
  const BIOME_IMAGE_TOP_Y = -14 * CHUNK;

  // Fold POI marker extents into region bounds. Region X/Y come only from biome
  // tile overlays, but markers are baked into decor cells at absolute world
  // coords and the upscale compositor only samples decor inside [minX, maxX) x
  // [minY, maxY). A marker past the biome edge (e.g. the gun_room "It's a wand,
  // ok?" experimental wand at x~16121, east of pw=0's biome edge ~15870 and west
  // of pw=1's ~18940) lands in an inter-region gap and is clipped from the baked
  // DZI on every bake — even though the live map shows it (markers are a separate
  // OSD layer there). Group marker extents by world column (round(osdX/stride))
  // so a cross-column POI misfiled into another pw's poisByPW bucket expands the
  // region it actually sits in, never balloons a wrong region or double-draws.
  const markerBoundsByCol = new Map<number, { minX: number; minY: number; maxX: number; maxY: number }>();
  try {
    const md = await buildMarkerData(result);
    for (const it of md.items) {
      const col = Math.round(it.osdX / pwOffsetPixels);
      const key = Array.isArray(it.spriteKey) ? it.spriteKey[0] : it.spriteKey;
      const sprite = markerAnchor(key, md.atlas);
      const l = it.osdX - (sprite?.ox ?? it.w / 2), r = l + it.w;
      const t = it.osdY - (sprite?.oy ?? it.h / 2), b = t + it.h;
      const cur = markerBoundsByCol.get(col);
      if (cur) {
        if (l < cur.minX) cur.minX = l;
        if (r > cur.maxX) cur.maxX = r;
        if (t < cur.minY) cur.minY = t;
        if (b > cur.maxY) cur.maxY = b;
      } else {
        markerBoundsByCol.set(col, { minX: l, minY: t, maxX: r, maxY: b });
      }
    }
  } catch (e) {
    console.warn('[export] marker-bounds fold skipped:', e);
  }

  const out: BiomeRegionImage[] = [];

  for (const pw of pwOrder) {
    for (const pvt of pvtList) {
      const overlays: (OffscreenCanvas | null)[] = createTileOverlaysCheap(biomeData, tileLayers, pw, pvt, isNGP, result.gameMode);

      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      const validOverlays: { overlay: OffscreenCanvas; x: number; y: number }[] = [];
      for (const biomeName of allBiomesToRender) {
        const layerIdxArr = layerIndicesByBiome.get(biomeName);
        if (!layerIdxArr) continue;
        for (const layerIdx of layerIdxArr) {
          const overlay = overlays[layerIdx];
          if (!overlay || overlay.width === 0 || overlay.height === 0) continue;
          const layer = tileLayers[layerIdx];
          const x = -(worldCenter * 512) + pw * pwOffsetPixels + layer.correctedX;
          const y = anchorY + layer.correctedY + pvt * 24576;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x + overlay.width * 10);
          maxY = Math.max(maxY, y + overlay.height * 10);
          validOverlays.push({ overlay, x, y });
        }
      }
      if (validOverlays.length === 0) {
        console.warn(`[export] skipped empty region pw=${pw} pvt=${pvt}`);
        continue;
      }

      // Expand to cover markers in this pw's world column so decor sprites past
      // the biome edge (inter-region gaps) aren't clipped from the baked DZI.
      // Markers only sit on the main plane (pvt=0); heaven/hell bands carry no
      // decor at the markers' Y, so widening them would just grow the canvas.
      const mb = pvt === 0 ? markerBoundsByCol.get(pw) : undefined;
      if (mb) {
        if (mb.minX < minX) minX = mb.minX;
        if (mb.maxX > maxX) maxX = mb.maxX;
        if (mb.minY < minY) minY = mb.minY;
        if (mb.maxY > maxY) maxY = mb.maxY;
      }

      const compositeW = Math.ceil((maxX - minX) / 10);
      const compositeH = Math.ceil((maxY - minY) / 10);
      const compositeCanvas = new OffscreenCanvas(compositeW, compositeH);
      const compositeCtx = compositeCanvas.getContext('2d', { willReadFrequently: true })!;
      for (const { overlay, x, y } of validOverlays) {
        compositeCtx.drawImage(overlay, Math.round((x - minX) / 10), Math.round((y - minY) / 10));
      }

      const smallData = compositeCtx.getImageData(0, 0, compositeW, compositeH);
      // Force overlay alpha to binary (0/255 with 128 threshold). The overlay
      // bitmaps from createTileOverlaysCheap can carry soft-alpha edge pixels
      // which blend badly when the upscale step composites biome bgs
      // underneath. Snapping alpha kills the fringe at the source. The final
      // flatten-to-opaque-black happens later, in upscalePngWithBg, AFTER the
      // bgs are baked underneath.
      for (let i = 3; i < smallData.data.length; i += 4) {
        smallData.data[i] = smallData.data[i] >= 128 ? 255 : 0;
      }
      const osdWidth = compositeW * 10;
      const scale = osdWidth / compositeW;
      const small = await blobToBase64(await rgbaToPngBlob(smallData.data, compositeW, compositeH));

      // Per-region biome-index mask. Main world only — biome polygons are
      // anchored to the static-map (boundary JSON only covers main-world
      // biomes), so heaven/hell skip the mask and emit transparent gaps.
      let mask: string | undefined;
      if (pvt === 0) {
        const maskCanvas = new OffscreenCanvas(compositeW, compositeH);
        const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
        // Translate biome-polygon static-map coords into this region's local
        // (compositeW, compositeH) space. The region's top-left is (minX, minY)
        // in OSD coords; biomes' static-map gx/gy translate by pw horizontally.
        const pwShift = pw * pwOffsetPixels;
        for (const biome of biomesWithBg) {
          const idx = indexByFilename.get(biome.filename);
          if (!idx) continue;
          const rawParts = (biome.svg_map_path as string).split(' ');
          maskCtx.beginPath();
          let prev: string | null = null;
          for (let j = 0; j < rawParts.length; j++) {
            const part = rawParts[j];
            if (part === 'M' || part === 'L' || part === 'Z') {
              if (part === 'Z') maskCtx.closePath();
              prev = part;
              continue;
            }
            const xVal = Number(part);
            const yPart = rawParts[j + 1];
            if (yPart === undefined) break;
            const yVal = Number(yPart);
            const gx = xVal * CHUNK + MAP_TOP_LEFT_X + pwShift;
            const gy = yVal * CHUNK + BIOME_IMAGE_TOP_Y;
            // Convert to local mask coords (1px = 10 OSD units).
            const cx = (gx - minX) / 10;
            const cy = (gy - minY) / 10;
            if (prev === 'M') maskCtx.moveTo(cx, cy);
            else maskCtx.lineTo(cx, cy);
            j++; // skip the y part we just consumed
            prev = 'L';
          }
          maskCtx.fillStyle = `rgb(${(idx >> 16) & 0xff}, ${(idx >> 8) & 0xff}, ${idx & 0xff})`;
          maskCtx.fill();
        }
        // Keep the mask only where some terrain overlay actually covers. The
        // wang layers are laid out at 510 px per chunk (tile_generator.js
        // correctedX: 51 tiles x 10 px), so every layer ends a few px short
        // of the chunk grid the biome polygons follow. The live map never
        // notices — the static base map shows through the strip — but the
        // bake paints raw biome background wherever "inside polygon, overlay
        // transparent", which turned every such strip into a dark chunk-
        // aligned line. Dropping the mask there makes the strip transparent,
        // matching what the live map shows.
        const coverage = new OffscreenCanvas(compositeW, compositeH);
        const covCtx = coverage.getContext('2d')!;
        covCtx.fillStyle = '#fff';
        for (const { overlay, x, y } of validOverlays) {
          covCtx.fillRect(Math.round((x - minX) / 10), Math.round((y - minY) / 10), overlay.width, overlay.height);
        }
        maskCtx.globalCompositeOperation = 'destination-in';
        maskCtx.drawImage(coverage, 0, 0);
        maskCtx.globalCompositeOperation = 'source-over';
        const maskData = maskCtx.getImageData(0, 0, compositeW, compositeH);
        // Force alpha to 255 wherever any biome was painted, 0 elsewhere — so
        // the Node side has a clean alpha=255 / alpha=0 mask with no
        // antialiased edges. (Canvas2D may have anti-aliased polygon edges.)
        for (let i = 0; i < maskData.data.length; i += 4) {
          const any = maskData.data[i] | maskData.data[i + 1] | maskData.data[i + 2];
          maskData.data[i + 3] = any ? 255 : 0;
        }
        mask = await blobToBase64(await rgbaToPngBlob(maskData.data, compositeW, compositeH));
      }

      out.push({
        pw,
        pvt,
        minX: Math.round(minX),
        minY: Math.round(minY),
        osdWidth,
        scale,
        compositeW,
        compositeH,
        small,
        mask,
      });
    }
  }

  return { regions: out, biomeIndex };
}

// ─── Pixel Scene Config ─────────────────────────────────────────────────────

const defaultSceneFilter = pixelSceneConfig.skipFn;

// Expose to console for debug toggling
(window as any).__pixelSceneConfig = pixelSceneConfig;

/** Use the published groups directly. Summarize them only on console request. */
let loadedSceneGroups: GenerationResult['pixelScenesByPW'] | undefined;

/** Debug panel (off by default, call window.__pixelSceneDebug() to open) */
(window as any).__pixelSceneDebug = () => {
  const cfg = pixelSceneConfig;
  console.group('%c[Pixel Scene Debug]', 'color: #0af; font-weight: bold');
  console.log('Master enabled:', cfg.enabled);
  console.log('Skip names:', [...cfg.skipNames]);
  console.log('Skip biomes:', [...cfg.skipBiomes]);
  console.log('Categories:', { ...cfg.categories });
  console.log('');
  console.log('Commands:');
  console.log('  __pixelSceneList()              // list all loaded scenes');
  console.log("  __pixelSceneToggle('name')      // toggle a scene name on/off in skipNames");
  console.log('  __pixelSceneHover(true)         // enable hover to show scene names');
  console.log('  __pixelSceneHover(false)        // disable hover');
  console.log('');
  console.log('Layer toggles (re-enter seed after changing):');
  console.log('  __pixelSceneConfig.layers.background = false // global: skip _background.png');
  console.log('  __pixelSceneConfig.layers.mid = false        // global: skip imgElement (recolored)');
  console.log('  __pixelSceneConfig.layers.visual = false     // global: skip _visual.png');
  console.log('');
  console.log('Per-scene layer overrides (re-enter seed after changing):');
  console.log("  __pixelSceneConfig.layerOverrides['friendroom'] = { background: false }");
  console.log("  __pixelSceneConfig.layerOverrides['altar_top'] = { mid: false, visual: true }");
  console.log("  delete __pixelSceneConfig.layerOverrides['friendroom'] // reset to global");
  console.log('');
  console.log('Other:');
  console.log('  __pixelSceneConfig.enabled = false           // disable all');
  console.log('  __pixelSceneConfig.categories.temple = false // disable temple scenes');
  console.log("  __pixelSceneConfig.skipNames.add('orbroom')  // skip orbroom");
  console.log("  __pixelSceneConfig.skipBiomes.delete('dragoncave') // unblock dragoncave");
  console.log('After changing, re-enter the seed to regenerate.');
  console.groupEnd();
};

/** List all loaded pixel scenes, grouped by category */
(window as any).__pixelSceneList = () => {
  const byCategory = new Map<string, { count: number; names: Map<string, number> }>();
  let total = 0;
  for (const group of Object.values(loadedSceneGroups ?? {})) {
    for (const scene of group) {
      const category = getSceneCategory(scene) || 'uncategorized';
      let bucket = byCategory.get(category);
      if (!bucket) byCategory.set(category, bucket = { count: 0, names: new Map() });
      ++total;
      ++bucket.count;
      bucket.names.set(scene.name, (bucket.names.get(scene.name) ?? 0) + 1);
    }
  }
  if (!total) {
    console.log('[Pixel Scenes] No scenes loaded yet. Generate a seed first.');
    return;
  }
  console.group(`%c[Pixel Scenes] ${total} scenes loaded`, 'color: #0af; font-weight: bold');
  for (const [cat, scenes] of byCategory) {
    const enabled = pixelSceneConfig.categories[cat] !== false;
    console.group(`${cat} (${scenes.count}) ${enabled ? '✓' : '✗ DISABLED'}`);
    for (const name of [...scenes.names.keys()].sort()) {
      const count = scenes.names.get(name);
      const skipped = pixelSceneConfig.skipNames.has(name);
      console.log(`  ${skipped ? '✗' : '✓'} ${name} (×${count})${skipped ? ' [SKIPPED]' : ''}`);
    }
    console.groupEnd();
  }
  console.groupEnd();
};

/** Toggle a scene name on/off in skipNames */
(window as any).__pixelSceneToggle = (name: string) => {
  if (pixelSceneConfig.skipNames.has(name)) {
    pixelSceneConfig.skipNames.delete(name);
    console.log(`[Pixel Scenes] "${name}" UN-SKIPPED. Re-enter seed to regenerate.`);
  } else {
    pixelSceneConfig.skipNames.add(name);
    console.log(`[Pixel Scenes] "${name}" SKIPPED. Re-enter seed to regenerate.`);
  }
};

/** Toggle base OSD map tiles visibility. Call __toggleBaseMap() from console. */
(window as any).__toggleBaseMap = () => {
  const osd = (window as any).__osdViewer;
  if (!osd) {
    console.log('No OSD viewer found. Set window.__osdViewer first.');
    return;
  }
  const world = osd.world;
  const count = world.getItemCount();
  // Items 0..N are base map tiles; dynamic overlays are tracked in dynamicTiledImages
  for (let i = 0; i < count; i++) {
    const item = world.getItemAt(i);
    if (!dynamicTiledImages.has(item)) {
      const cur = item.getOpacity();
      item.setOpacity(cur > 0 ? 0 : 1);
    }
  }
  console.log('[OSD] Toggled base map tiles visibility');
};

// ─── Layer inspection / isolation (console debugging) ────────────────────────
//
// The dynamic map stacks several independent layers that are easy to confuse
// when chasing a visual artefact. These let you see exactly which layer is
// responsible for what is on screen.
//
//   __layers()              list every world item with its kind and bounds
//   __hide("biomeBg")       hide one kind
//   __show("biomeBg")       show it again
//   __only("glTerrain")     show ONE kind, hide everything else
//   __showAll()             restore everything
//
// Kinds: staticBase (the seed-invariant main-branch DZIs), bakedDzi (daily bake),
// biomeBg (the biome background composites — the "bg map"), biomeComposite (the
// CPU wang-tile biome layer), glTerrain (offline final-pixel terrain),
// instantTerrain (live HD terrain), pixelScenes (scene artwork), synthetic
// (marker tile sources), other.

function _layerKind(source: any): string {
  if (!source) return 'other';
  if (source.__glTerrain) return 'glTerrain';
  if (source.__instantTerrain || source.__instantViewport) return 'instantTerrain';
  if (source.__pixelScenes) return 'pixelScenes';
  if (source.__bakedDzi) return 'bakedDzi';
  if (source.__biomeBg) return 'biomeBg';
  if (source.__biomeComposite) return 'biomeComposite';
  // Synthetic on-demand sources use a custom scheme in getTileUrl.
  try {
    const u = source.getTileUrl?.(source.maxLevel ?? 0, 0, 0);
    if (typeof u === 'string' && /^(marker-tile|pixel-scene-tile):/.test(u)) return 'synthetic';
  } catch {
    /* not addressable */
  }
  if (typeof source.tilesUrl === 'string') return 'staticBase';
  return 'other';
}

function _eachLayer(fn: (item: any, kind: string, i: number) => void): void {
  const osd = (window as any).__osdViewer;
  if (!osd?.world) {
    console.log('[OSD] no viewer — open the dynamic map first');
    return;
  }
  for (let i = 0; i < osd.world.getItemCount(); i++) {
    const item = osd.world.getItemAt(i);
    fn(item, _layerKind(item.source), i);
  }
}

(window as any).__layers = () => {
  const rows: any[] = [];
  _eachLayer((item, kind, i) => {
    const b = item.getBounds(true);
    const s = item.source || {};
    rows.push({
      i,
      kind,
      src: `${s.width}x${s.height}`,
      levels: `${s.minLevel ?? 0}..${s.maxLevel ?? 0}`,
      x: Math.round(b.x),
      y: Math.round(b.y),
      w: Math.round(b.width),
      h: Math.round(b.height),
      opacity: item.getOpacity(),
    });
  });
  console.table(rows);
  const byKind: Record<string, number> = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  console.log('[OSD] layer kinds:', byKind);
  return rows;
};

(window as any).__hide = (kind: string) => {
  let n = 0;
  _eachLayer((item, k) => {
    if (k === kind) {
      item.setOpacity(0);
      n++;
    }
  });
  console.log(`[OSD] hid ${n} "${kind}" layer(s)`);
};

(window as any).__show = (kind: string) => {
  let n = 0;
  _eachLayer((item, k) => {
    if (k === kind) {
      item.setOpacity(1);
      n++;
    }
  });
  console.log(`[OSD] showed ${n} "${kind}" layer(s)`);
};

(window as any).__only = (kind: string) => {
  let on = 0,
    off = 0;
  _eachLayer((item, k) => {
    if (k === kind) {
      item.setOpacity(1);
      on++;
    } else {
      item.setOpacity(0);
      off++;
    }
  });
  console.log(`[OSD] showing ${on} "${kind}" layer(s), hid ${off} other(s)`);
};

(window as any).__showAll = () => {
  let n = 0;
  _eachLayer(item => {
    item.setOpacity(1);
    n++;
  });
  console.log(`[OSD] restored ${n} layer(s)`);
};

// ─── Pixel Scenes ───────────────────────────────────────────────────────────

/**
 * Categorize a pixel scene for config filtering.
 */
function getSceneCategory(scene: PixelScene): string | null {
  const key = scene.key;
  const name = scene.name;
  const slash = key.indexOf('/');
  const biome = slash < 0 ? key : key.slice(0, slash);

  if (key === 'general/orbroom') return 'biomeChunk';
  if (biome === 'spliced') return 'spliced';
  if (biome.includes('temple')) return 'temple';
  if (name === 'friendroom' || name === 'cavern') return 'friendRoom';
  if (name.startsWith('watercave_layout')) return 'watercave';
  if (name === 'side_cavern_left' || name === 'side_cavern_right') return 'snowcastle';
  if (biome.startsWith('friend_')) return 'friendRoom';
  if (biome === 'snowcastle_cavern' || biome === 'sandcave') return 'snowcastle';

  return 'spawned'; // default for spawn-function-generated scenes
}

function entranceLayers(part: PixelScene) {
  return { ...pixelSceneConfig.layers, ...pixelSceneConfig.layerOverrides[part.key.slice(0, -MINE_ENTRANCE_SUFFIX.length)] };
}

// The mountain stamps need the final Wang layout but no spawn results.
// Start them while the world workers scan. Failed or evicted preparations
// fall back to normal scene composition at attachment.
const pendingEntrances = new WeakMap<object, {
  ready: Promise<void>;
  writes?: ReturnType<typeof createSceneBitmapBatch>;
}>();
type SceneBatch = {
  config: string;
  selection: SceneSelection;
  artwork: PixelScene[];
  plan: ArtworkPlan;
};
const batches = new WeakMap<PixelScene[], SceneBatch>();
// A null job reserves a shared variant for its first placement in world
// order. A side worker finishing first must not choose the source pixels.
type ArtworkPlan = { keys: Map<PixelScene, string>; jobs: Map<string, Promise<void> | null> };
const pendingArtwork = new WeakMap<TileLayer[], ArtworkPlan>();

function batchConfig() {
  return JSON.stringify([sceneFilterConfig({ worldCacheKey: 'regular' }), pixelSceneConfig.layers, pixelSceneConfig.layerOverrides]);
}

function hasSceneEdges(scene: PixelScene) {
  return scene.entranceParts || isWaterCaveLayout(scene.key) || exitCapsuleBackgrounds.has(scene.key) ||
    isSkyOrHellRoom(scene.key) || isHourglassCavern(scene.key) || biomeShopVisualPath(scene.key) || scene.key === 'general/orbroom#floor';
}

function separateArtKey(scene: PixelScene, seed: number) {
  const key = sceneRenderKey(scene, seed, true);
  return hasSceneEdges(scene) ? key + '|undressed' : key;
}

/** Restore packet order even if the side workers finished first. Reject an
 * obsolete plan if any layer setting changed while the scans were running. */
function compiledScenes(result: GenerationResult): SceneSelection | undefined {
  const config = batchConfig();
  const plan = pendingArtwork.get(result.tileLayers);
  if (!plan) return;
  const visible: PixelScene[] = [], captured: PixelScene[] = [], artwork: PixelScene[] = [];
  for (const scenes of Object.values(result.pixelScenesByPW)) {
    const batch = batches.get(scenes);
    if (!batch || batch.plan !== plan || batch.config !== config) return;
    for (const scene of batch.selection.visible) visible.push(scene);
    for (const scene of batch.selection.captured) captured.push(scene);
    for (const scene of batch.artwork) artwork.push(scene);
    batches.delete(scenes);
  }
  pendingArtwork.delete(result.tileLayers);
  return { visible, captured, keys: plan.keys, jobs: plan.jobs, artwork };
}

/** A finished Regular scan owns its final room coordinates, independently
 * of the other two worlds and their POIs. Start disk reads and expensive
 * placement-specific painting immediately. The display still acquires its
 * own leases and can repaint anything missing or evicted. */
export function prepareWorldArtwork(layers: TileLayer[], scenes: PixelScene[], seed: number, current: () => boolean, liveSwitch = false) {
  if (!current() || !pixelSceneConfig.enabled ||
      (pixelSceneConfig.skipFn && pixelSceneConfig.skipFn !== defaultSceneFilter)) return;
  const artists = sceneArtists();
  if (!artists) return;
  const captured: PixelScene[] = [];
  const visible = renderableScenes({ worldSize: 70, isNGP: false, pixelScenesByPW: { batch: scenes } }, captured);
  let plan = pendingArtwork.get(layers);
  if (!plan) pendingArtwork.set(layers, plan = { keys: new Map(), jobs: new Map() });
  const { keys, jobs: work } = plan;
  const persist = pendingEntrances.get(layers)?.writes?.write ?? cacheSceneBitmap;
  const unique = new Map<string, PixelScene>();
  const artwork: PixelScene[] = [];
  for (const scene of visible) {
    if (isRepeatedTempleTemplate(scene)) continue;
    if (isSkyOrHellRoom(scene.key)) { artwork.push(scene); continue; }
    const key = separateArtKey(scene, seed);
    keys.set(scene, key);
    if (!unique.has(key)) {
      unique.set(key, scene);
      artwork.push(scene);
    }
  }
  batches.set(scenes, { config: batchConfig(), selection: { visible, captured }, artwork, plan });
  for (const scene of capturedGoldRepairs(visible, 70)) {
    unique.set(separateArtKey(scene, seed), scene);
  }
  const reads: string[] = [];
  const packed: Array<[string, PixelScene, NonNullable<ReturnType<typeof preparedSceneArt>>]> = [];
  for (const [key, scene] of unique) {
    if (work.has(key)) continue;
    const existing = liveSceneBitmaps.acquire(key);
    if (existing) { existing.release(); continue; }
    // The v2 cave key includes the exact texture phase, size, variant and
    // settings. It is safe to start either of those rooms from the first
    // completed world. Other shared variants keep the ordinary painter order.
    const cave = carvedRoomBiome(scene.key) === 'friend_1' && key.includes('|friend-bg-v2|');
    if (!cave && !biomeShopVisualPath(scene.key) && !isWaterCaveLayout(scene.key) && scene.key !== GOLD_ROOM_REPAIR_KEY) {
      // Fresh material replacements are cheap to recolor. Don't serialize
      // them behind unrelated PNG writes and decodes. The ordinary cache
      // remains available to a reload or a return to a saved generation.
      const record = (key === scene.key || sceneTexturePeriod(scene.key)) && preparedSceneArt(scene, pixelSceneConfig);
      if (record) packed.push([key, scene, record]);
      // On a new seed the ordinary painters are already resident. Reserve
      // plain misses for the first placement in world order too. A handful
      // of tiny paintings must not wait on the previous map's disk queue.
      else if ((liveSwitch && key === scene.key) ||
          scene.variantKey?.split('&').some(part => part && !part.startsWith('biome='))) work.set(key, null);
      else reads.push(key);
      continue;
    }
    if (preparedSceneArt(scene, pixelSceneConfig)) continue;
    const active = () => current() && key === separateArtKey(scene, seed);
    const job = artists.paint(scene, seed, pixelSceneConfig, active, undefined,
      (blob, w, h) => persist(key, blob, w, h)).then(result => {
      if (!result) return;
      if (!active()) { result.bitmap.close(); return; }
      liveSceneBitmaps.adopt(key, result.bitmap).release();
    });
    work.set(key, job.catch(() => {}));
  }
  if (packed.length) {
    // These lossless PNGs already arrived with the scene catalogue.
    // Avoid reading another copy behind unrelated scene cache writes.
    const ready = prepareAssetJobs(packed, async ([key, scene, record]) => {
      if (!current()) return;
      const art = await openPreparedArt(record);
      if (!art) return;
      if (!current() || key !== separateArtKey(scene, seed)) { art.bitmap.close(); return; }
      liveSceneBitmaps.adopt(key, art.bitmap).release();
    }).catch(() => {});
    for (const [key] of packed) work.set(key, ready);
  }
  if (reads.length) {
    const jobs = work;
    const job = getCachedSceneBitmapsBulk(reads).then(entries => {
      return prepareAssetJobs([...entries], async ([key, entry]) => {
        if (!current()) return;
        const bitmap = await decodeSceneBitmap(entry);
        if (!current()) { bitmap.close(); return; }
        liveSceneBitmaps.adopt(key, bitmap).release();
      });
    }).catch(() => {});
    for (const key of reads) jobs.set(key, job);
  }
}

function prepareEntrance(layout: import('./mines-entrance').EntranceWorld, current: () => boolean) {
  entranceBackdrops.prime(layout.worldSize, layout.worldCenter, layout.biomeData.pixels);
  const tiles = minesEntranceTiles(layout);
  const artists = tiles.length && layout.parallelWorlds?.length > 1 && useRenderPerfGeneration() ? sceneArtists() : undefined;
  const stream = layout.gameMode === 'normal' && !layout.ngPlus && !layout.dailySeed && useParallelPipeline();
  const writes = artists && stream ? createSceneBitmapBatch() : undefined;
  const persistTile = writes?.write ?? cacheSceneBitmap;
  let input: ReturnType<typeof entranceInput> | undefined;
  const work = prepareAssetJobs(tiles, async scene => {
    if (!current()) return;
    const key = sceneRenderKey(scene, layout.seed) + '|undressed';
    const cached = liveSceneBitmaps.acquire(key);
    if (cached) { cached.release(); return; }
    const persist = async (blob: Blob, w: number, h: number) => {
      if (current() && key === sceneRenderKey(scene, layout.seed) + '|undressed')
        await persistTile(key, blob, w, h);
    };
    const grid = artists && await (input ??= entranceInput(layout, tiles, stream ? getPixelSceneData : undefined)
      .catch(() => undefined));
    if (!current()) return;
    const remote = grid && await artists!.paint(scene, layout.seed, pixelSceneConfig, current, grid, stream ? persist : undefined);
    if (!current()) { remote?.bitmap.close(); return; }
    if (remote?.blob) void persist(remote.blob, remote.width, remote.height);
    const art = remote ?? await renderEntranceTile(scene, entranceLayers, layout, undefined, persist);
    if (!art) return;
    if (!current() || key !== sceneRenderKey(scene, layout.seed) + '|undressed') {
      art.bitmap.close();
      return;
    }
    liveSceneBitmaps.adopt(key, art.bitmap).release();
  }).catch(error => {
    if (current()) console.warn('[Scene art] Retrying entrance on attachment', error);
  });
  pendingEntrances.set(layout.tileLayers, { ready: work, writes });
}

function sceneFilterConfig(result: Pick<GenerationResult, 'worldCacheKey'>) {
  if (!result.worldCacheKey || (pixelSceneConfig.skipFn && pixelSceneConfig.skipFn !== defaultSceneFilter)) return;
  return [!!pixelSceneConfig.skipFn, pixelSceneConfig.enabled, pixelSceneConfig.categories,
    [...pixelSceneConfig.skipNames].sort(), [...pixelSceneConfig.skipBiomes].sort(), false]; // Retain the full-background cache identity.
}

// A placement can be consumed concurrently by the bitmap, native edge and
// bake paths. Attach the Wang window only to their local rendering copies.
function positionedRooms(result: GenerationResult) {
  let grid: Promise<ReturnType<typeof import('./room-materials').roomGrids>> | undefined;
  return async <T extends import('./terrain-scenes').TerrainScene>(scene: T): Promise<T> => {
    grid ??= Promise.all([roomMaterials(),
      result.worldCacheKey && result.tileLayers.length ? getWorldMaterialGrid(result).catch(() => undefined) : undefined,
    ]).then(([api, lattice]) => api.roomGrids(result, lattice));
    return { ...scene, roomGrid: (await grid)(scene) };
  };
}

async function worldEdgesFor(result: GenerationResult, current: () => boolean, restoring = false, selection?: SceneSelection) {
  const [{ createSceneEdgeWorld }, { sceneMaterialGrid }] = await sceneGeometry();
  // On refresh, edge workers can sample the saved Wang layers immediately
  // while the graphics worker links its program on a different thread.
  const waitForUpload = !restoring || typeof Worker === 'undefined';
  if (waitForUpload && result.worldCacheKey && typeof Worker !== 'undefined' && isInstantTerrainEnabled() &&
      !hasEarlyMaterialGrid(result)) {
    await prepareInstantTerrainResources(result, current).catch(error => {
      if (current()) console.warn('[Terrain edges] Worker materials unavailable', error);
    });
    if (!current()) throw new DOMException('Obsolete edge generation', 'AbortError');
  }
  const placements = [...(selection?.visible ?? renderableScenes(result)).filter(s => !s.key.startsWith('static_tile/')), ...minesEntranceScenes(result)];
  const withGrid = positionedRooms(result);
  return createSceneEdgeWorld(result, current, placements, async scene => {
    if (scene.entranceOrigin) {
      const layers = entranceLayers(scene as PixelScene);
      if (!layers.mid) return;
      const source = await entranceTileSource(scene, layers.visual, result);
      const placed = { ...scene, ...scene.entranceOrigin, key: scene.key.split('#')[0] };
      return { ...sceneMaterialGrid(placed, source), clip: scene };
    }
    const style = { ...pixelSceneConfig.layers, ...(pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key]) };
    if (!style.mid) return;
    // The full scene catalogue already carries the alpha >= 128 bits.
    // Loading the visual PNG again can stall a whole strip of rock edges.
    // Shop shelves have their own override outside the catalogue.
    const entry = style.visual && getPixelSceneData(scene.key);
    const coverage = entry?.artName && entry.artMask instanceof Uint8Array &&
      entry.artMask.length === Math.ceil(entry.width * entry.height / 8) && !biomeShopVisualPath(scene.key)
      ? entry.artMask : undefined;
    const raw = await ensurePixelSceneData(scene.key, { art: !!style.visual && !coverage });
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement)) return;
    return sceneMaterialGrid(isSkyOrHellRoom(scene.key) ? await withGrid(scene) : scene, { width: raw.width, height: raw.height, data: raw.imgElement,
      skipEdgeTextures: !!raw.skipEdgeTextures, visualArt: style.visual ? raw.visualArt : null }, coverage);
  }, result.worldCacheKey ? getWorldMaterialGrid(result, waitForUpload).catch(() => undefined) : undefined);
}

/**
 * Per-instance render key. Pixel-scene fills (oiltank, vault liquids, etc.)
 * pick a material via PRNG and encode it in variantKey as `f0bbee=<wang>`. Two
 * instances of the same scene.key with different liquids must NOT share a
 * cached bitmap, so fold the material part of the variant into the key. The
 * biome part is normally implied by scene.key. The shared sky/hell shop needs
 * its explicit biome, while unrelated scenes retain their existing keys.
 */
function sceneRenderKey(scene: PixelScene, seed: number, separateEdges = false): string {
  const vk = scene.variantKey || '';
  if (scene.entranceParts) return entranceTileKey(scene.entranceParts, scene, seed, entranceLayers);
  // Shops, exit capsules and Water Cave use immutable source pixels textured
  // at absolute world coordinates. Only the optional edge pass reads the world.
  // A size tag cannot collide with a numeric seed, even on seed zero.
  if (biomeShopVisualPath(scene.key)) {
    const name = scene.key.split('/')[1];
    const { mid, visual } = { ...pixelSceneConfig.layers, ...(pixelSceneConfig.layerOverrides[name] ?? pixelSceneConfig.layerOverrides[scene.key]) };
    const scope = separateEdges ? `${scene.width}x${scene.height}` : seed;
    return `${scene.key}|shop-materials-v1|${scope}|${vk}|${scene.x},${scene.y}|${+mid}${+visual}`;
  }
  if (isSkyOrHellRoom(scene.key)) {
    const override = pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key];
    return `${scene.key}|materials-v2|${seed}|${vk}|${scene.x},${scene.y}|${scene.width}x${scene.height}|${+(override?.mid ?? pixelSceneConfig.layers.mid)}`;
  }
  if (isWaterCaveLayout(scene.key) || exitCapsuleBackgrounds.has(scene.key)) {
    const name = scene.key.substring(scene.key.lastIndexOf('/') + 1);
    const layers = pixelSceneConfig.layerOverrides[name] || pixelSceneConfig.layerOverrides[scene.key];
    const background = layers?.background ?? pixelSceneConfig.layers.background;
    const mid = layers?.mid ?? pixelSceneConfig.layers.mid;
    const waterCave = isWaterCaveLayout(scene.key);
    const version = waterCave ? 'watercave-world-edges-v3' : 'exit-capsule-v1';
    const scope = separateEdges ? `${scene.width}x${scene.height}` : seed;
    return `${scene.key}|${version}|${scope}|${vk || (waterCave ? 'biome=watercave' : '')}|${scene.x ?? 0},${scene.y ?? 0}|${+background},${+mid}`;
  }
  if (pitPart(scene.key) >= 0) return `${scene.key}|${seed}|${vk}`;
  const material = !vk || (vk.startsWith('biome=') && !vk.includes('&')) ? ''
    : vk.split('&').filter(p => p && !p.startsWith('biome=')).join('&');
  const key = material ? `${scene.key}|${material}` : scene.key;
  if (scene.key === 'general/orbroom' || scene.key.startsWith('general/orbroom#')) {
    const layers = pixelSceneConfig.layerOverrides.orbroom ?? pixelSceneConfig.layerOverrides['general/orbroom'];
    const { background, mid, visual } = { ...pixelSceneConfig.layers, ...layers };
    if (scene.key === 'general/orbroom#upper' || scene.key === 'general/orbroom#preview') return `${scene.key}|v2|${+background}${+visual}`;
    return `${scene.key}|orbroom-world-edges-v3|${seed}|${vk}|${scene.x},${scene.y}|${+background}${+mid}${+visual}`;
  }
  if (scene.key === 'general/the_end_shop') {
    // Both vertical worlds use this template, but its fill colours differ.
    // Version even the default/prefetch variant so old shared PNGs cannot win.
    const biome = vk.split('&').filter(p => p.startsWith('biome=')).join('&') || 'biome=general';
    return `${key}|shop-biome-v1|${biome}`;
  }
  if (isHourglassCavern(scene.key)) {
    const layers = pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key];
    const { background, mid, visual } = { ...pixelSceneConfig.layers, ...layers };
    return `${scene.key}|cavern-mask-v2|${scene.x},${scene.y}|${vk}|${+background}${+mid}${+visual}`;
  }
  if (scene.key === GOLD_ROOM_REPAIR_KEY) return `${key}|${scene.x ?? 0},${scene.y ?? 0}`;
  const period = sceneTexturePeriod(scene.key);
  if (period) {
    const { background, mid, visual } = { ...pixelSceneConfig.layers,
      ...(pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key]) };
    // Substitutions can change the material's texture period. Only the
    // default visible stencil has the repeat verified by the packer.
    const wrap = !material && visual;
    const phase = (n: number, p: number) => wrap && p ? (n % p + p) % p : n;
    return `${scene.key}|tex-v1|${vk}|${phase(scene.x, period[0])},${phase(scene.y, period[1])}|${+background}${+mid}${+visual}`;
  }
  const cavern = carvedRoomBiome(scene.key);
  if (scene.key.endsWith('/slimepit')) return `${key}|submerged-items-v1`;
  if (!cavern) return key;
  // The painter forces these rooms to the same 256 x 256 cave texture.
  // Preserve its phase for negative coordinates and retain every material
  // replacement. The artwork above the texture is local to the scene.
  if (separateEdges && wrapsCaveTexture && scene.name === scene.key.slice('general/'.length) && Number.isSafeInteger(scene.x) && Number.isSafeInteger(scene.y)
      && BIOME_BACKGROUND_MAP[cavern] === 'data/weather_gfx/background_cave_02.png'
      && (!scene.imgElement || scene.imgElement === getPixelSceneData(scene.key)?.imgElement)) {
    const layers = pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key];
    const { background, mid, visual } = { ...pixelSceneConfig.layers, ...layers };
    const variant = (vk || 'biome=general').replace(/biome=[^&]+/, 'biome=' + cavern);
    return `${scene.key}|friend-bg-v2|${variant}|${scene.width}x${scene.height}|${scene.x & 255},${scene.y & 255}|${+background}${+mid}${+visual}`;
  }
  return `${key}|friend-bg-v1|${scene.x ?? 0},${scene.y ?? 0}`;
}

/**
 * Composite and persist every pixel scene key telescope knows about,
 * skipping ones already in the IDB cache. Fires once per session in the
 * background after the first render so future seed switches have zero
 * pixel-scene compositing work.
 */
export const prefetchAllSceneBitmaps = createScenePrefetch(async (isCurrent, beforeScene) => {
    try {
      if (!pixelSceneConfig.enabled) return;
      // These scenes need actual placement coordinates, seed or biome context.
      const allKeys = getAllPixelSceneKeys().filter(key => !questMoonEffect(key) && !carvedRoomBiome(key) && !isWaterCaveLayout(key) && !isSkyOrHellRoom(key)
        && !exitCapsuleBackgrounds.has(key) && !biomeShopVisualPath(key) && key !== 'general/the_end_shop' && key !== 'general/orbroom'
        && !isHourglassCavern(key) && !key.endsWith('/slimepit') && !sceneTexturePeriod(key)
        && !pixelSceneConfig.skipBiomes.has(key.split('/')[0])
        && !pixelSceneConfig.skipNames.has(getPixelSceneData(key)?.name || key.slice(key.indexOf('/') + 1)));
      if (allKeys.length === 0) return;
      const cached = await getCachedSceneBitmapKeys();
      const missing = allKeys.filter(k => !cached.has(k));
      if (missing.length === 0) {
        console.log(`[OSD Bridge] Pixel-scene prefetch: all ${allKeys.length} keys already cached`);
        return;
      }
      console.log(
        `[OSD Bridge] Pixel-scene prefetch: ${missing.length}/${allKeys.length} missing — warming cache in background...`
      );
      let idx;
      let warmed = 0;
      let skipped = 0;
      const t0 = performance.now();
      // Process serially to keep main-thread pressure low.
      for (const key of missing) {
        if (!isCurrent()) break;
        if (!(await beforeScene()) || !isCurrent()) break;
        const data = getPixelSceneData(key);
        if (!data) {
          skipped++;
          continue;
        }
        const scene = {
          imgElement: data.imgElement || null,
          width: data.width || 0,
          height: data.height || 0,
          name: data.name || key.substring(key.indexOf('/') + 1),
          key,
        };
        try {
          // The same opaque scenes used for foreground rendering already
          // contain their exact PNG. Avoid fetching and recompositing layers
          // from several archive pages just to populate the persistent cache.
          const record = preparedSceneArt(scene, pixelSceneConfig);
          if (record) {
            const art = await openPreparedArt(record);
            if (art) {
              art.bitmap.close();
              if (!isCurrent()) break;
              if (art.blob) await cacheSceneBitmap(key, art.blob, record.width, record.height);
              warmed++;
              continue;
            }
          }
          idx ??= await getScenePngIndex();
          if (!isCurrent()) break;
          const composited = await compositeSceneBitmap(key, scene, idx, 0);
          if (!composited) {
            skipped++;
            continue;
          }
          composited.bitmap.close();
          if (composited.blob) {
            await cacheSceneBitmap(key, composited.blob, composited.width, composited.height);
            warmed++;
          } else {
            skipped++;
          }
        } catch (e) {
          skipped++;
          console.warn('[OSD Bridge] Prefetch composite failed:', key, e);
        }
      }
      console.log(
        `[OSD Bridge] Pixel-scene prefetch: warmed ${warmed}, skipped ${skipped}, took ${((performance.now() - t0) / 1000).toFixed(2)}s`
      );
    } catch (e) {
      console.warn('[OSD Bridge] Pixel-scene prefetch failed:', e);
    }
});

/**
 * Add pixel scenes for all parallel worlds to the viewer.
 *
 * Loads _visual.png from data.zip for proper pre-colored images.
 * Falls back to telescope's imgElement if no _visual.png exists.
 * Groups by scene key for bitmap caching. Builds a Flatbush spatial index
 * and creates ONE custom OSD tile source for efficient rendering.
 */
/**
 * Build the composite bitmap for every renderable pixel scene in `result`.
 * Shared by the live scene tile source (addPixelScenes) and the decoration
 * bake export. Pass generationId=null to skip cancellation checks (bake).
 * Returns null when cancelled mid-build.
 */
/** The exact same skip/no-op policy applies to approximate scenes, full-pixel
 * scenes and the native bake. Static holy mountains and authored map art must
 * not be repainted by switching renderers. */
function isCapturedPixelScene(scene: PixelScene, result: Pick<GenerationResult, 'isNGP' | 'worldSize'>): boolean {
  // Quest scenes have their own foreground even when a runtime skip list is
  // changed. Treating one as captured would punch its mask into neutral tiles.
  if (questMoonEffect(scene.key)) return false;
  // Regular and Nightmare have fixed orb rooms in their captures. NG+ places them per seed.
  const slash = scene.key.indexOf('/');
  return (scene.key === 'general/orbroom' && !result.isNGP) ||
    isCapturedGoldRoom(scene, result.worldSize) ||
    pixelSceneConfig.skipNames.has(scene.name) || pixelSceneConfig.skipBiomes.has(slash < 0 ? scene.key : scene.key.slice(0, slash));
}

type SceneSelection = {
  visible: PixelScene[]; captured: PixelScene[];
  keys?: ArtworkPlan['keys']; jobs?: ArtworkPlan['jobs']; artwork?: PixelScene[];
};

function renderableScenes(result: Pick<GenerationResult, 'isNGP' | 'worldSize' | 'pixelScenesByPW'>, captured?: PixelScene[]): PixelScene[] {
  if (!pixelSceneConfig.enabled && !captured) return [];
  const groups = Object.values(result.pixelScenesByPW);
  const allScenes = groups.length === 1 ? groups[0] : groups.flat();
  const visible = allScenes.filter(s => {
    if (!s) return false;
    if (isCapturedPixelScene(s, result)) { captured?.push(s); return false; }
    if (!pixelSceneConfig.enabled || s.width <= 0 || s.height <= 0 || questMoonEffect(s.key)) return false;
    const category = getSceneCategory(s);
    if (category && !pixelSceneConfig.categories[category]) return false;
    if (pixelSceneConfig.skipFn && pixelSceneConfig.skipFn(s)) return false;
    return true;
  });
  return result.isNGP ? repeatBottomOrbRooms(visible) : visible;
}

/** Export raw material pixels, not old flat-color scene composites. Material
 * textures/air masks must be evaluated at each instance's world coordinates. */
export async function prepareTerrainSceneData(result: GenerationResult): Promise<TerrainSceneData> {
  await ensureTelescopeModules();
  const scenes = renderableScenes(result).filter(scene => !scene.key.startsWith('static_tile/'));
  const sources: Record<string, TerrainSceneSource> = {};
  for (const scene of scenes) {
    if (sources[scene.key]) continue;
    const raw = await ensurePixelSceneData(scene.key);
    if (!raw?.imgElement || !ArrayBuffer.isView(raw.imgElement))
      throw new Error(`Missing full-resolution scene material data: ${scene.key}`);
    const override = pixelSceneConfig.layerOverrides[scene.name] || pixelSceneConfig.layerOverrides[scene.key];
    let backgroundArt = null;
    const exitCapsule = exitCapsuleBackgrounds.has(scene.key);
    const backgroundPath = exitCapsule ? exitCapsuleBackgrounds.get(scene.key) : raw.backgroundArt;
    if ((override?.background ?? pixelSceneConfig.layers.background) && backgroundPath) {
      // Engine backgrounds live in the main archive; spliced backgrounds
      // use the prepared pixel-scene archive instead.
      const file = await readTelescopeAsset(backgroundPath);
      if (!file) throw new Error(`Missing scene background: ${backgroundPath}`);
      backgroundArt = decodePngToRgba(await file.arrayBuffer());
      if (isHourglassCavern(scene.key)) clipCavernBackdrop(backgroundArt, raw);
    }
    sources[scene.key] = {
      data: (override?.mid ?? pixelSceneConfig.layers.mid) ? raw.imgElement : new Uint8Array(raw.imgElement.length),
      width: raw.width, height: raw.height,
      skipEdgeTextures: !!raw.skipEdgeTextures,
      visualArt: !exitCapsule && (override?.visual ?? pixelSceneConfig.layers.visual) ? raw.visualArt : null,
      backgroundArt,
    };
  }
  const entrance = pixelSceneConfig.enabled ? minesEntranceScenes(result).filter(p => entranceLayers(p).mid) : [];
  const staticMasks = await capturedSceneMasks(result, entrance);
  const placements = scenes.map(({ key, name, variantKey, x, y, width, height }) => ({ key, name, variantKey, x, y, width, height }));
  const withGrid = positionedRooms(result);
  for (let i = 0; i < placements.length; i++)
    if (isSkyOrHellRoom(placements[i].key)) placements[i] = await withGrid(placements[i]);
  // The mountain's cross-chunk Lua placements are ordinary material scenes.
  // Composing them here lets FORCE AIR erase terrain and lets both sides of
  // each boundary see the final neighboring cells, including across tiles.
  for (const part of entrance) {
    const layers = entranceLayers(part);
    const key = backdropCropKey(part) + '/visual=' + Number(layers.visual) + '/at=' + part.x + ',' + part.y;
    const source = sources[key] ??= await entranceTileSource(part, layers.visual, result);
    placements.push({ key, name: part.name, variantKey: part.variantKey, ...part.entranceOrigin!,
      width: source.width, height: source.height });
  }
  // Authored cave backdrops go behind the generated terrain.
  if (pixelSceneConfig.enabled && pixelSceneConfig.layers.background) {
    for (const scene of minesEntranceScenes(result, true)) {
      const key = backdropCropKey(scene);
      sources[key] ??= { data: new Uint8Array(4), width: 1, height: 1, backgroundArt: await entranceBackdrop(scene) };
      placements.push({ key, name: scene.name, variantKey: scene.variantKey, x: scene.x, y: scene.y, width: 1, height: 1 });
    }
  }
  return { sources, staticMasks, scenes: placements };
}

function packedMask(key: string) {
  return useRenderPerfGeneration()
    ? preparedSceneMask(key, key === templeExitMask.key ? templeExitMask : getPixelSceneData(key)) : undefined;
}

function loadMaskPixels(key: string) {
  return loadTempleMaskPixels(key) ?? ensurePixelSceneData(key, { art: false });
}

function capturedSceneMasks(result: GenerationResult,
  generated = pixelSceneConfig.enabled ? minesEntranceScenes(result).filter(p => entranceLayers(p).mid) : [],
  selection?: SceneSelection) {
  const keyAt = (key: string, point: {x: number; y: number}) => key + '|' + point.x + ',' + point.y;
  const build = () => {
    const crops = new Map<string, PixelScene[]>();
    for (const scene of generated) {
      const key = keyAt(scene.key.split('#')[0], scene.entranceOrigin!);
      const list = crops.get(key);
      if (list) list.push(scene); else crops.set(key, [scene]);
    }
    const captured = new Map<string, PixelScene>();
    for (const scenes of selection ? [selection.captured] : Object.values(result.pixelScenesByPW)) {
      for (const scene of scenes) {
        if (selection || isCapturedPixelScene(scene, result)) captured.set(keyAt(scene.key, scene), scene);
      }
    }
    const placements = templeMaskPlacements([...captured.values()], result.biomeData.pixels, result.worldSize);
    return loadInstantSceneMasks(placements, loadMaskPixels,
      scene => crops.get(keyAt(scene.key, scene)), packedMask);
  };
  // Regular already has the material bits in its shared scene pack. Storing
  // those views per seed clones the entire backing archive. Rebuild only
  // placements and the few entrance cuts, also on a cached reload.
  if (result.worldCacheKey && !result.isNGP && !result.dailySeed && result.gameMode === 'normal' &&
      result.parallelWorlds.length === 3 && useParallelPipeline()) {
    const pending = joinScenePixelInputs();
    return pending ? pending.then(build) : build();
  }
  // These masks only protect captured artwork. Entrance cutouts vary by
  // placement and by which middle layers are enabled.
  const config = sceneFilterConfig(result);
  if (!config) return build();
  const cutouts = generated.map(s => [s.key, s.entranceOrigin!.x, s.entranceOrigin!.y, s.x, s.y, s.width, s.height]);
  const key = 'captured-masks/v2/' + JSON.stringify([config, cutouts]);
  return preparedWorldPart(result.worldCacheKey, key, build);
}

/** Reuse raw scene pixels already loaded by the generator. Only the mask is
 * needed by the display-resolution GPU path; existing scene layers paint art. */
async function instantSceneMasks(result: GenerationResult, selection?: SceneSelection): Promise<StaticTerrainMask[]> {
  const pending = joinScenePixelInputs(); if (pending) await pending;
  const captured = selection?.captured ?? Object.values(result.pixelScenesByPW).flat().filter(scene => isCapturedPixelScene(scene, result));
  const placements = templeMaskPlacements(captured, result.biomeData.pixels, result.worldSize);
  return loadInstantSceneMasks([...(selection?.visible ?? renderableScenes(result)), ...placements], loadMaskPixels, undefined, packedMask);
}

async function buildSceneBitmaps(
  result: GenerationResult,
  generationId: number | null,
  decorations: PixelScene[] = [],
  detailOnTop = false,
  worldResult = result,
  recent?: ReturnType<typeof restoreRecentSceneBitmaps>,
  background?: AbortSignal,
  selection?: SceneSelection,
  underlay?: SceneUnderlay,
) {
  const contextKey = [worldResult.worldSize, worldResult.gameMode || 'normal', worldResult.ngPlus,
    +!!worldResult.dailySeed, +!!worldResult.tileLayers.length, worldResult.calendar?.month, worldResult.calendar?.day].join('/');
  const separateEdges = detailOnTop && generationId !== null && useRenderPerfGeneration();
  const withGrid = positionedRooms(worldResult);
  const renderKey = (scene: PixelScene) => {
    if (isSkyOrHellRoom(scene.key))
      return sceneRenderKey(scene, result.seed, separateEdges) + '|world=' + contextKey + (detailOnTop ? '|undressed' : '');
    if (separateEdges) {
      const hit = selection?.keys?.get(scene);
      if (hit !== undefined) return hit;
      const key = separateArtKey(scene, result.seed);
      selection?.keys?.set(scene, key);
      return key;
    }
    const key = sceneRenderKey(scene, result.seed, separateEdges);
    if (!hasSceneEdges(scene)) return key;
    return key + (detailOnTop ? '|undressed' : '|world=' + contextKey);
  };
  let validScenes = selection ? selection.visible.filter(scene => !isRepeatedTempleTemplate(scene)) : renderableScenes(result);
  // Reserve the placements before the first async decode. Terrain can start
  // immediately, and the existing first-frame barrier joins the artwork.
  if (underlay) for (const scene of validScenes) {
    if (maskedBackdrops.has(scene.key)) underlay.items.push({
      sceneKey: renderKey(scene), osdX: scene.x, osdY: scene.y, w: scene.width, h: scene.height,
    });
  }
  // Every placement still draws and clips in its original order. Only the
  // bitmap lookup can use the first representative of each key per world.
  let artwork = separateEdges && selection?.artwork ? selection.artwork.slice() : undefined;
  if (pixelSceneConfig.enabled) validScenes.push(...decorations);
  if (pixelSceneConfig.enabled && artwork) artwork.push(...decorations);
  if (validScenes.some(scene => scene.key === 'general/orbroom')) {
    const { splitOrbRoomArt } = await import('./orb-room-art');
    validScenes = await splitOrbRoomArt(validScenes);
    artwork = undefined;
  }
  // Correct the captured base only for live/exported scene composition. Baked
  // daily display skips this entire path and keeps its finished pixels.
  const repairs = capturedGoldRepairs(validScenes, result.worldSize);
  validScenes.unshift(...repairs);
  artwork?.unshift(...repairs);
  const bitmapByKey = new Map<string, ImageBitmap>();
  const roomArt = new Map<string, import('./room-art').DrawRoom>();
  const releases = new Map<string | undefined, () => void>();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const close of releases.values()) close();
    releases.clear();
    bitmapByKey.clear();
    roomArt.clear();
  };
  const transfer = (target: SceneUnderlay) => {
    if (!target.accept) return;
    for (const { sceneKey } of target.items) {
      const image = bitmapByKey.get(sceneKey), close = releases.get(sceneKey);
      if (!image || !close) continue;
      // One lease per distinct image, even across repeated parallel worlds.
      // The underlay now owns it regardless of cache eviction order.
      target.accept(sceneKey, image, close);
      bitmapByKey.delete(sceneKey);
      releases.delete(sceneKey);
    }
  };
  if (validScenes.length === 0) return { validScenes, bitmapByKey, roomArt, release, renderKey, transfer, loadFloor: undefined };
  // Offline decoration exports keep their existing, individually owned images.
  const memory = generationId === null ? undefined : liveSceneBitmaps;
  const current = () => !released && !background?.aborted && (generationId === null || currentGenerationId === generationId);
  let world: Promise<SceneEdgeWorld> | undefined;
  const edgeWorld = () => world ??= worldEdgesFor(worldResult, current);
  const remember = (key: string, bitmap: ImageBitmap) => {
    if (!current()) { bitmap.close(); return; }
    const lease = memory?.adopt(key, bitmap);
    releases.set(key, lease ? lease.release : () => bitmap.close());
    bitmapByKey.set(key, lease?.bitmap ?? bitmap);
  };

  try {
    const uniqueKeys = new Map<string, PixelScene>();
    const floors = new Map<string, PixelScene>();
    const rooms = new Map<string, PixelScene>();
    for (const scene of artwork ?? validScenes) {
      if (separateEdges && typeof OffscreenCanvas !== 'undefined' && isSkyOrHellRoom(scene.key)) {
        const override = pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key];
        if (override?.mid ?? pixelSceneConfig.layers.mid) rooms.set(renderKey(scene), scene);
      } else if (memory && !worldResult.worldCacheKey && scene.key === 'general/orbroom#floor') {
        floors.set(renderKey(scene), scene);
        // The shared authored stairs can draw immediately. The floor underneath
        // resolves at its actual position when the viewer requests it.
        const preview = { ...scene, key: 'general/orbroom#preview' };
        uniqueKeys.set(renderKey(preview), preview);
      } else {
        const rk = renderKey(scene);
        if (!uniqueKeys.has(rk)) uniqueKeys.set(rk, scene);
      }
    }
    // Only the four shared stencils and small grid windows are needed for
    // the live viewer. Exports still receive independently owned full images.
    const roomWork = rooms.size ? (async () => {
      const renderer = await (await roomArtwork()).createRoomArt(result.seed, current);
      if (!current()) { renderer.close(); return; }
      releases.set(undefined, renderer.close);
      for (const [key, room] of rooms) {
        if (!current()) return;
        roomArt.set(key, await renderer.bind(await withGrid(room)));
      }
    })() : undefined;
    void roomWork?.catch(() => {}); // Observed below even when the layer retires early.
    // Bulk-fetch every cached bitmap in one IDB transaction
    // (~138 separate read transactions add 1-3s on Brave/FF).
    const keyArr: Array<[string, PixelScene]> = [];
    let memoryHitCount = 0;
    if (recent) await recent.ready;
    // Acquire every existing image before admitting misses that may evict it
    // from the bounded cache. Both generations can use the same native bitmap.
    for (const [key, scene] of uniqueKeys) {
      if (!current()) { release(); return null; }
      const hit = memory?.acquire(key);
      if (hit) {
        bitmapByKey.set(key, hit.bitmap);
        releases.set(key, hit.release);
        memoryHitCount++;
      } else if (scene.key === TEMPLE_SHELF) {
        remember(key, await templeShelfImage(templeShelfPng, scene));
      } else keyArr.push([key, scene]);
    }
    let compositeCount = 0;
    let cacheHitCount = 0;
    let fallbackCount = 0;
    let missingCount = 0;
    const underway = separateEdges ? selection?.jobs : undefined;
    const entrance = detailOnTop && memory ? pendingEntrances.get(worldResult.tileLayers) : undefined;
    const entrances = entrance?.ready;
    const persist = entrance?.writes?.write ?? cacheSceneBitmap;
    // The lossless catalogue already holds many of the PNGs a saved
    // layout needs. Only look up missing images. An in-flight catalogue
    // can still finish in parallel with the ordinary bulk read.
    const pixels = detailOnTop && memory && keyArr.length ? joinScenePixelInputs() : undefined;
    const prepared = new Map<string, NonNullable<ReturnType<typeof preparedSceneArt>>>();
    const collect = () => {
      if (!separateEdges) return;
      for (const [key, scene] of keyArr) {
        if (scene.entranceParts) continue;
        const record = preparedSceneArt(scene, pixelSceneConfig);
        if (record) prepared.set(key, record);
      }
    };
    if (!pixels) collect();
    const demand = keyArr.filter(([key, scene]) =>
      !(prepared.has(key) || underway?.has(key) || (selection?.keys && scene.entranceParts && entrances)));
    const [idx, bulkSceneCache] = await Promise.all([
      demand.length ? getScenePngIndex() : undefined,
      demand.length ? getCachedSceneBitmapsBulk(demand.map(([key]) => key)) : new Map<string, never>(),
      pixels,
    ]);
    if (pixels) collect();
    const artists = separateEdges && worldResult.parallelWorlds?.length > 1 &&
      keyArr.some(([key, scene]) => !scene.entranceParts && !bulkSceneCache.has(key) && !prepared.has(key))
      ? sceneArtists() : undefined;
    const rememberPainted = (rk: string, composited: Awaited<ReturnType<typeof compositeSceneBitmap>>) => {
      if (!composited) {
        missingCount++;
        return;
      }
      remember(rk, composited.bitmap);
      if (composited.kind === 'fallback') fallbackCount++;
      else compositeCount++;
      if (composited.blob) {
        persist(rk, composited.blob, composited.width, composited.height).catch(e =>
          console.warn('[OSD Bridge] cacheSceneBitmap failed:', rk, e)
        );
      }
    };
    const acquire = (rk: string) => {
      const lease = memory?.acquire(rk);
      if (!lease) return false;
      bitmapByKey.set(rk, lease.bitmap);
      releases.set(rk, lease.release);
      memoryHitCount++;
      return true;
    };
    const loadBitmap = async (rk: string, scene: PixelScene, cached: Awaited<ReturnType<typeof getCachedSceneBitmap>> | undefined) => {
      if (!current()) return;
      const pending = scene.entranceParts ? entrances : underway?.get(rk);
      if (pending) {
        await pending;
        if (!current() || acquire(rk)) return;
      }
      if (cached) {
        try {
          const bmp = await decodeSceneBitmap(cached);
          remember(rk, bmp);
          cacheHitCount++;
          return;
        } catch {
          // fall through to recompute
        }
      }

      if (!current()) return;
      const record = prepared.get(rk);
      if (record) {
        const art = await openPreparedArt(record);
        if (art) {
          remember(rk, art.bitmap);
          // Optional copies for future visits belong to the idle prefetch.
          compositeCount++;
          return;
        }
        if (!current()) return;
      }
      if (isSkyOrHellRoom(scene.key)) scene = await withGrid(scene);
      const composited = scene.entranceParts ? await renderEntranceTile(scene, entranceLayers, worldResult, detailOnTop ? undefined : await edgeWorld())
        : await compositeSceneBitmap(scene.key, scene, idx ?? await getScenePngIndex(), result.seed, detailOnTop ? undefined : edgeWorld);
      rememberPainted(rk, composited);
    };
    const load = ([rk, scene]: [string, PixelScene]) => loadBitmap(rk, scene, bulkSceneCache.get(rk));
    if (artists) {
      // Feed the bounded worker queue in one turn. Completed scenes can
      // release a slot immediately even if the UI is yielding to input or
      // decoding a cached bitmap. Local fallback retains its own bound.
      const local: typeof keyArr = [], cached: typeof keyArr = [], retry: typeof keyArr = [];
      const painted: Promise<void>[] = [];
      const paint = async (entry: typeof keyArr[number]) => {
        const [rk, scene] = entry;
        const pending = underway?.get(rk);
        if (pending) {
          // Pending work has its own concurrency limits. Waiting here must
          // not occupy a local paint slot or delay the next uncached room.
          await pending;
          if (!current() || acquire(rk)) return;
        }
        const art = await artists.paint(isSkyOrHellRoom(scene.key) ? await withGrid(scene) : scene, result.seed, pixelSceneConfig, current, undefined,
          hasEarlyMaterialGrid(worldResult) ? (blob, w, h) => persist(rk, blob, w, h) : undefined);
        if (!current()) { art?.bitmap.close(); return; }
        if (art) rememberPainted(rk, art);
        else retry.push(entry);
      };
      for (const entry of keyArr) {
        const [rk, scene] = entry;
        if (scene.entranceParts) local.push(entry);
        else if (bulkSceneCache.has(rk) || prepared.has(rk) || scene.key.startsWith('general/orbroom')) cached.push(entry);
        else painted.push(paint(entry));
      }
      await Promise.all([prepareAssetJobs(cached, load), prepareAssetJobs(local, load), ...painted]);
      if (retry.length && current()) await prepareAssetJobs(retry, load);
    } else await prepareAssetJobs(keyArr, load, background);
    await roomWork;
    // Streamed encodes do not hold a painting slot. Start one optional
    // write after reads and foreground artwork, without delaying display.
    void entrance?.writes?.flush();
    if (!current()) {
      release();
      return null;
    }
    // Stamps come straight from the catalogue. Thousands of per-placement
    // keys would overflow the reload hint and have no disk entry to read.
    if (recent) recent.remember([...uniqueKeys].filter(([, scene]) =>
      !sceneTexturePeriod(scene.key)?.[0]).map(([key]) => key));

    console.log(
      `[OSD Bridge] Pixel scene bitmaps: ${bitmapByKey.size}/${uniqueKeys.size} ` +
        `(${memoryHitCount} memory, ${cacheHitCount} disk, ${compositeCount} composite, ${fallbackCount} fallback, ${missingCount} missing)`
    );
    // Limit position-specific painting to one room per task. The initial map
    // can open without materializing the 48 repetitions in each Hell world.
    const pendingFloors = new Map<string, Promise<ImageBitmap | undefined>>();
    let floorQueue = Promise.resolve();
    const loadFloor = (rk: string): Promise<ImageBitmap | undefined> => {
      const scene = floors.get(rk);
      if (!scene || !current()) return Promise.resolve(undefined);
      const ready = bitmapByKey.get(rk);
      if (ready) return Promise.resolve(ready);
      const pending = pendingFloors.get(rk);
      if (pending) return pending;
      const hit = memory?.acquire(rk);
      if (hit) {
        bitmapByKey.set(rk, hit.bitmap);
        releases.set(rk, hit.release);
        return Promise.resolve(hit.bitmap);
      }
      const work = floorQueue.then(async () => {
        if (!current()) return;
        await new Promise<void>(resume => setTimeout(resume, 0));
        if (current()) await loadBitmap(rk, scene, await getCachedSceneBitmap(rk));
        return bitmapByKey.get(rk);
      }).finally(() => pendingFloors.delete(rk));
      floorQueue = work.then(() => {}, () => {});
      pendingFloors.set(rk, work);
      return work;
    };
    return { validScenes, bitmapByKey, roomArt, release, renderKey, transfer, loadFloor: floors.size ? loadFloor : undefined };
  } catch (error) {
    release();
    throw error;
  }
}

async function attachSceneTiles(viewer: OSDViewer, generationId: number, tiles: ReturnType<typeof import('./pixel-scene-tile-source').createPixelSceneTileSource>,
  belowBaked = false) {
  // Both the backdrop and the foreground must finish attaching in paint order.
  await new Promise<void>((resolve, reject) => viewer.addTiledImage({
    tileSource: tiles.source, x: tiles.originX, y: tiles.originY, width: tiles.width,
    error: (error: unknown) => { tiles.source.destroy(); reject(error); },
    success: ({ item }: any) => {
      if (currentGenerationId !== generationId) {
        try { viewer.world.removeItem(item); } catch { /* The old viewer may already be closed. */ }
      } else {
        if (belowBaked) {
          // The Daily shortcut can already have attached the terrain. Keep
          // the legacy basin repair under it even during the DZI open callback.
          const world = viewer.world;
          for (let i = 0; i < world.getItemCount(); i++) {
            const other = world.getItemAt(i);
            if (other === item) break;
            if (other.source?.__bakedDzi || (typeof other.source?.tilesUrl === 'string' && isDynamicSeedItem(other))) {
              world.setItemIndex(item, i);
              break;
            }
          }
        }
        dynamicTiledImages.add(item);
      }
      resolve();
    },
  }));
}

type EntranceLayer = Awaited<ReturnType<typeof import('../liquids/entrance-layer').entranceLayer>>;
type BasinLayer = (NonNullable<Awaited<ReturnType<typeof import('../liquids/basin-backdrops').basinBackdrops>>> &
  { entrance?: EntranceLayer }) | undefined;

// The instant terrain mask already cuts out the material pixels of these
// stencils. Their foreground stays inside those cutouts. Drawing the
// composite below terrain keeps authored material visible through the cut
// without painting the surrounding backdrop over solid cells.
const maskedBackdrops = new Set([
  'rainforest/plantlife', 'rainforest_open/plantlife', 'rainforest_dark/plantlife',
  'vault/catwalk_01', 'vault/catwalk_02', 'vault/catwalk_02b', 'vault/catwalk_03', 'vault/catwalk_04',
  'vault/acidtank', 'vault/electric_tunnel_room', 'snowcave/tinyobservatory',
  'snowcastle/pod_large_01', 'snowcastle/bar', 'snowcastle/altar_snowcastle_capsule',
]);
type SceneUnderlay = {
  items: SceneTileItem[];
  accept?: (key: string, image: ImageBitmap, close: () => void) => void;
};

async function addSeedBackdrops(viewer: OSDViewer, result: GenerationResult, generationId: number, canDraw?: () => boolean,
  basins?: Promise<BasinLayer>, belowBaked = false, underlay?: SceneUnderlay) {
  const pieces = belowBaked ? [] : minesEntranceScenes(result, true);
  const hiisi = !belowBaked && capturedWaterMap(result) === 'dynamic-main-branch';
  if (!pieces.length && !basins && !hiisi && !underlay?.items.length) return;
  const module = sceneTiles();
  const bitmapByKey = new Map<string, ImageBitmap>();
  const leases: Array<() => void> = [];
  let retired = false;
  const release = () => {
    retired = true;
    for (const close of leases.splice(0)) close();
    bitmapByKey.clear();
  };
  try {
    // The backdrop consists of unmodified crops of authored PNGs. Its key is
    // relative to the original image, so identical crops can be leased across
    // seeds and parallel worlds. Keep placement order independent of decoding.
    const items: SceneTileItem[] = [];
    const unique = new Map<string, PixelScene>();
    for (const scene of pieces) {
      const sceneKey = backdropCropKey(scene);
      if (!unique.has(sceneKey)) unique.set(sceneKey, scene);
      items.push({ osdX: scene.x, osdY: scene.y, w: scene.width, h: scene.height, sceneKey });
    }
    const [{ createPixelSceneTileSource }, layer, strips] = await Promise.all([module, basins,
      hiisi ? cavernEdges().catch(error => { console.warn('[OSD Bridge] Cavern boundary unavailable', error); return []; }) : [],
      prepareAssetJobs([...unique], async ([key, scene]) => {
      if (retired || currentGenerationId !== generationId) return;
      const lease = await entranceBackdrops.acquire(scene);
      if (!lease) return;
      if (retired || currentGenerationId !== generationId) { lease.release(); return; }
      leases.push(lease.release);
      bitmapByKey.set(key, lease.bitmap);
    })]);
    if (layer?.entrance) leases.push(layer.entrance.release);
    if (currentGenerationId !== generationId) { release(); return; }
    if (strips.length) {
      const room = result.pixelScenesByPW['0,0']?.find(s => isHourglassCavern(s.key));
      const layers = room && (pixelSceneConfig.layerOverrides[room.name] ?? pixelSceneConfig.layerOverrides[room.key]);
      const active = room && pixelSceneConfig.categories.snowcastle && !pixelSceneConfig.skipFn?.(room) &&
        (layers?.mid ?? pixelSceneConfig.layers.mid) ? room.name : undefined;
      for (const { item, bitmap, pw, scene } of strips) {
        if (!result.parallelWorlds.includes(pw) || (scene && scene !== active)) continue;
        items.push(item);
        bitmapByKey.set(item.sceneKey, bitmap);
      }
    }
    if (layer) {
      items.push(...layer.items);
      for (const [key, image] of layer.bitmaps) bitmapByKey.set(key, image);
      if (layer.entrance) {
        items.push(...layer.entrance.items);
        for (const [key, image] of layer.entrance.bitmaps) bitmapByKey.set(key, image);
      }
    }
    if (underlay?.items.length) {
      items.push(...underlay.items);
      underlay.accept = (key, image, close) => {
        if (retired) { close(); return; }
        leases.push(close);
        bitmapByKey.set(key, image);
      };
    }
    if (!items.length) { release(); return; }
    const tiles = createPixelSceneTileSource({ items, bitmapByKey, generationId, maxCacheBytes: 4 * 1024 * 1024,
      releaseBitmaps: release, canDraw, entranceBackdrop: !!canDraw });
    // Daily has no instant terrain layer to install the direct Canvas path.
    // Draw the authored crops at viewport resolution, without a temporary
    // low-resolution OSD pyramid underneath the already visible terrain.
    installViewportLayerDrawing(viewer, tiles.source);
    tiles.source.getTileUrl = (level: number, x: number, y: number) => `mines-backdrop://${generationId}/${level}/${x}/${y}`;
    await attachSceneTiles(viewer, generationId, tiles, belowBaked);
    return layer?.placements;
  } catch (error) { release(); throw error; }
}

function sceneEdgeCamera(osd: any) {
  const rect = osd.viewport.getBounds(true), camera = rect.getBoundingBox?.() ?? rect;
  const screen = osd.viewport.getContainerSize(), density = OpenSeadragon.pixelDensityRatio || 1;
  return [{ left: camera.x, top: camera.y, right: camera.x + camera.width,
    bottom: camera.y + camera.height }, screen.x * density, screen.y * density] as const;
}

function sceneEdgePrefix(result: Pick<GenerationResult, 'worldCacheKey'>) {
  const filter = sceneFilterConfig(result);
  return filter ? 'native-edges/v1/' + JSON.stringify([...filter, pixelSceneConfig.layers,
    pixelSceneConfig.layerOverrides]) + '/' : undefined;
}

/** Begin independent reads under the large POI transaction. Each consumer
 * computes its key again against the complete, validated generation. */
export function primeCachedPresentation(viewer: OSDViewer, world: string, signal: AbortSignal,
  { groupSizes, worldSize, parallelWorlds, entrance }: {
    groupSizes?: [string, number][]; worldSize?: number; parallelWorlds?: number[];
    entrance?: { center: number; pixels: Uint32Array };
  }) {
  if (signal.aborted) return;
  const osd = viewer?.viewer ?? viewer;
  if (worldSize && entrance && pixelSceneConfig.enabled)
    entranceBackdrops.prime(worldSize, entrance.center, entrance.pixels);
  const markers = groupSizes && primeMarkerRecords(world, groupSizes, signal);
  const search = groupSizes && primeSearchText(world, signal);
  const config = sceneFilterConfig({ worldCacheKey: world });
  const clips = worldSize && parallelWorlds && config ? primeWorldPart(world,
    clippingPart(worldBounds(worldSize, parallelWorlds), JSON.stringify(config)), signal) : undefined;
  const prefix = pixelSceneConfig.enabled && sceneEdgePrefix({ worldCacheKey: world });
  const edges = prefix && osd?.viewport?.getBounds && osd.viewport.getContainerSize
    ? primeEdgePatches(osd, world, prefix, signal, ...sceneEdgeCamera(osd)) : undefined;
  return () => { markers?.(); clips?.(); edges?.(); search?.(); };
}

function prepareSceneCamera(osd: any, current: () => boolean, edges: import('./world-edge-detail').WorldEdgeDetail) {
  return edges.prepare(...sceneEdgeCamera(osd), current);
}

async function prepareSceneEdges(viewer: OSDViewer, result: GenerationResult, generationId: number, restoring: boolean,
  selection?: SceneSelection) {
  const api = await sceneEdges();
  const current = () => currentGenerationId === generationId;
  if (!current()) return;
  const osd = viewer.viewer ?? viewer;
  let world: Promise<SceneEdgeWorld> | undefined;
  const edges = api.createWorldEdgeDetail(result, () => world ??= worldEdgesFor(result, current, restoring, selection),
    () => capturedSceneMasks(result, undefined, selection), () => osd.forceRedraw?.(), sceneEdgePrefix(result),
    restoring ? osd : undefined, !restoring, selection ? pipelineBudget().edges : undefined);
  try { await prepareSceneCamera(osd, current, edges); return edges; }
  catch (error) { edges.dispose(); throw error; }
}

type ScenePreparation = {
  work: ReturnType<typeof buildSceneBitmaps>;
  edges?: ReturnType<typeof prepareSceneEdges>;
  underlay?: SceneUnderlay;
};

function releaseScenePreparation(prepared?: ScenePreparation) {
  void prepared?.work.then(built => built?.release(), () => {});
  void prepared?.edges?.then(edges => edges?.dispose(), () => {});
}

export async function addPixelScenes(viewer: OSDViewer, result: GenerationResult, generationId: number,
  prepared?: ScenePreparation, worldResult = result, canDraw?: () => boolean, restoring = false): Promise<void> {
  if (!pixelSceneConfig.enabled) {
    releaseScenePreparation(prepared);
    return;
  }

  const { pixelScenesByPW } = result;

  const detailOnTop = !!worldResult.tileLayers.length && !isGLTerrainEnabled();
  const bitmapWork = prepared?.work ?? buildSceneBitmaps(result, generationId, sceneDecorations(result, !isGLTerrainEnabled()), detailOnTop, worldResult);
  const current = () => currentGenerationId === generationId;
  const osd = viewer.viewer ?? viewer;
  const redraw = () => osd.forceRedraw?.();
  const edgeWork = prepared?.edges ?? (detailOnTop
    ? prepareSceneEdges(viewer, worldResult, generationId, restoring) : Promise.resolve(undefined));
  // Neither immutable scene PNGs nor the edge workers need the other's
  // output. Join both only when the complete artwork can attach to OSD.
  const [built, { createPixelSceneTileSource }, edges] = await Promise.all([
    bitmapWork, sceneTiles(), edgeWork,
  ]).catch(error => {
    void bitmapWork.then(built => built?.release(), () => {});
    void edgeWork.then(edges => edges?.dispose(), () => {});
    throw error;
  });
  if (!built || !current()) { edges?.dispose(); built?.release(); return; }
  if (prepared?.underlay) built.transfer(prepared.underlay);
  const { validScenes, bitmapByKey } = built;
  if (validScenes.length === 0 && !detailOnTop) { built.release(); return; }

  loadedSceneGroups = pixelScenesByPW;
  const total = Object.values(pixelScenesByPW).reduce((n, group) => n + group.length, 0);
  console.log(`[OSD Bridge] Pixel scenes: ${total} total, ${validScenes.length} valid`);

  const items: SceneTileItem[] = [];
  for (const scene of validScenes) {
    const rk = built.renderKey(scene);
    const item: SceneTileItem = { osdX: scene.x, osdY: scene.y, w: scene.width, h: scene.height, sceneKey: rk };
    const room = built.roomArt.get(rk);
    if (room) item.drawRoom = room;
    else if (built.loadFloor && scene.key === 'general/orbroom#floor') {
      item.loadBitmap = () => built.loadFloor!(rk);
      item.previewKey = sceneRenderKey({ ...scene, key: 'general/orbroom#preview' }, result.seed);
    } else if (!bitmapByKey.has(rk)) continue;
    items.push(item);
  }
  if (items.length === 0 && !detailOnTop) { built.release(); return; }
  try {
    if (edges) await prepareSceneCamera(osd, current, edges); // The camera may have moved while the PNGs decoded.
    if (!current()) { edges?.dispose(); built.release(); return; }
    const tiles = createPixelSceneTileSource({
      items, bitmapByKey, generationId, releaseBitmaps: built.release, redraw, edges, canDraw,
      renderer: osd.drawer?.getSpriteRenderer?.(),
    });

    // A Daily can open without a live terrain layer to install the direct
    // drawing hook. A sparse repair needs the same canvas pass as live art.
    installViewportLayerDrawing(viewer, tiles.source);
    // Complete attachment before the first atomic terrain/art frame is released.
    await attachSceneTiles(viewer, generationId, tiles);

    console.log(`[OSD Bridge] Added ${items.length} pixel scenes as single tile source`);
  } catch (error) {
    edges?.dispose();
    built.release();
    throw error;
  }
}

/**
 * Register the pixel-scene hover debug helper on window.
 *
 * Enable with `__pixelSceneHover(true)` / disable with `__pixelSceneHover(false)`
 * — hovering shows the scene key(s) under the cursor. Builds its own Flatbush
 * index from result.pixelScenesByPW so it works on BAKED/daily seeds too, where
 * addPixelScenes is skipped (scenes are pre-rendered into the DZI pixels).
 */
function registerPixelSceneHoverDebug(viewer: OSDViewer, { pixelScenesByPW }: GenerationResult): void {
  // Detach from the previous viewer before replacing its helper.
  if ((window as any).__psHoverHandler) (window as any).__pixelSceneHover?.(false);

  (window as any).__pixelSceneHover = (enable: boolean) => {
    const handlerKey = '__psHoverHandler';
    const osdCanvas = viewer.canvas as HTMLElement;
    if (!enable) {
      if ((window as any)[handlerKey]) {
        osdCanvas.removeEventListener('mousemove', (window as any)[handlerKey]);
        delete (window as any)[handlerKey];
        const el = document.getElementById('__ps-debug-tooltip');
        if (el) el.style.display = 'none';
        console.log('[PixelScene] Hover debug disabled');
      }
      return;
    }
    if ((window as any)[handlerKey]) return;
    // Keep the published arrays. Only a debug session needs a flat list.
    const items = Object.values(pixelScenesByPW).flat().filter(Boolean);
    if (!items.length) return;
    const index = new Flatbush(items.length);
    for (const item of items) {
      index.add(item.x, item.y, item.x + item.width, item.y + item.height);
    }
    index.finish();
    const handler = (event: MouseEvent) => {
      const vp = viewer.viewport.windowToViewportCoordinates(new OpenSeadragon.Point(event.clientX, event.clientY));
      const hits = index.search(vp.x, vp.y, vp.x, vp.y);
      const el = document.getElementById('__ps-debug-tooltip')!;
      if (hits.length > 0) {
        const names = hits.map((i: number) => items[i]?.key).filter(Boolean);
        if (names.length > 0) {
          el.textContent = names.join('\n');
          el.style.left = event.clientX + 12 + 'px';
          el.style.top = event.clientY + 12 + 'px';
          el.style.display = 'block';
        }
      } else {
        el.style.display = 'none';
      }
    };
    (window as any)[handlerKey] = handler;
    osdCanvas.addEventListener('mousemove', handler);
    if (!document.getElementById('__ps-debug-tooltip')) {
      const el = document.createElement('div');
      el.id = '__ps-debug-tooltip';
      el.style.cssText =
        'position:fixed;background:#000c;color:#0f0;font:12px monospace;padding:4px 8px;pointer-events:none;z-index:99999;display:none;border-radius:4px;white-space:pre';
      document.body.appendChild(el);
    }
    console.log(
      `[PixelScene] Hover debug enabled — hover over pixel scenes to see their keys (${items.length} scenes indexed)`
    );
  };
}

// ─── Active marker data (for tooltip click handling) ────────────────────────
let activeMarkerData: MarkerIndex | null = null;
let tooltipEl: HTMLDivElement | null = null;
let tooltipPlacementCleanup: (() => void) | undefined;
const poiCards = new POICardLifecycle(getCurrentDynamicSeed, removeMarkerTooltip);
let reportCardReturn: { label: string; onClose(): void } | undefined;
let canvasClickHandler: ((event: any) => void) | null = null;
let markerTiledImage: any = null;

// Marker tooltips bake i18next translations into textContent at render time.
// Keep a rebuild closure on the active tooltip element so a mid-display
// language switch re-renders the same tooltip in place rather than dismissing
// it. If the closure is missing (older path), fall back to dismissing so the
// next hover/click can rebuild.
i18next.on('languageChanged', () => {
  const el = tooltipEl as (HTMLDivElement & { __rebuild?: () => void }) | null;
  if (!el) return;
  if (typeof el.__rebuild === 'function') {
    el.__rebuild();
  } else {
    discardMarkerCard();
  }
});

/** Access to the active marker tiled image so consumers can force a reset/redraw. */
export function getMarkerTiledImage(): any {
  return markerTiledImage;
}

// ─── High-value highlight overlays ─────────────────────────────────────────
// HV rings are rendered as DOM overlays (CSS border-radius circles) instead of
// rasterized into marker tiles. Vector rendering avoids the canvas-downsampling
// artifacts (blurry / "color squares") the rasterized ring suffered in Chrome,
// and lets the browser anti-alias the outline at every zoom level.
let _hvOverlayElements: HTMLDivElement[] = [];
let _hvPredicate: ((poi: any) => boolean) | null = null;
const HV_RING_COLOR = 'oklch(74.6% 0.16 232.661 / 0.95)';

function clearHighValueOverlays(viewer: any): void {
  viewer?.removeHandler?.('flip', rebuildHighValueOverlays);
  for (const el of _hvOverlayElements) {
    try {
      viewer.removeOverlay(el);
    } catch {}
    el.remove();
  }
  _hvOverlayElements = [];
}

function rebuildHighValueOverlays(): void {
  const viewer = (window as any).__osdViewer;
  if (!viewer) return;
  clearHighValueOverlays(viewer);
  if (!_hvPredicate || !activeMarkerData) return;

  const matches = _hvPredicate;
  const items = activeMarkerData.table?.matching(matches)
    ?? activeMarkerData.items.filter(item => matches(item.poi));
  // One OSD overlay per occupied region keeps the number of camera updates
  // small. Center the coordinates so percentages stay precise at 70× zoom.
  const size = 8192;
  const mirror = viewer.viewport.overlayPreserveContentDirection && viewer.viewport.getFlip();
  const groups = new Map<string, { x: number; y: number; el: HTMLDivElement }>();
  for (const item of items) {
    const x = Math.round(item.osdX / size) * size;
    const y = Math.round(item.osdY / size) * size;
    const key = x + ',' + y;
    let group = groups.get(key);
    if (!group) {
      const el = document.createElement('div');
      el.style.cssText = 'position:relative;pointer-events:none';
      group = { x, y, el };
      groups.set(key, group);
    }
    const r = Math.max(8, Math.max(item.w, item.h) * 0.8);
    const el = document.createElement('div');
    el.className = 'poi-hv-ring';
    // A border forces a 4px minimum box and shifts small markers down
    // and right. An inset outline keeps OSD's exact projected centre.
    el.style.cssText = 'position:absolute;outline:2px solid ' + HV_RING_COLOR +
      ';outline-offset:-2px;border-radius:50%;pointer-events:none;';
    el.style[mirror ? 'right' : 'left'] = (item.osdX - x - r) * 100 / size + '%';
    el.style.top = (item.osdY - y - r) * 100 / size + '%';
    el.style.width = el.style.height = 2 * r * 100 / size + '%';
    group.el.append(el);
  }
  for (const { x, y, el } of groups.values()) {
    viewer.addOverlay({ element: el, location: new (OpenSeadragon as any).Rect(x, y, size, size) });
    _hvOverlayElements.push(el);
  }
  // OSD normally keeps each overlay's contents facing the same direction.
  // The ring positions inside each group must follow the flipped map.
  if (groups.size && viewer.viewport.overlayPreserveContentDirection)
    viewer.addHandler('flip', rebuildHighValueOverlays);
  console.log(`[HighValueFilter] applied ${items.length} ring overlays`);
}

/**
 * Set the high-value predicate and rebuild the ring overlays. Pass null to
 * clear. The predicate is retained across map regenerations so a freshly
 * generated map auto-applies the rings.
 */
export function applyHighValueOverlays(predicate: ((poi: any) => boolean) | null): void {
  _hvPredicate = predicate;
  rebuildHighValueOverlays();
}

// Orb click data — stored here so the canvas-click handler can detect orb clicks
interface OrbClickTarget {
  osdX: number;
  osdY: number;
  orb: { name?: string; text?: string; x: number; y: number };
  iconUrl: string;
}
let activeOrbTargets: OrbClickTarget[] = [];

/**
 * Resolve a wiki URL for a POI, mirroring telescope's tooltip_generator.js logic.
 * Returns null if no sensible wiki page can be determined.
 */
function getWikiUrl(poi: any): string | null {
  // An explicit wiki URL on the POI wins (e.g. essences point at a specific
  // section anchor that can't be derived from type/item).
  if (poi.wiki) return poi.wiki;

  const type = poi.type || '';
  let name = poi.name || poi.item || type;
  let wikiName = name;

  // Boss type mappings
  const BOSS_WIKI: Record<string, string> = {
    alchemist_boss: 'Ylialkemisti',
    pyramid_boss: 'Kolmisilm\u00e4n_koipi',
    triangle_boss: 'Gate_Guardian',
    dragon: 'Suomuhauki',
    boss_wizard: 'Mestarien_mestari',
    boss_ghost: 'Unohdettu',
    boss_sky: 'Kivi',
    islandspirit: 'Tapion_vasalli',
    boss_centipede: 'Kolmisilm\u00e4',
    boss_robot: 'Kolmisilm\u00e4n_silm\u00e4',
    boss_meat: 'Kolmisilm\u00e4n_syd\u00e4n',
    boss_pit: 'Sauvojen_tuntija',
    boss_fish: 'Syväolento',
    tiny: 'Limatoukka',
    friend: 'Toveri',
  };
  if (BOSS_WIKI[type]) wikiName = BOSS_WIKI[type];

  // Spell
  if (type === 'spell' || (type === 'item' && poi.item === 'spell')) {
    const spellId = String(poi.spell || poi.item || '');
    // Wiki pages use the spell's display name (e.g. "Rainbow Trail" →
    // Rainbow_Trail), not the raw id (rainbow_trail). getSpellName normalizes
    // case, so a lowercase id still resolves to the proper English name.
    const spellName = getSpellName(spellId);
    const page = (spellName || spellId).replace(/\s+/g, '_');
    return `https://noita.wiki.gg/wiki/${page}`;
  }

  // Wand
  if (type === 'wand') {
    const n = (name || '').toLowerCase();
    if (n.includes('ruusu')) wikiName = 'Ruusu';
    else if (n.includes('kiekurakeppi')) wikiName = 'Kiekurakeppi';
    else if (n.includes('valtikka')) wikiName = 'Valtikka';
    else if (n.includes('vasta')) wikiName = 'Vasta';
    else if (n.includes('vihta')) wikiName = 'Vihta';
    else if (n.includes('arpaluu')) wikiName = 'Arpaluu';
    else if (n.includes('varpuluuta')) wikiName = 'Varpuluuta';
    else if (n.includes('taikasauva')) wikiName = 'Taikasauva';
    else wikiName = 'Wands';
  }

  // Shops
  if (type === 'holy_mountain_shop') wikiName = 'Holy_Mountain';
  if (type === 'shop') return null; // A biome shop has no single known matching place page.

  // Containers
  if (type === 'chest') {
    const variant = (poi as any).chestVariant;
    if (variant === 'dark') wikiName = 'Crystal_Key#Dark_Chest';
    else if (variant === 'coral') wikiName = 'Crystal_Key#Coral_Chest';
    else wikiName = 'Treasure_Chest';
  }
  if (type === 'great_chest') wikiName = 'Treasure_Chest';
  if (type === 'eye_room') wikiName = 'Eye_Room';

  // Item types
  if (type === 'item') {
    const item = poi.item || '';
    const mimic = getMimicEntityId(poi);
    if (mimic) wikiName = CREATURE_DATA[mimic]?.wikipage || CREATURE_DATA[mimic]?.name || mimic;
    else if (item === 'portal' || item === 'buried_eye_teleporter') wikiName = 'Portal';
    else if (item === 'orb') wikiName = 'Orb_of_True_Knowledge';
    else if (item === 'shiny_orb') wikiName = 'Shiny_Orb';
    else if (item === 'greed_orb') wikiName = 'Cruel_Orb';
    else if (item === 'heart' || item === 'heart_bigger' || item === 'full_heal') wikiName = 'Health';
    else if (item === 'gold' || item === 'goldnugget') wikiName = 'Gold';
    else if (item.includes('potion')) wikiName = 'Potions';
    else if (item.includes('pouch') || item === 'powder_stash') wikiName = 'Powder_Pouch';
    else if (item === 'emerald_tablet') wikiName = 'Emerald_Tablet';
    else if (item === 'paha_silma') wikiName = 'Paha_Silmä';
    else if (item.includes('egg')) wikiName = 'Egg';
    else if (item === 'meditation_cube') wikiName = 'Meditation_Chamber';
    else if (item === 'great_chest') wikiName = 'Great_Treasure_Chest';
    else if (item === 'perk') {
      // Unknown parallel-world perk has no concrete identity -> no wiki page.
      if (poi.unknown) return null;
      // Per-perk wiki page (Critical_Hit_+, Glass_Cannon, ...). Prefer the
      // authoritative cargo wikipage; fall back to the translated perk name;
      // last resort the generic Perks page.
      const pid = String(poi.perk || '');
      const entry = pid ? PERK_WIKI[pid.toUpperCase()] : undefined;
      if (entry?.wikipage) return `https://noita.wiki.gg/wiki/${entry.wikipage.replace(/\s+/g, '_')}`;
      if (pid) {
        const k = perkNameKey(pid);
        const nm = gameTranslator.translateItem(k);
        wikiName = nm !== k ? nm : poi.name ? String(poi.name) : 'Perks';
      } else {
        wikiName = poi.name ? String(poi.name) : 'Perks';
      }
    } else if (item === 'wandstone') wikiName = 'Sauvan_Ydin';
    else if (item === 'sunseed') wikiName = 'Sun_Seed';
    else if (item === 'book') wikiName = 'A_Cunning_Contraption';
    else if (item === 'musicstone') wikiName = 'Kuulokivi';
    else if (item === 'karl') wikiName = 'Racetrack';
    else if (item === 'essence_eater') wikiName = 'Essence_Eater';
    else if (item === 'music_machine') wikiName = 'Music_Machine';
    else wikiName = item;
  }

  // Entity / creature
  if (type === 'entity' && poi.entity) {
    const rawEntity = canonicalEntityId(String(poi.entity));
    // Prefer the wikipage from CREATURE_DATA if we have it — many entities
    // (traps, nests, boss orbs, crystals) have entity names that don't
    // correspond to a real wiki page (e.g. "arrowtrap_left" → /wiki/Traps).
    const creature = CREATURE_DATA[rawEntity.toLowerCase()];
    // Kolmisilmä's reward orb (boss_centipede_sampo) is the Sampo on the wiki.
    if (rawEntity.toLowerCase() === 'boss_centipede_sampo') wikiName = 'Sampo';
    else wikiName = creature?.wikipage || rawEntity;
  }

  // encodeURI (not encodeURIComponent) so non-ASCII names like "Henkevä potu"
  // become %C3%A4 while reserved chars in page titles (apostrophes, parens, &)
  // stay literal and keep matching the wiki's canonical URLs.
  return `https://noita.wiki.gg/wiki/${encodeURI(wikiName.replace(/\s+/g, '_'))}`;
}

/** Wrap an element in an anchor tag pointing to the wiki, with underline and external link icon. */
function wrapWithWikiLink(el: HTMLElement, poi: any): HTMLElement {
  const url = getWikiUrl(poi);
  if (!url) return el;
  const a = document.createElement('a');
  a.href = url;
  attachWikiLinkPopover(a);
  a.target = '_blank';
  a.rel = 'noopener';
  a.style.cssText =
    'text-decoration:underline;text-decoration-color:rgba(255,255,255,0.3);color:inherit;display:inline-flex;align-items:center;gap:0.3em';
  a.onmouseenter = () => {
    a.style.textDecorationColor = 'rgba(255,255,255,0.7)';
  };
  a.onmouseleave = () => {
    a.style.textDecorationColor = 'rgba(255,255,255,0.3)';
  };
  a.appendChild(el);
  const icon = document.createElement('i');
  icon.className = 'bi bi-box-arrow-up-right';
  icon.style.cssText = 'font-size:0.75em;opacity:0.5;flex-shrink:0';
  a.appendChild(icon);
  return a;
}

function mountMarkerCard(card: HTMLElement, viewer: any, anchor: CardAnchor, request: POICardRequest,
  actions = document.createElement('div')): void {
  const closeCard = () => {
    if (tooltipEl === card && request.isCurrent()) hideMarkerTooltip();
  };
  (card as HTMLElement & { __close?: () => void }).__close = closeCard;
  const dismiss = (event: MouseEvent) => { event.stopPropagation(); closeCard(); };

  const controls = document.createElement('div');
  controls.className = 'poi-card-controls';
  actions.className = 'poi-card-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn-close';
  close.setAttribute('aria-label', i18next.t('seedReport.close', 'Close'));
  close.onclick = dismiss;
  controls.append(actions, close);
  if (reportCardReturn) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'btn btn-sm btn-outline theme-secondary poi-card-back';
    back.textContent = i18next.t('seedReport.v3.backToReport', reportCardReturn.label);
    back.onclick = dismiss;
    actions.prepend(back);
  }
  const body = document.createElement('div');
  body.className = 'poi-card-body';
  body.append(...card.childNodes);
  card.append(controls, body);
  card.style.visibility = 'hidden';
  document.body.appendChild(card);
  tooltipPlacementCleanup = mountPOICardPlacement(card, { viewer, anchor, isCurrent: request.isCurrent, scrollContainer: body });
  card.querySelector<HTMLButtonElement>('.poi-card-back')?.focus({ preventScroll: true });
}

function discardMarkerCard(): void {
  tooltipPlacementCleanup?.();
  tooltipPlacementCleanup = undefined;
  if (!tooltipEl) return;
  cleanupPopovers(tooltipEl);
  tooltipEl.remove();
  tooltipEl = null;
}

function cleanupPopovers(el: HTMLElement): void {
  dismissPopovers(el);
}

function showMarkerTooltip(item: MarkerItem, viewer: any, request = poiCards.begin()): void {
  if (!request.isCurrent() || drawingOwnsMapPointer() || isDropOverlayActive()) return;
  discardMarkerCard();

  tooltipEl = document.createElement('div');
  // Allow the languageChanged listener to rebuild this tooltip in place.
  (tooltipEl as any).__rebuild = () => showMarkerTooltip(item, viewer, request);
  tooltipEl.className = 'marker-tooltip';
  const rootKey = Array.isArray(item.spriteKey) ? item.spriteKey[0] : item.spriteKey;
  const sprite = getAtlas()?.[rootKey];
  const anchor = markerCardAnchor(item, sprite);

  // Top controls container — in normal flow, pushed to right
  const topBar = document.createElement('div');

  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'btn btn-sm btn-outline theme-secondary poi-card-icon-button';
  shareBtn.innerHTML = '<i class="bi bi-share"></i>';
  shareBtn.title = i18next.t('share.copyLink', { defaultValue: 'Copy direct link' });
  shareBtn.setAttribute('aria-label', shareBtn.title);

  // ── Unlocks lock/unlock toggle ───────────────────────────────────────
  // Only show on POI types whose contents are affected by spell unlocks.
  const UNLOCK_AFFECTED_TYPES = new Set([
    'wand',
    'spell',
    'holy_mountain_shop',
    'shop',
    'wand_altar',
    'chest',
    'great_chest',
    'pacifist_chest',
    'laboratory',
    'snowy_room',
    'starting_loadout',
  ]);
  const _poiType = item.poi.type;
  const _isSpellItem = _poiType === 'item' && (item.poi as any).item === 'spell';
  const showLockBtn = UNLOCK_AFFECTED_TYPES.has(_poiType) || _isSpellItem;

  let lockBtn: HTMLElement | null = null;
  if (showLockBtn) {
    // Three-button group: [None] [Mod] [All]. Each button switches directly
    // to its descriptor. The Mod button is disabled when no in-game unlock
    // data is available (i.e. the user hasn't opened the map via the
    // Noitamap mod yet, or never has).
    lockBtn = document.createElement('div');
    lockBtn.className = 'btn-group btn-group-sm';
    lockBtn.setAttribute('role', 'group');

    const modSourcedAtBuild = isModSourced();
    const hasCachedModData = (() => {
      try {
        return !!localStorage.getItem('noitamap-unlocks');
      } catch {
        return false;
      }
    })();
    const modAvailable = modSourcedAtBuild || hasCachedModData;

    // ── Helper: native Bootstrap hover popover with small show/hide delays
    //    so the cursor can transit between the trigger and the popover panel
    //    without flicker.
    const attachHoverPopover = (el: HTMLElement, getTitle: () => string, getBody: () => string) => {
      const bs = bootstrap;
      if (!bs?.Popover) return;
      el.setAttribute('data-popover-owner', 'poi-unlocks');
      el.setAttribute('data-bs-placement', 'bottom');
      el.setAttribute('data-bs-title', getTitle());
      el.setAttribute('data-bs-content', getBody());
      new bs.Popover(el, {
        title: getTitle,
        content: getBody,
        trigger: 'hover',
        placement: 'bottom',
        delay: { show: 80, hide: 120 },
        container: 'body',
      });
      (el as any).__refreshPopover = () => {
        try {
          const inst = bs.Popover.getInstance(el);
          if (!inst) return;
          inst.setContent({ '.popover-header': getTitle(), '.popover-body': getBody() });
          el.setAttribute('data-bs-title', getTitle());
          el.setAttribute('data-bs-content', getBody());
        } catch {
          /* noop */
        }
      };
      (el as any).__disposePopover = () => {
        delete (el as any).__disposePopover;
        delete (el as any).__refreshPopover;
        try {
          bs.Popover.getInstance(el)?.dispose();
        } catch {
          /* noop */
        }
      };
    };

    const tk = (k: string, fallback: string) => i18next.t(k, { defaultValue: fallback });

    type DescBtn = { desc: UnlockDescriptor; icon: string; title: () => string; body: () => string };
    const buttons: DescBtn[] = [
      {
        desc: 'mod',
        icon: 'bi-controller',
        title: () =>
          modAvailable
            ? tk('unlocks.btn.title.mod', 'Your current unlocks')
            : tk('unlocks.btn.title.modDisabled', 'Open the map from the Noitamap mod'),
        body: () =>
          tk(
            'unlocks.btn.body.mod',
            'Switch to your current in-game unlocks while using Noitamap Mod. Unavailable when not using the mod.'
          ),
      },
      {
        desc: 'none',
        icon: 'bi-lock-fill',
        title: () => tk('unlocks.btn.title.none', 'Nothing unlocked'),
        body: () =>
          getActiveDescriptor() === 'none'
            ? tk('unlocks.btn.body.none_active', 'Currently showing nothing unlocked.')
            : tk('unlocks.btn.body.none', 'Switch to showing wand/spell pools as if you had unlocked nothing.'),
      },
      {
        desc: 'all',
        icon: 'bi-unlock-fill',
        title: () => tk('unlocks.btn.title.all', 'Everything unlocked'),
        body: () =>
          getActiveDescriptor() === 'all'
            ? tk(
                'unlocks.btn.body.all_active',
                "Currently showing everything unlocked. This matches Telescope's default — same content everyone sees regardless of progress."
              )
            : tk(
                'unlocks.btn.body.all',
                "Switch to showing wand/spell pools as if you had unlocked everything. Telescope's default."
              ),
      },
    ];

    const btnEls: Record<string, HTMLButtonElement> = {};
    // Daily seeds are always all-unlocked, so the toggle is locked to "all":
    // disable every other variant button (mod/none) and leave "all" active.
    const isDailySeed = getCurrentIsDaily();
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm btn-outline theme-secondary poi-card-icon-button';
      btn.innerHTML = `<i class="bi ${b.icon}"></i>`;
      const modDisabled = b.desc === 'mod' && !modAvailable;
      // Daily: lock everything but "all" — dailies are always all-unlocked.
      const dailyLocked = isDailySeed && b.desc !== 'all';
      if (dailyLocked || modDisabled) btn.disabled = true;
      const popTitle = dailyLocked ? () => tk('unlocks.btn.title.dailyDisabled', 'Daily seed') : b.title;
      const popBody = dailyLocked
        ? () => tk('unlocks.btn.body.dailyDisabled', 'Daily seed always has everything unlocked.')
        : b.body;
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        if (btn.disabled) return;
        if (getActiveDescriptor() === b.desc) return;
        // URL first: refreshActiveVariant (fired by setActiveDescriptor) reads
        // ?u= via getUnlocksFromURL() to decide what unlock list to feed the
        // alt-layer rebuild. The URL has to reflect the new descriptor before
        // those listeners run, otherwise switching back to "mod" would feed
        // the stale "none"/"all" URL value into chest/orb overlay updates.
        updateURLWithUnlocks(b.desc);
        setActiveDescriptor(b.desc);
        if (!isVariantReady(b.desc)) {
          applyLockBtnStyle();
          try {
            await requestVariant(b.desc);
          } catch {
            /* surfaced inline */
          }
        }
        const rebuild = (tooltipEl as any)?.__rebuild;
        if (typeof rebuild === 'function') rebuild();
      });
      btnEls[b.desc] = btn;
      if (dailyLocked) {
        // A real `disabled` button fires no mouse events, so per the Bootstrap
        // docs the popover must be triggered from a focusable wrapper span.
        const wrap = document.createElement('span');
        wrap.className = 'd-inline-block';
        wrap.tabIndex = 0;
        wrap.appendChild(btn);
        attachHoverPopover(wrap, popTitle, popBody);
        lockBtn.appendChild(wrap);
      } else {
        attachHoverPopover(btn, popTitle, popBody);
        lockBtn.appendChild(btn);
      }
    }

    const applyLockBtnStyle = () => {
      const active = getActiveDescriptor();
      for (const b of buttons) {
        const btn = btnEls[b.desc];
        if (!btn) continue;
        const ready = isVariantReady(b.desc);
        const isActive = active === b.desc;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
        btn.style.opacity = ready || isActive ? '1' : '0.55';
        (btn as any).__refreshPopover?.();
      }
    };
    applyLockBtnStyle();

    // Refresh on alt-ready so loading state clears in place.
    if (!isVariantReady(getActiveDescriptor())) {
      onAltReady(() => {
        if (!tooltipEl) return;
        applyLockBtnStyle();
      });
    }
  }

  // "Pillar" button: any POI tied to an achievement segment (bosses, essences,
  // orbs, crystal-key chests, ...) gets a button that flies to its pillar
  // column. Skipped on the pillar segments themselves. Association is derived
  // from the same PILLAR_REQUIREMENTS targets the forward links use.
  if ((item.poi as any).item !== 'pillar_segment') {
    // Default association from the POI's identity. Synthesized pillar places
    // (no identity fields) match by coords instead. When this POI was reached
    // via a SPECIFIC pillar segment's link (some destinations — moons, Toveri,
    // Kolmisilmä — serve several segments), lead the button back to THAT
    // pillar instead. The origin persists per POI for the session.
    const defaultAssoc = poiPillarAssociation(item.poi) ?? pillarPlaceAssociation(item.poi);
    const originFlag = pillarOriginByPoi.get(String((item.poi as any).id));
    const assoc = (originFlag ? pillarLocationForFlag(originFlag) : null) ?? defaultAssoc;
    if (assoc) {
      const pillarBtn = document.createElement('button');
      pillarBtn.type = 'button';
      pillarBtn.className = 'btn btn-sm btn-outline theme-secondary poi-card-pillar-button';
      pillarBtn.innerHTML =
        '<i class="bi bi-bookmark-star"></i><span>' + i18next.t('poi.pillarSingular', 'Achievement pillar') + '</span>';
      pillarBtn.title = i18next.t('poi.pillarGoto', 'Show on map');
      pillarBtn.onclick = e => {
        e.stopPropagation();
        if (!request.isCurrent()) return;
        const segment = globalMarkerData?.items.find(
          it => (it.poi as any).item === 'pillar_segment' && (it.poi as any).flag === assoc.flag
        );
        navigateToMarker(segment, (window as any).__osdViewer ?? viewer, { fallbackX: assoc.x, fallbackY: assoc.y });
      };
      topBar.appendChild(pillarBtn);
    }
  }

  if (lockBtn) topBar.appendChild(lockBtn);
  topBar.appendChild(shareBtn);

  // Resolve the effective POI for rendering: when the user has cycled the
  // unlocks toggle to a non-primary descriptor AND that variant is
  // pre-warmed, swap to the alt POI (same id — biome layout is identical
  // between variants, only wand/chest/loose-loot spell rolls differ).
  // Falls back to the primary when alt isn't ready or no alt exists for
  // this id.
  const _activeDesc = getActiveDescriptor();
  const _altPoi = _activeDesc !== primaryDescriptor() ? getPoiVariant(_activeDesc, (item.poi as any)?.id) : null;
  const poi = _altPoi || item.poi;

  // Instantly update the URL to point to this popup
  const url = new URL(window.location.href);
  url.searchParams.set('poi', (poi as any).id);
  window.history.replaceState({}, '', url.toString());

  shareBtn.onclick = e => {
    e.stopPropagation();
    const finalUrl = (window as any).getShareUrl((poi as any).id);
    navigator.clipboard.writeText(finalUrl);
    shareBtn.innerHTML = '<i class="bi bi-check2 fg-success"></i>';
    setTimeout(() => {
      shareBtn.innerHTML = '<i class="bi bi-share"></i>';
    }, 2000);
  };

  // ─── Spoiler-free mode: generic popup with no details ──────────────────
  if (isSpoilerFree()) {
    const category = getSpoilerCategory(rootKey);
    const title = document.createElement('div');
    title.className = 'poi-card-header';
    const icon = document.createElement('img');
    icon.src = './assets/icons/no_image_available.png';
    icon.alt = '';
    icon.style.cssText = 'width:2.4em;height:2.4em;object-fit:contain';
    title.append(icon, getSpoilerLabel(category));
    if (category !== 'something') {
      const color = category === 'wand' ? '#c8a2ff' : '#66ccff';
      title.style.cssText = `font-weight:bold;color:${color};font-size:var(--panel-heading-size)`;
    }
    tooltipEl.appendChild(title);

    // Footer with position and optional particle attribution
    const footer = document.createElement('div');
    footer.className = 'poi-card-footer';
    footer.textContent = `${i18next.t('poi.pw', 'PW')} ${item.pw} (${Math.round(item.poi.x)}, ${Math.round(item.poi.y)})`;
    if (usesDustAnimation(item.poi)) {
      footer.classList.add('dust-credit-footer');
      footer.appendChild(createDustAttribution());
    }
    tooltipEl.appendChild(footer);

    mountMarkerCard(tooltipEl, viewer, anchor, request, topBar);
    return;
  }

  if (poi.type === 'wand') {
    const isTaikasauva = (poi as any).isTaikasauva === true;
    // Header with sprite
    const header = document.createElement('div');
    header.className = 'poi-card-header';
    const spriteImg = document.createElement('img');
    if (isTaikasauva) {
      // "Alive" wand: show the wand_ghost bestiary sprite (no rotation —
      // bestiary icon is already in its natural facing).
      spriteImg.style.cssText = 'width:2.4em;height:2.4em;image-rendering:pixelated;object-fit:contain';
      getTaikasauvaIcon().then(url => {
        if (url) spriteImg.src = url;
      });
    } else {
      // The header uses the same tip-up coordinates as map markers and
      // turns the icon back to its native orientation for display.
      spriteImg.style.cssText =
        'width:2.4em;height:2.4em;image-rendering:pixelated;object-fit:contain;transform:rotate(90deg)';
      if (poi.sprite) {
        const sprite = String(poi.sprite).replace(/\.png$/, '');
        getRotatedWandSprite(sprite).then(res => {
          if (res) spriteImg.src = res.url;
          else
            getPOISpriteFirstFrame({ type: 'wand', sprite: poi.sprite }).then(url => {
              if (url) spriteImg.src = url;
            });
        });
      } else {
        getPOISpriteFirstFrame({ type: 'wand', sprite: poi.sprite }).then(url => {
          if (url) spriteImg.src = url;
        });
      }
    }
    header.appendChild(spriteImg);
    const titleCol = document.createElement('div');
    titleCol.className = 'poi-card-titles';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:var(--text);font-size:var(--panel-heading-size)';
    title.textContent = formatWandName(poi);
    titleCol.appendChild(wrapWithWikiLink(title, poi));
    if (isTaikasauva) {
      const sub = document.createElement('div');
      sub.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
      sub.textContent = '"Alive wand"';
      titleCol.appendChild(sub);
    } else if (
      poi.sprite &&
      SPECIAL_WAND_ALIAS[String(poi.sprite)] &&
      SPECIAL_WAND_ALIAS[String(poi.sprite)] !== poi.name
    ) {
      // Named special wand (Huilu/Kantele): show the English alias as subtitle.
      const sub = document.createElement('div');
      sub.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
      sub.textContent = SPECIAL_WAND_ALIAS[String(poi.sprite)];
      titleCol.appendChild(sub);
    }
    header.appendChild(titleCol);
    tooltipEl.appendChild(header);

    // Wand stats — telescope POIs put stats as top-level snake_case fields,
    // but some paths may wrap them in a stats sub-object. Check both.
    const s = poi.stats || poi;
    const statsDiv = document.createElement('div');
    statsDiv.className = 'poi-card-stats';
    const addStat = (label: string, value: string) => {
      const l = document.createElement('span');
      l.className = 'poi-card-stat-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'poi-card-stat-value';
      v.textContent = value;
      statsDiv.appendChild(l);
      statsDiv.appendChild(v);
    };
    const shuffle = s.shuffle ?? s.deck_shuffle;
    if (shuffle != null)
      addStat(
        `${i18next.t('wand.shuffle', 'Shuffle')}:`,
        shuffle ? i18next.t('common.yes', 'Yes') : i18next.t('common.no', 'No')
      );
    const spc = s.spellsPerCast ?? s.spells_per_cast ?? s.actions_per_round;
    if (spc != null) addStat(`${i18next.t('wand.spellsPerCast', 'Spells/Cast')}:`, String(Math.floor(Number(spc))));
    const cd = s.castDelay ?? s.cast_delay ?? s.fire_rate_wait;
    if (cd != null) addStat(`${i18next.t('wand.castDelay', 'Cast Delay')}:`, String(Math.floor(Number(cd))));
    const rt = s.rechargeTime ?? s.recharge_time ?? s.reload_time;
    if (rt != null) addStat(`${i18next.t('wand.recharge', 'Recharge')}:`, String(Math.floor(Number(rt))));
    const mm = s.manaMax ?? s.mana_max;
    // Experimental wands roll mana on pickup. Telescope supplies ranges.
    const manaValue = (n: unknown) => Number.isFinite(Number(n)) ? String(Math.floor(Number(n))) : String(n);
    if (mm != null) addStat(`${i18next.t('wand.mana', 'Mana')}:`, manaValue(mm));
    const mc = s.manaChargeSpeed ?? s.mana_charge_speed;
    if (mc != null) addStat(`${i18next.t('wand.regen', 'Regen')}:`, manaValue(mc));
    const cap = s.capacity ?? s.deck_capacity;
    if (cap != null) addStat(`${i18next.t('wand.capacity', 'Capacity')}:`, String(Math.floor(Number(cap))));
    const spread = s.spread ?? s.spread_degrees;
    if (spread != null)
      addStat(
        `${i18next.t('wand.spread', 'Spread')}:`,
        `${Math.floor(Number(spread))} ${i18next.t('wand.degAbbrev', 'deg')}`
      );
    if (statsDiv.childNodes.length > 0) tooltipEl.appendChild(statsDiv);

    // Spell icons (always casts + regular) — show full wand capacity
    const alwaysCasts = poi.always_casts || poi.alwaysCasts || [];
    const cards = poi.cards || poi.spells || [];
    const allSpells = [...alwaysCasts, ...cards];
    const acCount = alwaysCasts.length;
    const deckCapacity = cap ?? allSpells.length;
    // Build display slots: always-casts first, then cards padded to deck capacity
    const displaySlots: Array<{ id: string | null; isAC: boolean }> = [];
    for (let i = 0; i < acCount; i++) {
      const sp = alwaysCasts[i];
      displaySlots.push({ id: sp ? (typeof sp === 'string' ? sp : (sp.id ?? sp)) : null, isAC: true });
    }
    for (let i = 0; i < deckCapacity; i++) {
      const sp = cards[i];
      displaySlots.push({ id: sp ? (typeof sp === 'string' ? sp : (sp.id ?? sp)) : null, isAC: false });
    }
    if (displaySlots.length > 0) {
      const spellsRow = document.createElement('div');
      spellsRow.className = 'poi-card-slots';
      for (const slot of displaySlots) {
        const container = document.createElement('div');
        container.style.cssText = `position:relative;display:flex;align-items:center;justify-content:center;width:44px;height:44px;background:var(--surface-2);border-radius:0.2em;border:0.065em solid ${slot.isAC ? '#c8a2ff' : 'var(--border-strong)'}`;
        if (slot.id) {
          container.title = gameTranslator.translateSpell(getSpellName(slot.id));
        }
        if (slot.isAC) {
          const badge = document.createElement('div');
          badge.textContent = 'AC';
          badge.style.cssText =
            'position:absolute;top:-5px;left:-5px;width:16px;height:16px;display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:bold;background:white;color:black;border-radius:50%;border:1px solid var(--border-strong);z-index:2';
          attachAlwaysCastPopover(badge);
          container.appendChild(badge);
        }
        if (slot.id) {
          const img = document.createElement('img');
          img.style.cssText = 'width:40px;height:40px;image-rendering:pixelated;display:block;margin:auto';
          getPOISpriteFirstFrame({ type: 'spell', item: String(slot.id) }).then(url => {
            if (url) {
              img.src = url;
            } else {
              img.src = `./assets/icons/spells/${String(slot.id).toLowerCase()}.png`;
              img.onerror = () => {
                img.style.display = 'none';
              };
            }
          });
          container.appendChild(img);
        }
        // Empty slots keep the same dimensions as the native 20px cards at 2×.
        spellsRow.appendChild(container);
      }
      tooltipEl.appendChild(spellsRow);
    }
  } else if (
    poi.type === 'item' ||
    poi.type === 'chest' ||
    poi.type === 'pacifist_chest' ||
    poi.type === 'great_chest' ||
    poi.type === 'utility_box'
  ) {
    // Header with sprite
    const header = document.createElement('div');
    header.className = 'poi-card-header';
    const spriteImg = document.createElement('img');
    spriteImg.style.cssText = 'width:28px;height:28px;image-rendering:pixelated;object-fit:contain';
    getPOISpriteFirstFrame(poi as any).then(url => {
      if (url) spriteImg.src = url;
    });
    header.appendChild(spriteImg);

    const label = poi.item ?? poi.type;
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:var(--text);font-size:var(--panel-heading-size)';
    // Show HP info for heart items, spell names for spells
    if (poi.item === 'spell' && (poi as any).spell) {
      title.textContent = gameTranslator.translateSpell(getSpellName(String((poi as any).spell)));
    } else if (poi.item === 'essence' && poi.material) {
      const k = `item_essence_${poi.material}`;
      const t = gameTranslator.translateItem(k);
      title.textContent = t !== k ? t : poi.name || 'Essence';
    } else if (poi.item === 'perk' && (poi as any).unknown) {
      title.textContent = i18next.t('perk.unknownTitle', 'Unknown Perk');
    } else if (poi.item === 'perk' && (poi as any).perk) {
      const k = perkNameKey((poi as any).perk);
      const t = gameTranslator.translateItem(k);
      title.textContent = t !== k ? t : poi.name || 'Perk';
    } else if ((poi as any).item === 'pillar_segment') {
      const flag = String((poi as any).flag || '');
      if (flag.startsWith('__struct')) title.textContent = i18next.t('poi.pillars', 'Achievement Pillars');
      else if ((poi as any).locked) title.textContent = i18next.t('poi.pillarLocked', 'Not unlocked yet');
      else
        title.textContent = pillarSegmentTitle(
          poi as any,
          k => gameTranslator.translateItem(k),
          (k, dv) => i18next.t(k, dv)
        );
    } else if (getMimicEntityId(poi) || Object.hasOwn(EGG_SPAWNS, poi.item || '')) {
      title.textContent = getPOIDisplayName(poi);
    } else if (poi.item === 'heart') title.textContent = i18next.t('poi.heartSmall', 'Heart (+25 HP)');
    else if (poi.item === 'heart_bigger') title.textContent = i18next.t('poi.heartBig', 'Heart (+50 HP)');
    else if (poi.item === 'full_heal') title.textContent = i18next.t('poi.fullHeal', 'Full Heal');
    else if ((poi as any).nameKey) {
      // Drops carrying an explicit translation key (e.g. item_wandstone,
      // booktitle_mestari) resolve their real in-game name from common.csv.
      const k = String((poi as any).nameKey);
      const t = gameTranslator.translateItem(k);
      title.textContent = t !== k ? t : poi.name || label;
    } else title.textContent = poi.name || gameTranslator.translateItem(label).replace(/_/g, ' ');
    header.appendChild(wrapWithWikiLink(title, poi));
    tooltipEl.appendChild(header);

    // Pillar segment: show which pillar (theme) and what unlocks the engraving.
    // Skipped for the plain structural pieces (base/fade/cap, __struct flags).
    if ((poi as any).item === 'pillar_segment' && !String((poi as any).flag || '').startsWith('__struct')) {
      const theme = String((poi as any).theme || '');
      if (theme) {
        const sub = document.createElement('div');
        sub.style.cssText = 'color:var(--text);font-size:var(--control-font-size);font-style:italic';
        sub.textContent = i18next.t(theme, theme);
        tooltipEl.appendChild(sub);
      }
      // "To unlock: ..." line, resolved from the structured spec so the name is
      // pulled from the verified common.csv translation (all 16 langs) and only
      // the short template/phrase comes from the locale files. When the spec
      // names a boss POI (targetType), the name becomes a clickable link that
      // flies the map to that boss and opens its card (reusing openTooltipForPOI).
      const spec = pillarReqSpec(poi as any);
      if (spec) {
        const d = document.createElement('div');
        d.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size)';
        const lead = document.createElement('span');
        lead.textContent = `${i18next.t('poi.pillarHowTo', 'To unlock')}: `;
        d.appendChild(lead);

        // Small map-pin glyph ("you are here"), placed to the RIGHT of the link
        // label with a gap.
        const PIN_SVG =
          '<svg width="11" height="11" viewBox="0 0 24 24" style="vertical-align:-1px;margin-left:3px" fill="currentColor" aria-hidden="true">' +
          '<path d="M12 2C8.1 2 5 5.1 5 9c0 5.2 7 13 7 13s7-7.8 7-13c0-3.9-3.1-7-7-7zm0 9.5a2.5 2.5 0 110-5 2.5 2.5 0 010 5z"/></svg>';

        // Magnifier glyph — marks a link that fills the search bar (find one of
        // N scattered things) instead of flying to a single POI.
        const SEARCH_SVG =
          '<svg width="11" height="11" viewBox="0 0 16 16" style="vertical-align:-1px;margin-left:3px" fill="currentColor" aria-hidden="true">' +
          '<path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001q.044.06.098.115l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85a1 1 0 0 0-.115-.1zM12 6.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0"/></svg>';

        // Build the OR search query for a search-driven link target:
        //   searchPerks -> localized perk names joined with " | " (the unified
        //                  search splits on "|" and unions the hits)
        //   search      -> the clean in-game item name (ITEM_SEARCH_NAME_KEYS),
        //                  which is what unifiedsearch indexes; falls back to the
        //                  raw id for props the generator never emits.
        const buildSearchQuery = (link: import('../data/pillars').PillarTarget): string | null => {
          if (link.searchPerks && link.searchPerks.length) {
            return link.searchPerks
              .map(pid => {
                const key = perkNameKey(pid);
                const t = gameTranslator.translateItem(key);
                return t && t !== key ? t : pid;
              })
              .join(' | ');
          }
          if (link.search) {
            // Hand-named POIs (Music Machines) carry their query verbatim.
            if (link.query) return link.query;
            // OR-join of localized names — item_/action_ keys resolve from the
            // items table, mat_* keys from the materials table (they live in
            // gameContent.materials WITHOUT the mat_ prefix; translateItem
            // would echo the raw key into the search bar).
            if (link.searchNameKeys?.length) {
              return link.searchNameKeys
                .map(k => {
                  const t = k.startsWith('mat_')
                    ? gameTranslator.translateMaterial(k)
                    : gameTranslator.translateItem(k);
                  const failed = !t || t === k || (k.startsWith('mat_') && t === k.replace(/^mat_/, ''));
                  return failed ? k : t;
                })
                .join(' | ');
            }
            const id = link.itemId ?? link.targetType ?? '';
            const key = ITEM_SEARCH_NAME_KEYS[id];
            if (key) {
              const t = gameTranslator.translateItem(key);
              if (t && t !== key) return t;
            }
            // Props with no in-game name (statue_hand, sunstones): use the
            // approved pillar.item.* translation as the query.
            const localeKey = ITEM_LOCALE_NAME_KEYS[id];
            if (localeKey) return resolvePillarItemName(localeKey, (k, dv) => String(i18next.t(k, dv)));
            return id || null;
          }
          return null;
        };

        // Seeded Telescope fallback shown when a pillar search finds nothing on
        // the rendered map (the perk/item may live off-screen or in a parallel
        // world). Mirrors the toolbar Telescope button's seed handling.
        const buildTelescopeNote = (): { text: string; telescopeUrl: string } => {
          const seed = new URLSearchParams(window.location.search).get('se');
          const base = 'https://lymm37.github.io/noita-telescope/';
          return {
            text: i18next.t('pillar.searchNone', 'Not found in the three worlds shown here.'),
            telescopeUrl: seed ? `${base}?seed=${seed}` : base,
          };
        };

        const runSearch = (link: import('../data/pillars').PillarTarget) => {
          const query = buildSearchQuery(link);
          if (!query) return;
          // searchPerks -> Perks filter; item searches carry their own
          // searchFilter (only when a filter actually includes the target).
          const filter = link.searchPerks?.length ? 'pk' : link.searchFilter;
          // Structure-backed searches (Buried Eye / Meditation Cube): when the
          // seed spawned no structure in the three worlds, tell the user only
          // the destination chamber matched.
          let resultNotice: string | undefined;
          const structureItem = (link as import('../data/pillars').PillarLink).structureItem;
          if (structureItem && !(globalMarkerData?.items ?? []).some(it => (it.poi as any).item === structureItem)) {
            const name = (link as import('../data/pillars').PillarLink).label ?? structureItem;
            resultNotice = i18next.t('pillar.structureMissing', {
              name,
              defaultValue:
                'No {{name}} found in the three worlds shown here — only its destination chamber is on the map.',
            });
          }
          window.__noitamap?.triggerPillarSearch?.(
            query,
            buildTelescopeNote(),
            filter,
            resultNotice,
            // Re-derive the localized query in the active language after a
            // language switch (buildSearchQuery reads current i18n state).
            () => buildSearchQuery(link) ?? query
          );
        };

        // Fly the map to a link target. Resolution order: explicit POI type;
        // essence material; crystal-key chest variant; any orb; fixed coords.
        // Reuses the same cinematic goto search results / seed report use
        // (panToTarget draws the arrow + pulse, openTooltipForPOI opens the card).
        const travelTo = (link: import('../data/pillars').PillarTarget) => {
          const v = (window as any).__osdViewer;
          if (!v) return;
          const open = (p: any) => {
            // Remember which pillar segment we came from, so p's reverse
            // "Pillar" button leads back to THIS pillar (entities tied to two
            // pillars otherwise always point at their default association).
            const fromFlag = String((poi as any).flag || '');
            if (fromFlag && p.id != null) pillarOriginByPoi.set(String(p.id), fromFlag);
            openTooltipForPOI(p.id, v, { fallbackX: p.x, fallbackY: p.y, fallbackPoi: p });
          };
          // Resolve a link target to a concrete POI. The same entity (boss,
          // essence, orb, ...) exists in every parallel world, so prefer the
          // MAIN WORLD instance (pw 0); within the preferred pool pick the one
          // nearest this pillar segment (the pillar lives in the main world near
          // spawn, so "nearest the segment" == nearest the pillar). Falls back
          // to any-world matches when none exist in the main world.
          const sx = (poi as any).x as number,
            sy = (poi as any).y as number;
          const find = (pred: (p: any) => boolean) => {
            const matches = (globalMarkerData?.items ?? []).filter(it => pred(it.poi as any));
            if (matches.length === 0) return undefined;
            const main = matches.filter(it => (it.pw ?? (it.poi as any).pw ?? 0) === 0);
            const pool = main.length ? main : matches;
            let best = pool[0];
            let bestD = Infinity;
            for (const it of pool) {
              const q = it.poi as any;
              const d = (q.x - sx) ** 2 + (q.y - sy) ** 2;
              if (d < bestD) {
                bestD = d;
                best = it;
              }
            }
            return best.poi as any;
          };
          let p: any;
          if (link.targetType) p = find(q => q.type === link.targetType);
          else if (link.itemId) p = find(q => q.item === link.itemId);
          else if (link.material) p = find(q => q.item === 'essence' && q.material === link.material);
          else if (link.chestVariant) p = find(q => q.chestVariant === link.chestVariant);
          else if (link.entity)
            // Generated entity POIs carry a full xml path, manual ones a bare id.
            p = find(
              q =>
                q.type === 'entity' &&
                String(q.entity || '')
                  .toLowerCase()
                  .replace(/\.xml$/, '')
                  .endsWith(String(link.entity))
            );
          else if (link.wandSprite)
            p = find(
              q =>
                q.type === 'wand' &&
                String(q.sprite || '')
                  .replace(/\.png$/, '')
                  .endsWith(String(link.wandSprite))
            );
          if (p) {
            open(p);
            return;
          }
          if (typeof link.x === 'number' && typeof link.y === 'number') {
            // Coords-only destination (altars, moons, the Tower, ...): no
            // generated POI exists there, so open the synthesized place card —
            // openTooltipForPOI does the cinematic pan and resolves the id to
            // the click-only pillar_place marker (poi-spatial-index), and
            // open() sets pillarLinkOrigin so the card's "Pillar" button leads
            // back to this segment. Without a wiki page the card title renders
            // as plain text.
            const l = link as import('../data/pillars').PillarLink;
            const name = l.label ?? (l.labelKey ? String(i18next.t(l.labelKey, l.labelKey)) : '');
            open({
              id: `d-pillar-place-${Math.round(link.x)}_${Math.round(link.y)}`,
              type: 'pillar_place',
              name,
              x: link.x,
              y: link.y,
              wiki: l.wiki,
              pw: 0,
            });
          }
        };

        // A pillar link is either a travel pin (fly to the single POI), a
        // search chip (fill the search bar with the OR query), or — when it
        // carries only a wiki URL, no map target — an external wiki link
        // ("New Game+++"). `wrap` allows the whole-phrase transformation link
        // to line-wrap instead of nowrap.
        const isSearchLink = (link: import('../data/pillars').PillarTarget) =>
          !!((link.searchPerks && link.searchPerks.length) || link.search);
        const isExternalLink = (link: import('../data/pillars').PillarLink) =>
          !!link.wiki &&
          !isSearchLink(link) &&
          !link.targetType &&
          !link.itemId &&
          !link.material &&
          !link.chestVariant &&
          !link.entity &&
          !link.wandSprite &&
          typeof link.x !== 'number';
        const makePin = (
          label: string,
          link: import('../data/pillars').PillarLink | import('../data/pillars').PillarTarget,
          wrap = false
        ) => {
          const search = isSearchLink(link);
          const external = isExternalLink(link as import('../data/pillars').PillarLink);
          const a = document.createElement('a');
          a.style.cssText =
            'color:var(--accent-fg);text-decoration:underline dashed;cursor:pointer;' + (wrap ? '' : 'white-space:nowrap');
          const s = document.createElement('span');
          s.textContent = label;
          a.appendChild(s);
          if (external) {
            a.href = String((link as import('../data/pillars').PillarLink).wiki);
            a.target = '_blank';
            a.rel = 'noopener';
            attachWikiLinkPopover(a);
            a.insertAdjacentHTML(
              'beforeend',
              '<i class="bi bi-box-arrow-up-right" style="font-size:0.75em;margin-left:3px;vertical-align:-1px"></i>'
            );
            return a;
          }
          a.href = '#';
          a.title = search
            ? i18next.t('poi.pillarSearch', 'Search the map')
            : i18next.t('poi.pillarGoto', 'Show on map');
          a.insertAdjacentHTML('beforeend', search ? SEARCH_SVG : PIN_SVG);
          a.addEventListener('click', ev => {
            ev.preventDefault();
            if (search) runSearch(link);
            else travelTo(link);
          });
          return a;
        };

        // Render `sentence` into `d`, wrapping each link's label (where it
        // appears literally) in a dashed pin-link. Labels not found inline
        // (locale phrased the place differently, or the link is a labelKey chip
        // with no inline form) get a trailing pin/search chip so the affordance
        // is never lost.
        const renderWithLinks = (sentence: string, links: Array<import('../data/pillars').PillarLink>) => {
          const resolveLabel = (link: import('../data/pillars').PillarLink): string =>
            resolvePillarLinkLabel(
              link,
              k => gameTranslator.translateItem(k),
              k => gameTranslator.translateMaterial(k),
              (k, dv) => String(i18next.t(k, dv))
            );
          // Links must wrap the DESTINATION mention, not the card's "Title: "
          // prefix — "Void Moon: bring ... to the Moon's centre" would
          // otherwise link the title's "Moon". Skip a short leading ": "
          // segment when matching.
          const colon = sentence.indexOf(': ');
          const bodyStart = colon >= 0 && colon < 40 ? colon + 2 : 0;
          const matches: Array<{ start: number; end: number; link: (typeof links)[number]; label: string }> = [];
          const trailing: Array<{ link: (typeof links)[number]; label: string }> = [];
          for (const link of links) {
            // `label` is the LOCALIZED text shown in the pin; the span located in
            // the sentence is the English `link.label` literal (proper nouns stay
            // English in every locale's req string), so the matched span length
            // MUST use link.label.length, not the localized label's length —
            // otherwise the cursor drifts and mangles the surrounding text.
            const label = resolveLabel(link);
            const idx = link.label ? sentence.indexOf(link.label, bodyStart) : -1;
            const span = link.label?.length ?? 0;
            if (idx >= 0 && !matches.some(m => idx < m.end && idx + span > m.start)) {
              matches.push({ start: idx, end: idx + span, link, label });
            } else {
              trailing.push({ link, label });
            }
          }
          matches.sort((a, b) => a.start - b.start);
          let cursor = 0;
          for (const m of matches) {
            if (m.start > cursor) d.appendChild(document.createTextNode(sentence.slice(cursor, m.start)));
            d.appendChild(makePin(m.label, m.link));
            cursor = m.end;
          }
          if (cursor < sentence.length) d.appendChild(document.createTextNode(sentence.slice(cursor)));
          for (const t of trailing) {
            d.appendChild(document.createTextNode(' '));
            d.appendChild(makePin(t.label, t.link));
          }
        };

        if (spec.tmpl && (spec.nameKey || spec.creatureId)) {
          // Boss/essence: name from verified common.csv (nameKey), or from
          // CREATURE_DATA when there is no localized animal_* key (gate guardian).
          let resolvedName: string;
          if (spec.nameKey) {
            const name = gameTranslator.translateItem(spec.nameKey);
            resolvedName = name && name !== spec.nameKey ? name : String(i18next.t(spec.nameKey, spec.nameKey));
          } else {
            const cd = CREATURE_DATA[spec.creatureId as string];
            resolvedName = cd?.alias || cd?.name || String(spec.creatureId);
          }
          const sentence = i18next.t(spec.tmpl, { name: resolvedName });
          // {{name}} becomes a link when the spec gives it a target: a travel
          // pin for unique POIs (bosses/essences), or a search chip when
          // target.search is set (sacrifice items / mimic potion exist in many
          // places, so the name fills the search bar instead of jumping to one).
          // Any spec.links (e.g. the Mountain Altar where the sacrifice happens)
          // are appended as trailing pins by renderWithLinks.
          const tgt = spec.target ?? (spec.targetType ? { targetType: spec.targetType } : null);
          // Wrap only the item name in the link — a leading article ("a
          // Treasure Chest") stays plain text outside the dashed underline.
          const linkLabel = resolvedName.replace(/^(?:a|an|the)\s+/i, '');
          const nameLinks = tgt ? [{ label: linkLabel, ...tgt }] : [];
          renderWithLinks(sentence, [...nameLinks, ...(spec.links || [])]);
        } else if (spec.key) {
          // Free-form phrase; linkify any entity/place names it references.
          const sentence = String(i18next.t(spec.key, spec.key));
          if (spec.phraseTarget) {
            // Transformation/orb phrases: the whole phrase is one search chip,
            // except when the locale marks the linked span with [[...]] —
            // then only that span becomes the chip ("Collect [[all 11
            // Orbs]]"). Locales without markers keep the whole-phrase link.
            const m = sentence.match(/^(.*?)\[\[(.+?)\]\](.*)$/s);
            if (m) {
              if (m[1]) d.appendChild(document.createTextNode(m[1]));
              d.appendChild(makePin(m[2], spec.phraseTarget, true));
              if (m[3]) d.appendChild(document.createTextNode(m[3]));
            } else {
              d.appendChild(makePin(sentence, spec.phraseTarget, true));
            }
          } else {
            // A search-flagged spec.target on a key phrase has no inline label
            // in the phrase, so surface it as a trailing chip with its
            // localized in-game name. Non-search targets (fixed coords,
            // crystal-key chests) keep their previous behaviour of no inline
            // chip here.
            const links = [...(spec.links || [])];
            if (spec.target?.search) {
              const id = spec.target.itemId ?? spec.target.targetType ?? '';
              const nk = ITEM_SEARCH_NAME_KEYS[id];
              let label = id;
              if (nk) {
                const t = gameTranslator.translateItem(nk);
                if (t && t !== nk) label = t;
              }
              if (label) links.push({ label, ...spec.target });
            }
            renderWithLinks(sentence, links);
          }
        }
        tooltipEl.appendChild(d);
      }
    }

    // Proper in-game title (e.g. "Secretorum Hermetis", "Tabula Smaragdina",
    // "Emerald Tablet - volume II") shown as a subheading under the location name.
    if ((poi as any).titleKey) {
      const t = gameTranslator.translateItem(String((poi as any).titleKey));
      if (t && t !== (poi as any).titleKey) {
        const sub = document.createElement('div');
        sub.style.cssText = 'color:var(--text);font-size:var(--control-font-size);font-style:italic';
        sub.textContent = t;
        tooltipEl.appendChild(sub);
      }
    }

    // Flavour text (e.g. lore book contents) — preserve the original line breaks.
    if ((poi as any).description) {
      const d = document.createElement('div');
      d.style.cssText =
        'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic;white-space:pre-line;text-align:center';
      d.textContent = String((poi as any).description);
      tooltipEl.appendChild(d);
    }

    // Unknown (parallel-world) perk: explain why the identity can't be shown.
    if (poi.item === 'perk' && (poi as any).unknown) {
      const d = document.createElement('div');
      d.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
      d.textContent = i18next.t(
        'perk.unknownParallel',
        'Loading order for holy mountains and parallel worlds matters. Without knowing your "travel history" it is impossible to accurately show the perks.'
      );
      tooltipEl.appendChild(d);
    }

    // Perk extras: in-game description plus the data the perk algorithm
    // surfaces for free — ALWAYS_CAST's bound spell and GAMBLE's two
    // hypothetical perks.
    if (poi.item === 'perk' && (poi as any).perk) {
      const perkId = String((poi as any).perk).toLowerCase();
      const descKey = perkDescKey(perkId);
      const desc = gameTranslator.translateItem(descKey);
      if (desc && desc !== descKey) {
        const d = document.createElement('div');
        d.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
        d.textContent = desc;
        tooltipEl.appendChild(d);
      }
      const ac = (poi as any).alwaysCast;
      if (ac) {
        const acId = String(typeof ac === 'string' ? ac : (ac.id ?? ac));
        const acName = gameTranslator.translateSpell(getSpellName(acId));
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:0.3em;font-size:var(--control-font-size);color:#c8a2ff';
        const lbl = document.createElement('span');
        lbl.textContent = `${i18next.t('perk.alwaysCast', 'Always Cast')}:`;
        row.appendChild(lbl);
        const img = document.createElement('img');
        img.style.cssText = 'width:24px;height:24px;image-rendering:pixelated';
        img.title = acName;
        getPOISpriteFirstFrame({ type: 'spell', item: acId }).then(u => {
          if (u) img.src = u;
        });
        row.appendChild(img);
        const nm = document.createElement('span');
        nm.textContent = acName;
        row.appendChild(nm);
        tooltipEl.appendChild(row);
      }
      const gamble = (poi as any).hypotheticalGamble;
      if (gamble && Array.isArray(gamble.perks) && gamble.perks.length) {
        const row = document.createElement('div');
        row.style.cssText =
          'display:flex;align-items:center;gap:0.4em;flex-wrap:wrap;font-size:var(--control-font-size);color:var(--text)';
        const lbl = document.createElement('span');
        lbl.textContent = `${i18next.t('perk.gambleGrants', 'Gamble grants')}:`;
        row.appendChild(lbl);
        for (const gp of gamble.perks) {
          const gk = perkNameKey(gp);
          const gname = gameTranslator.translateItem(gk);
          const label = gname !== gk ? gname : String(gp);
          const box = document.createElement('div');
          box.style.cssText = 'display:flex;align-items:center;gap:0.2em';
          const gimg = document.createElement('img');
          gimg.style.cssText = 'width:22px;height:22px;image-rendering:pixelated';
          gimg.title = label;
          getPOISpriteFirstFrame({ type: 'item', item: 'perk', perk: gp } as any).then(u => {
            if (u) gimg.src = u;
          });
          box.appendChild(gimg);
          const gspan = document.createElement('span');
          gspan.textContent = label;
          box.appendChild(gspan);
          row.appendChild(box);
        }
        tooltipEl.appendChild(row);
      }
    }

    // Footnote shown on Holy-Mountain perk cards: perks are computed for the
    // regular single-world traversal with no extra pickups. Link out to Noitool
    // for travel-history-accurate results, carrying the current seed. Skipped
    // for fixed-location perks (poi.fixed), whose identity is not traversal-
    // dependent (e.g. Moon Radar).
    if (poi.item === 'perk' && !(poi as any).fixed) {
      const seed = getCurrentDynamicSeed();
      const noitoolUrl = seed != null ? `https://www.noitool.com/info?seed=${seed}` : 'https://www.noitool.com/info';
      const link = document.createElement('a');
      link.href = noitoolUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Noitool';
      link.style.cssText = 'color:var(--accent-fg);text-decoration:underline';
      const note = document.createElement('div');
      note.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
      const tpl = i18next.t(
        'perk.noitoolNote',
        'Note, that perks are shown as if you went through every holy mountain in regular order on a normal run and did not pick up extra perk. If you want to have absolute precision in what perks you are going to see, use {{link}} in "Advanced" mode'
      );
      const parts = tpl.split('{{link}}');
      note.appendChild(document.createTextNode(parts[0] ?? ''));
      note.appendChild(link);
      note.appendChild(document.createTextNode(parts[1] ?? ''));
      tooltipEl.appendChild(note);
    }
    {
      const descKey = `itemdesc_${poi.item}`;
      const desc = gameTranslator.translateItem(descKey);
      if (desc && desc !== descKey) {
        const sub = document.createElement('div');
        sub.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic;white-space:pre-line';
        // In-game description text encodes line breaks as a literal backslash-n.
        sub.textContent = desc.replace(/\\n/g, '\n');
        tooltipEl.appendChild(sub);
      }
    }

    if (poi.material && poi.item !== 'essence') {
      const mat = document.createElement('div');
      mat.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size)';
      const materialLabel = gameTranslator.translateItem('inventory_actiontype_material');
      mat.textContent = `${materialLabel}: ${gameTranslator.translateMaterial(poi.material)}`;
      tooltipEl.appendChild(mat);
      tooltipEl.appendChild(buildExtendedSection('material', String(poi.material)));
    }
    if (poi.amount) {
      const amt = document.createElement('div');
      amt.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size)';
      amt.textContent = `${i18next.t('poi.amount', 'Amount')}: ${poi.amount}`;
      tooltipEl.appendChild(amt);
    }
    if (poi.contents && poi.contents.length) {
      const contentsDiv = document.createElement('div');
      contentsDiv.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size)';
      contentsDiv.textContent = `${i18next.t('poi.contains', 'Contains')}: ${poi.contents
        .map((c: any) => {
          const cName = typeof c === 'string' ? c : (c.name ?? c.item ?? String(c));
          return gameTranslator.translateItem(cName);
        })
        .join(', ')}`;
      tooltipEl.appendChild(contentsDiv);
    }
    // Essence Eater: explain the conversion and show the possible stone drops.
    // These are NOT world spawns — the player gets one only by sacrificing a
    // carried essence here — so they live in the card, not as map markers.
    const stoneDrops = (poi as any).stoneDrops as Array<{ item: string; nameKey: string; name: string }> | undefined;
    if (poi.item === 'essence_eater' && Array.isArray(stoneDrops) && stoneDrops.length) {
      const note = document.createElement('div');
      note.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic;line-height:1.4';
      note.textContent = i18next.t(
        'poi.essenceEaterConvert',
        'Essence Eaters convert any carried Essence into its corresponding elemental stone.'
      );
      tooltipEl.appendChild(note);

      const dropsDiv = document.createElement('div');
      dropsDiv.className = 'poi-card-section';
      const dropsLabel = document.createElement('div');
      dropsLabel.className = 'poi-card-meta';
      dropsLabel.textContent = `${i18next.t('poi.drops', 'Drops')}:`;
      dropsDiv.appendChild(dropsLabel);
      const dropsRow = document.createElement('div');
      dropsRow.className = 'poi-card-slots';
      for (const s of stoneDrops) {
        const box = document.createElement('div');
        box.className = 'poi-loot-chip';
        const img = document.createElement('img');
        img.style.cssText = 'width:20px;height:20px;image-rendering:pixelated;object-fit:contain';
        getPOISpriteFirstFrame({ type: 'item', item: s.item }).then(u => {
          if (u) img.src = u;
        });
        box.appendChild(img);
        const label = document.createElement('span');
        label.style.cssText = 'font-size:0.8em;color:var(--text-muted)';
        const t = gameTranslator.translateItem(s.nameKey);
        label.textContent = t !== s.nameKey ? t : s.name;
        box.appendChild(label);
        dropsRow.appendChild(box);
      }
      dropsDiv.appendChild(dropsRow);
      tooltipEl.appendChild(dropsDiv);
    }
  } else if (poi.type === 'spell') {
    const header = document.createElement('div');
    header.className = 'poi-card-header';
    const spriteImg = document.createElement('img');
    spriteImg.style.cssText = 'width:28px;height:28px;image-rendering:pixelated;display:block';
    getPOISpriteFirstFrame({ type: 'spell', item: poi.item }).then(url => {
      if (url) spriteImg.src = url;
    });
    header.appendChild(spriteImg);
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:var(--text);font-size:var(--panel-heading-size)';
    title.textContent = gameTranslator.translateSpell(getSpellName(poi.item || '')) || 'Spell';
    header.appendChild(wrapWithWikiLink(title, poi));
    tooltipEl.appendChild(header);
    if (poi.item) {
      tooltipEl.appendChild(buildExtendedSection('spell', String(poi.item)));
    }
  } else if (
    (poi.type === 'entity' && (poi as any).entity) ||
    [
      'alchemist_boss',
      'boss_wizard',
      'boss_meat',
      'islandspirit',
      'boss_sky',
      'boss_robot',
      'boss_centipede',
      'triangle_boss',
      'pyramid_boss',
      'dragon',
      'boss_ghost',
      'friend',
      'boss_pit',
      'boss_fish',
      'tiny',
    ].includes(poi.type || '')
  ) {
    const isSpecialEntity = poi.type !== 'entity';
    const header = document.createElement('div');
    header.className = 'poi-card-header';
    const spriteImg = document.createElement('img');
    spriteImg.style.cssText = 'width:38px;height:38px;image-rendering:pixelated;object-fit:contain';
    getPOISpriteFirstFrame(poi as any).then(url => {
      if (url) spriteImg.src = url;
    });
    header.appendChild(spriteImg);
    const titleCol = document.createElement('div');
    titleCol.className = 'poi-card-titles';
    const rawName = String((poi as any).entity || poi.type);
    let entityId = canonicalEntityId(rawName);

    // Map telescope boss types to actual CREATURE_DATA IDs
    const bossMap: Record<string, string> = {
      alchemist_boss: 'boss_alchemist',
      pyramid_boss: 'boss_limbs',
      dragon: 'boss_dragon',
      triangle_boss: 'boss_gate',
      boss_pit: 'boss_pit',
      boss_fish: 'fish_giga',
      tiny: 'maggot_tiny',
    };
    if (bossMap[entityId]) entityId = bossMap[entityId];

    const translationKey = `animal_${entityId}`;
    const translated = gameTranslator.translateItem(translationKey);
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:var(--text);font-size:var(--panel-heading-size)';
    // Title: pulled straight from the locale JSONs via gameTranslator. The
    // animal_<id> entries are baked into src/locales/*/translation.json by
    // build_scripts/bake-creature-translations.cjs at build time. Falls back
    // to creature.name (Finnish) only when the JSON has no entry.
    const creature = CREATURE_DATA[entityId];
    const baseName =
      (translated !== translationKey ? translated : null) ||
      creature?.name ||
      (isSpecialEntity ? null : (poi as any).name) ||
      rawName.replace(/_/g, ' ');
    title.textContent = baseName;
    titleCol.appendChild(wrapWithWikiLink(title, poi));
    if (poi.locationSource === 'static-nightmare') {
      const reference = document.createElement('a');
      reference.className = 'small text-body-secondary';
      reference.href = `https://noitamap.com/?map=nightmare-main-branch&x=${poi.x}&y=${poi.y}&zoom=917`;
      reference.target = '_blank'; reference.rel = 'noopener noreferrer';
      reference.textContent = i18next.t('poi.staticNightmareReference', 'Reference position from the static Nightmare map');
      titleCol.append(reference);
    }
    // Subtitle shows alternate names so players can cross-reference. Matches
    // the search-results UX: in non-English locales we surface the official
    // Finnish name; the English alias is always shown when it differs.
    if (creature) {
      const currentLang = i18next.language || 'en';
      const parts: string[] = [];
      if (currentLang !== 'en' && creature.name && creature.name !== baseName) {
        parts.push(`"${creature.name}"`);
      }
      if (creature.alias && creature.alias !== baseName) {
        parts.push(`"${creature.alias}"`);
      }
      if (parts.length > 0) {
        const aliasDiv = document.createElement('div');
        aliasDiv.style.cssText = 'color:#999;font-size:var(--control-font-size);font-style:italic';
        aliasDiv.textContent = parts.join(', ');
        titleCol.appendChild(aliasDiv);
      }
    }

    header.appendChild(titleCol);
    tooltipEl.appendChild(header);

    // Horde marker (free) — full creature stats are in the pro extended section.
    if ((poi as any).isHorde && creature?.category) {
      const catDiv = document.createElement('div');
      catDiv.className = 'poi-card-meta';
      catDiv.textContent = `${i18next.t('poi.horde', 'Horde')}: ${creature.category}`;
      tooltipEl.appendChild(catDiv);
    }

    // Spawner cards put their free offspring row before the paid section.
    if (!getPOISpawnDetails(poi)) tooltipEl.appendChild(buildExtendedSection('creature', entityId));

    if (poi.biome) {
      const biomeDiv = document.createElement('div');
      biomeDiv.className = 'poi-card-biome';
      const biomeKey = String(poi.biome).startsWith('biome_') ? String(poi.biome) : `biome_${poi.biome}`;
      const biomeLabel = i18next.t(`gameContent.biomes.${biomeKey}`, {
        defaultValue: gameTranslator.translateContent('biomes', String(poi.biome)),
      });
      biomeDiv.textContent = `${i18next.t('poi.biome', 'Biome')}: ${biomeLabel}`;
      tooltipEl.appendChild(biomeDiv);
    }
  } else {
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;font-size:1.25em';
    // Synthesized pillar place cards (Mountain Altar, The Tower, ...) carry
    // their display name directly (labelKey wins so the click-only marker's
    // baked name still translates); everything else derives from type.
    if (poi.type === 'shop' || poi.type === 'eye_message') {
      title.textContent = getPOIDisplayName(poi);
    } else if (poi.type === 'pillar_place') {
      const pp = poi as any;
      // labelNameKey (common.csv) / labelKey (locale) win over the baked name so
      // the click-only marker's place name still localizes. See PILLAR_PLACES.
      title.textContent =
        pp.labelNameKey || pp.labelKey
          ? resolvePillarLinkLabel(
              pp,
              k => gameTranslator.translateItem(k),
              k => gameTranslator.translateMaterial(k),
              (k, dv) => String(i18next.t(k, dv))
            )
          : String(pp.name || 'Unknown');
    } else {
      const label = poi.type || 'Unknown';
      title.textContent = gameTranslator.translateItem(label).replace(/_/g, ' ');
    }
    const placeIcon = particleIcon(poi as ParticleIconPOI, getActiveSunUnlocks());
    if (placeIcon) {
      const header = document.createElement('div');
      header.className = 'poi-card-header';
      const image = document.createElement('img'); image.src = placeIcon; image.alt = '';
      image.width = image.height = 38;
      image.style.cssText = 'object-fit:contain;flex:none';
      title.style.marginBottom = '0';
      header.append(image, wrapWithWikiLink(title, poi)); tooltipEl.append(header);
    } else tooltipEl.appendChild(wrapWithWikiLink(title, poi));
    if (poi.type === 'eye_message') {
      const image = eyeCanvas(poi.code, title.textContent || '');
      if (image) {
        image.style.maxWidth = '100%';
        image.style.background = '#eee';
        tooltipEl.appendChild(image);
      }
    }
    if (poi.item) {
      const itemDiv = document.createElement('div');
      itemDiv.style.cssText = 'color:var(--text-muted);font-size:var(--panel-heading-size)';
      itemDiv.textContent = gameTranslator.translateItem(poi.item).replace(/_/g, ' ');
      tooltipEl.appendChild(itemDiv);
    }
  }

  const spawnDetails = getPOISpawnDetails(poi);
  if (spawnDetails) {
    const spawnsDiv = document.createElement('div');
    spawnsDiv.className = 'poi-spawn-section';
    const heading = document.createElement('div');
    heading.className = 'poi-spawn-heading';
    heading.textContent = `${spawnDetails.heading}:`;
    spawnsDiv.appendChild(heading);
    const entries = spawnDetails.outcomes.map(([entity, count]) => {
      const key = `enemy:${entity}`;
      return { key, count, name: getPOIDisplayName({ type: 'entity', entity }), size: getSpriteNativeSize(key) };
    });
    // All current offspring fit 48px. A larger future sprite expands every
    // slot together, preserving native pixels instead of clipping/shrinking it.
    const iconSize = Math.max(48, ...entries.map(({ size }) => size ? Math.max(size.w, size.h) : 0));
    const list = document.createElement('ul');
    list.className = 'poi-spawn-list';
    list.setAttribute('role', 'list');
    list.style.setProperty('--poi-spawn-icon-size', `${iconSize}px`);
    for (const { key, count, name, size } of entries) {
      const outcome = document.createElement('li');
      if (list.childElementCount && spawnDetails.separator) {
        const separator = document.createElement('div');
        separator.className = 'poi-spawn-separator';
        separator.textContent = spawnDetails.separator;
        outcome.appendChild(separator);
      }
      const row = document.createElement('div');
      row.className = 'poi-spawn-row';
      const icon = document.createElement('span');
      icon.className = 'poi-spawn-icon';
      icon.setAttribute('aria-hidden', 'true');
      const canvas = size && drawSpriteToCanvas(key, size.w, size.h);
      if (canvas && size) {
        // Keep the canvas at native resolution and let its pixelated CSS
        // enlarge by a whole number, capped at 3x for tiny creatures.
        const scale = Math.min(3, Math.floor(iconSize / Math.max(size.w, size.h)));
        canvas.style.width = `${size.w * scale}px`;
        canvas.style.height = `${size.h * scale}px`;
        canvas.title = name;
        icon.appendChild(canvas);
      }
      const amount = document.createElement('span');
      amount.className = 'poi-spawn-count';
      amount.textContent = `${count}× `;
      const label = document.createElement('span');
      label.className = 'poi-spawn-name';
      label.textContent = name;
      row.append(icon, amount, label);
      outcome.appendChild(row);
      list.appendChild(outcome);
    }
    spawnsDiv.appendChild(list);
    if (spawnDetails.relationship) {
      const relationship = document.createElement('div');
      relationship.className = 'poi-spawn-relationship';
      relationship.textContent = spawnDetails.relationship;
      spawnsDiv.appendChild(relationship);
    }
    if (spawnDetails.outcomes.length) tooltipEl.appendChild(spawnsDiv);
    tooltipEl.appendChild(poi.type === 'entity'
      ? buildExtendedSection('creature', canonicalEntityId(poi.entity))
      : buildExtendedSection('spawner', poi.item!));
  }

  // Container contents — show items inside chests/shops/bosses
  if (CONTAINER_TYPES.has(poi.type) && poi.items && Array.isArray(poi.items) && poi.items.some((i: any) => !i.ignore)) {
    const contDiv = document.createElement('div');
    contDiv.className = 'poi-card-section';
    const contLabel = document.createElement('div');
    contLabel.className = 'poi-card-meta';
    const isBossDrop = [
      'triangle_boss',
      'alchemist_boss',
      'pyramid_boss',
      'dragon',
      'boss_wizard',
      'boss_ghost',
      'boss_sky',
      'islandspirit',
      'boss_centipede',
      'boss_robot',
      'boss_meat',
      'friend',
      'boss_pit',
      'boss_fish',
      'tiny',
    ].includes(poi.type || '');
    contLabel.textContent = isBossDrop
      ? `${i18next.t('poi.drops', 'Drops')}:`
      : `${i18next.t('poi.contains', 'Contains')}:`;
    contDiv.appendChild(contLabel);
    const contRow = document.createElement('div');
    contRow.className = 'poi-card-slots';
    // Render a content sprite at an integer multiple of its native size so
    // nearest-neighbour scaling stays perfectly sharp (sprites have varied
    // native sizes; spell cards are 20px, items/wands differ).
    const scaledSprite = (key: string | string[], mult = 2): HTMLCanvasElement | null => {
      const n = getSpriteNativeSize(key);
      if (!n) return null;
      const c = drawSpriteToCanvas(key, n.w, n.h);
      if (!c) return null;
      c.style.width = `${n.w * mult}px`;
      c.style.height = `${n.h * mult}px`;
      return c;
    };
    // Chest generation dedups identical contents and stores the tally in
    // `count` (see chest_generation.js). Surface it as an "xN" badge so a chest
    // holding e.g. 39 flasks reads correctly instead of showing a single item.
    const countBadge = (ci: any): HTMLElement | null => {
      const n = Number(ci.count);
      if (!Number.isFinite(n) || n <= 1) return null;
      const b = document.createElement('span');
      b.style.cssText = 'font-size:0.8em;color:#fff;font-weight:bold;margin-left:0.15em';
      b.textContent = `x${n}`;
      return b;
    };
    for (const ci of poi.items) {
      if (ci.ignore) continue;
      const ciKey = getSpriteKey(ci, getAtlas() || undefined);
      const ciName = ci.name || ci.item || ci.type || '';
      const translatedName = ci.nameKey
        ? (() => {
            const t = gameTranslator.translateItem(String(ci.nameKey));
            return t !== ci.nameKey ? t : ci.name || ciName;
          })()
        : ci.item === 'spell' && ci.spell
          ? gameTranslator.translateSpell(getSpellName(String(ci.spell)))
          : ci.item === 'perk' && ci.perk
            ? (() => {
                const k = perkNameKey(ci.perk);
                const t = gameTranslator.translateItem(k);
                return t !== k ? t : ci.name || ciName;
              })()
            : gameTranslator.translateItem(ciName);

      // Wands: show sprite (rotated) + spell icons (padded to wand capacity).
      // Everything rendered at 2x native for crisp, integer-scaled pixels —
      // matching the regular wand POI card.
      if (ci.type === 'wand') {
        const wandBox = document.createElement('div');
        wandBox.className = 'poi-loot-chip poi-loot-wand';
        if (ciKey) {
          const n = getSpriteNativeSize(ciKey);
          // 3x so the (thin) wand reads at roughly spell-cell height and isn't
          // dwarfed by the 2x spell squares — still an integer (sharp) scale.
          const canvas = scaledSprite(ciKey, 3);
          if (canvas && n) {
            canvas.style.transform = 'rotate(90deg)';
            canvas.title = ci.name || 'Wand';
            // Rotated 90deg: the layout box must use the SWAPPED dimensions or
            // the wide visual overflows its tall box and clips.
            const wrap = document.createElement('div');
            wrap.style.cssText = `flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:${n.h * 3}px;height:${n.w * 3}px`;
            wrap.appendChild(canvas);
            wandBox.appendChild(wrap);
          }
        }
        // Pad to deck_capacity so the row matches the wand's actual slot count.
        // Always casts first, then regular spells, then null placeholders up to capacity.
        const acList: any[] = ci.always_casts || [];
        const cardList: any[] = ci.cards || [];
        const capRaw = (ci as any).deck_capacity ?? (ci as any).capacity ?? null;
        const cap = capRaw != null ? Math.max(0, Math.floor(Number(capRaw))) : cardList.length;
        const slots: Array<{ id: string | null; isAC: boolean }> = [];
        for (const sp of acList) slots.push({ id: typeof sp === 'string' ? sp : (sp?.id ?? sp ?? null), isAC: true });
        for (let i = 0; i < cap; i++) {
          const sp = cardList[i];
          slots.push({ id: sp ? (typeof sp === 'string' ? sp : (sp?.id ?? sp)) : null, isAC: false });
        }
        const slotsGrid = document.createElement('div');
        slotsGrid.className = 'poi-card-slots poi-wand-deck';
        for (const slot of slots) {
          const cell = document.createElement('div');
          cell.style.cssText = `width:44px;height:44px;display:flex;align-items:center;justify-content:center;background:var(--surface-1);border:0.065em solid ${slot.isAC ? '#c8a2ff' : 'var(--border)'};border-radius:0.15em;box-sizing:border-box`;
          if (slot.id) {
            const spellCanvas = scaledSprite(resolveSpellKey(String(slot.id)));
            if (spellCanvas) {
              spellCanvas.title = gameTranslator.translateSpell(getSpellName(String(slot.id)));
              cell.appendChild(spellCanvas);
            }
          }
          slotsGrid.appendChild(cell);
        }
        wandBox.appendChild(slotsGrid);

        {
          const cb = countBadge(ci);
          if (cb) wandBox.appendChild(cb);
        }
        contRow.appendChild(wandBox);
        continue;
      }

      // Gold: show sprite + amount
      if (ci.item === 'gold' || ci.item === 'goldnugget') {
        const goldBox = document.createElement('div');
        goldBox.className = 'poi-loot-chip';
        // The chest's amount is an aggregate. This is the game's inventory
        // glyph trimmed to its six visible pixels on each axis.
        const canvas = scaledSprite('item:goldnugget_icon');
        if (canvas) goldBox.appendChild(canvas);
        const label = document.createElement('span');
        label.style.cssText = 'font-size:0.8em;color:var(--warning-fg)';
        label.textContent = ci.amount ? `$${ci.amount}` : i18next.t('poi.gold', 'Gold');
        goldBox.appendChild(label);
        {
          const cb = countBadge(ci);
          if (cb) goldBox.appendChild(cb);
        }
        contRow.appendChild(goldBox);
        continue;
      }

      // Hearts: show sprite + HP label
      if (ci.item === 'heart' || ci.item === 'heart_bigger' || ci.item === 'full_heal') {
        const heartBox = document.createElement('div');
        heartBox.className = 'poi-loot-chip';
        if (ciKey) {
          const canvas = scaledSprite(ciKey);
          if (canvas) heartBox.appendChild(canvas);
        }
        const label = document.createElement('span');
        label.style.cssText = 'font-size:0.8em;color:#ff6b6b';
        // Honour an explicit name override (e.g. boss-specific "Full regen
        // (On first kill)") before falling back to the generic HP label.
        if (ci.name) label.textContent = ci.name;
        else if (ci.item === 'heart') label.textContent = i18next.t('poi.heartShort', '+25 HP');
        else if (ci.item === 'heart_bigger') label.textContent = i18next.t('poi.heartBiggerShort', '+50 HP');
        else label.textContent = i18next.t('poi.fullHeal', 'Full Heal');
        heartBox.appendChild(label);
        {
          const cb = countBadge(ci);
          if (cb) heartBox.appendChild(cb);
        }
        contRow.appendChild(heartBox);
        continue;
      }

      // Default: sprite + text label (with material for flasks/potions)
      let displayName = translatedName;
      // Essences carry `material` only to resolve their sprite/translation —
      // their name is already complete ("Essence of Earth"), so skip the
      // ": <material>" suffix that flasks/pouches use.
      if (ci.material && ci.item === 'essence') {
        const key = `item_essence_${ci.material}`;
        const t = gameTranslator.translateItem(key);
        displayName = t !== key ? t : ci.name || translatedName;
      } else if (ci.material) {
        const matName = gameTranslator.translateMaterial(ci.material);
        displayName = `${translatedName}: ${matName}`;
      }
      if (ciKey) {
        const itemBox = document.createElement('div');
        itemBox.className = 'poi-loot-chip';
        const canvas = scaledSprite(ciKey);
        if (canvas) itemBox.appendChild(canvas);
        const textSpan = document.createElement('span');
        textSpan.style.cssText = 'font-size:0.8em;color:var(--text-muted)';
        textSpan.textContent = displayName;
        itemBox.appendChild(textSpan);
        {
          const cb = countBadge(ci);
          if (cb) itemBox.appendChild(cb);
        }
        contRow.appendChild(itemBox);
        continue;
      }
      const span = document.createElement('span');
      span.style.cssText =
        'font-size:0.8em;color:var(--text-muted);background:var(--surface-2);border-radius:0.15em;padding:0.065em 0.3em;border:0.065em solid var(--border-strong)';
      span.textContent = displayName;
      contRow.appendChild(span);
      {
        const cb = countBadge(ci);
        if (cb) contRow.appendChild(cb);
      }
    }
    contDiv.appendChild(contRow);
    tooltipEl.appendChild(contDiv);
  }

  // Dark chest: first-open also unlocks the Copy Trail spell.
  if (poi.type === 'chest' && (poi as any).chestVariant === 'dark') {
    const unlockDiv = document.createElement('div');
    unlockDiv.style.cssText = 'display:flex;align-items:center;gap:0.3em;color:var(--text-muted);font-size:1em';
    const lbl = document.createElement('span');
    lbl.textContent = i18next.t('poi.unlocks', 'Unlocks') + ':';
    unlockDiv.appendChild(lbl);
    const c = drawSpriteToCanvas('spell:larpa_chaos_2', 16, 16);
    if (c) {
      c.style.width = '32px';
      c.style.height = '32px';
      unlockDiv.appendChild(c);
    }
    const nm = document.createElement('span');
    nm.style.cssText = 'color:var(--text-muted)';
    nm.textContent = gameTranslator.translateSpell(getSpellName('LARPA_CHAOS_2'));
    unlockDiv.appendChild(nm);
    tooltipEl.appendChild(unlockDiv);
  }

  // Footer: position info
  const footer = document.createElement('div');
  footer.className = 'poi-card-footer';
  footer.textContent = `${i18next.t('poi.pw', 'PW')} ${item.pw} (${Math.round(item.poi.x)}, ${Math.round(item.poi.y)})`;
  if (usesDustAnimation(poi)) {
    footer.classList.add('dust-credit-footer');
    footer.appendChild(createDustAttribution());
  }
  tooltipEl.appendChild(footer);

  mountMarkerCard(tooltipEl, viewer, anchor, request, topBar);
}

function removeMarkerTooltip(): void {
  discardMarkerCard();
  clearTargetPoiId();
}

/** Close visible and pending cards; report navigation leaves independently opened map cards alone. */
export function closePOICard(options?: { reportOnly?: boolean }): void { poiCards.close(options); }
function hideMarkerTooltip(): void { closePOICard(); }
export function guardPOICardContext(): () => boolean { return poiCards.guard(); }

/** Invalidate outgoing map data before asynchronous seed or map replacement starts. */
export function resetPOICardContext(viewer: any): void {
  closePOICard();
  viewer.cancelNavigation?.();
  // A redundant request can return the current generation without rerendering.
  // Keep its data inert until that exact seed is explicitly declared ready again.
  if (globalMarkerData) suspendedMarkerContext = {
    seed: getCurrentDynamicSeed(), data: globalMarkerData, orbs: activeOrbTargets,
  };
  activeMarkerData = globalMarkerData = null;
  activeOrbTargets = [];
  if (canvasClickHandler) viewer.removeHandler('canvas-click', canvasClickHandler);
  canvasClickHandler = null;
  viewer.removeHandler('canvas-drag', hideMarkerTooltip);
  canvasMoveCleanup?.();
  canvasMoveCleanup = null;
}

export function restorePOICardContext(viewer: any): void {
  const context = suspendedMarkerContext;
  if (globalMarkerData || !context || context.seed !== getCurrentDynamicSeed()) return;
  activeMarkerData = context.data;
  activeOrbTargets = context.orbs;
  installClickHandler(viewer.viewer ?? viewer, context.data);
}

// ESC closes any open POI card, regardless of focus/state. Installed once at
// module load (capture phase so it wins over other handlers).
let _escHandlerInstalled = false;
function installEscToCloseCard(): void {
  if (_escHandlerInstalled || typeof document === 'undefined') return;
  _escHandlerInstalled = true;
  document.addEventListener(
    'keydown',
    e => { poiCards.handleEscape(e); },
    { capture: true }
  );
}
installEscToCloseCard();

let canvasMoveCleanup: (() => void) | null = null;
let globalMarkerData: MarkerIndex | null = null;
let suspendedMarkerContext: { seed: number | null; data: MarkerIndex; orbs: OrbClickTarget[] } | null = null;

// When a pillar segment's forward link flies to a POI, remember which segment
// flag it came from so that POI's reverse "Pillar" button can lead back to the
// SAME pillar (some entities — Toveri, Kolmisilmä — belong to two pillars).
// Keyed by destination POI id; consumed once when that card opens.
// Last pillar segment each POI was reached FROM via a card link. The POI's
// "Pillar" button leads back there — some places serve several segments (the
// Dark Moon is the destination of Blood Moon, Dark Gourd Moon AND As Above So
// Below (Dark)), so a plain identity association would always pick one
// arbitrary segment. Persists for the session (NOT consumed on first render),
// so closing the card and re-clicking the spot still returns to the segment
// the user actually came from; POIs never reached via a link fall back to the
// default association.
const pillarOriginByPoi = new Map<string, string>();

/**
 * Install a canvas-click handler on the viewer to detect marker clicks,
 * and a mousemove handler to show pointer cursor when hovering over markers.
 */
function installClickHandler(viewer: OSDViewer, data: MarkerIndex): void {
  suspendedMarkerContext = null;
  globalMarkerData = data;

  // Keep small targets easy to tap at overview zoom. At detail zoom the
  // old 20-world-pixel halo could reach right through an adjacent platform.
  function creaturePadding(touch: boolean) {
    const pixels = viewer.viewport.getContainerSize().x * viewer.viewport.getZoom(true);
    return pixels > 0 ? Math.min(20, (touch ? 18 : 5) / pixels) : 20;
  }

  // Remove previous handlers
  if (canvasClickHandler) {
    viewer.removeHandler('canvas-click', canvasClickHandler);
    canvasClickHandler = null;
  }
  if (canvasMoveCleanup) {
    canvasMoveCleanup();
    canvasMoveCleanup = null;
  }

  function findNearestMarker(event: any): MarkerItem | null {
    const viewportPoint = viewer.viewport.pointFromPixel(event.position);
    const vpX = viewportPoint.x;
    const vpY = viewportPoint.y;
    const localX = vpX - data.originX;
    const localY = vpY - data.originY;

    const searchRadius = 20;
    const results = data.index.search(
      localX - searchRadius,
      localY - searchRadius,
      localX + searchRadius,
      localY + searchRadius
    );
    if (results.length === 0) return null;

    let nearest: MarkerItem | null = null;
    const padding = creaturePadding((event.pointerType ?? event.originalEvent?.pointerType) === 'touch');
    let bestDist = Infinity;
    for (const idx of results) {
      const item = data.table ? data.table.at(idx) : data.items[idx];
      if (!item || !touchesMarker(item, data.atlas, vpX, vpY, padding)) continue;
      const dx = item.osdX - vpX;
      // The pickup rests at the bottom of its card. Compare the visible
      // centres so the top edge of a lower card cannot select the row above.
      const card = item.poi.templeSpellSpawn && typeof item.spriteKey === 'string' ? data.atlas[item.spriteKey] : undefined;
      const dy = item.osdY + (card?.oy !== undefined ? item.h / 2 - card.oy : 0) - vpY;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        nearest = item;
      }
    }
    return nearest;
  }

  canvasClickHandler = (event: any) => {
    // Leave the event untouched so the drawing tool (or temporary pan) handles it.
    if (!canOpenPOIFromCanvas(event)) return;
    const item = findNearestMarker(event);
    if (item) {
      event.preventDefaultAction = true;
      showMarkerTooltip(item, viewer);
      return;
    }

    // Check orb overlays
    if (activeOrbTargets.length > 0) {
      const viewportPoint = viewer.viewport.pointFromPixel(event.position);
      const vpX = viewportPoint.x;
      const vpY = viewportPoint.y;
      let bestOrb: OrbClickTarget | null = null;
      let bestDist = Infinity;
      for (const ot of activeOrbTargets) {
        const dx = ot.osdX - vpX;
        const dy = ot.osdY - vpY;
        const dist = dx * dx + dy * dy;
        if (dist < bestDist) {
          bestDist = dist;
          bestOrb = ot;
        }
      }
      // Only match if within ~15 world units (orb icons are 20x25)
      if (bestOrb && bestDist < 15 * 15) {
        event.preventDefaultAction = true;
        showOrbTooltip(bestOrb.orb, bestOrb.iconUrl, viewer, { x: bestOrb.osdX, y: bestOrb.osdY });
        return;
      }
    }

    hideMarkerTooltip();
  };

  // Native mousemove on OSD canvas for pointer cursor (OSD has no 'canvas-move' event)
  const osdCanvas = viewer.canvas as HTMLElement;
  const onMouseMove = (e: MouseEvent) => {
    if (drawingOwnsMapPointer()) {
      osdCanvas.classList.remove('poi-hover');
      hideMarkerTooltip();
      return;
    }
    const rect = osdCanvas.getBoundingClientRect();
    const pixelX = e.clientX - rect.left;
    const pixelY = e.clientY - rect.top;
    const pixelPoint = new (OpenSeadragon as any).Point(pixelX, pixelY);
    const viewportPoint = viewer.viewport.pointFromPixel(pixelPoint);

    const vpX = viewportPoint.x;
    const vpY = viewportPoint.y;
    const localX = vpX - data.originX;
    const localY = vpY - data.originY;

    const searchRadius = 20;
    const results = data.index.search(
      localX - searchRadius,
      localY - searchRadius,
      localX + searchRadius,
      localY + searchRadius
    );
    const padding = creaturePadding(false);
    osdCanvas.classList.toggle('poi-hover', results.some(idx => {
      const item = data.table ? data.table.at(idx) : data.items[idx];
      return !!item && touchesMarker(item, data.atlas, vpX, vpY, padding);
    }));
  };
  osdCanvas.addEventListener('mousemove', onMouseMove);
  const closeForDrawing = () => {
    if (drawingOwnsMapPointer()) {
      osdCanvas.classList.remove('poi-hover');
      hideMarkerTooltip();
    }
  };
  const removeOwnershipListener = onDrawingMapOwnershipChange(closeForDrawing);
  // Opening the menu dismisses the current card once so its drop hint is
  // unobstructed. Empty menus still allow subsequent POI clicks.
  const removeIntentListener = onProSidebarIntent(sidebar => { if (sidebar === 'drawing') hideMarkerTooltip(); });
  canvasMoveCleanup = () => {
    osdCanvas.removeEventListener('mousemove', onMouseMove);
    osdCanvas.classList.remove('poi-hover');
    removeIntentListener();
    removeOwnershipListener();
  };

  viewer.addHandler('canvas-click', canvasClickHandler);
  viewer.removeHandler('canvas-drag', hideMarkerTooltip);
  viewer.addHandler('canvas-drag', hideMarkerTooltip);
}

interface MarkerNavigationOptions {
  sidebarRightPx?: number;
  fallbackX?: number;
  fallbackY?: number;
  owner?: POICardOwner;
  reportReturn?: { label: string; onClose(): void };
}

export function openTooltipForPOI(
  poiId: string,
  viewer: any,
  opts?: MarkerNavigationOptions & { fallbackPoi?: any; sharedLink?: boolean }
): void {
  if (!poiId || poiId === 'undefined' || poiId === 'null') { opts?.reportReturn?.onClose(); return; }

  // Only incoming URLs can refer to a pre-correction array position.
  let item = globalMarkerData && opts?.sharedLink
    ? sharedMarker(globalMarkerData, poiId)
    : globalMarkerData?.items.find(i => i.poi.id === poiId);

  // If markerData hasn't indexed this POI yet (e.g. search fired before the
  // marker layer rebuilt for the current variant), synthesise an item from
  // the caller-supplied fallback so the tooltip still opens.
  if (!item && opts?.fallbackPoi) {
    const fp = opts.fallbackPoi;
    const atlas = getAtlas();
    const keyRaw = atlas ? getSpriteKey(fp, atlas) : null;
    const rootKey = Array.isArray(keyRaw) ? keyRaw[0] : (keyRaw ?? '');
    const entry = atlas && rootKey ? atlas[rootKey] : null;
    item = {
      poi: fp,
      pw: fp.pw ?? 0,
      spriteKey: keyRaw ?? '',
      osdX: fp.x,
      osdY: fp.y,
      w: entry?.w ?? 16,
      h: entry?.h ?? 16,
    };
  }

  navigateToMarker(item, viewer, opts);
}

/** Release the source card before moving the camera, including coordinate-only trips. */
function navigateToMarker(item: MarkerItem | undefined, viewer: any, opts?: MarkerNavigationOptions): void {
  if (drawingOwnsMapPointer() || isDropOverlayActive()) { opts?.reportReturn?.onClose(); return; }
  const returnAction = opts?.reportReturn;
  const request = poiCards.begin(opts?.owner ?? poiCards.owner ?? 'map', returnAction ? () => {
    if (reportCardReturn === returnAction) reportCardReturn = undefined;
    returnAction.onClose();
  } : undefined);
  if (returnAction) reportCardReturn = returnAction;

  // Decide where to pan to. Prefer the marker's exact position; otherwise use
  // the caller-supplied fallback world coords (so the cinematic pan still
  // fires even when markerData hasn't indexed this POI — e.g. perf-mode
  // hides creatures from the marker layer but the seed report still lists
  // them).
  const baseX = item ? item.osdX : opts?.fallbackX;
  const baseY = item ? item.osdY : opts?.fallbackY;
  if (!Number.isFinite(baseX) || !Number.isFinite(baseY)) { poiCards.close(); return; }
  const pt = new (OpenSeadragon as any).Point(baseX, baseY);

  // The same report can be a right sidebar or a bottom sheet. Its actual
  // overlap determines both offsets; a zero right-width is not a full-width
  // sidebar. Retain the caller's legacy width only when no panel is measurable.
  const srEl = document.querySelector<HTMLElement>('#seed-report-v3.open, #seed-report-sidebar.open');
  const canvas = viewer.canvas as HTMLElement | undefined;
  const offsets = poiNavigationOffsets(canvas?.clientWidth ?? 0, canvas?.clientHeight ?? 0,
    srEl?.getBoundingClientRect(), canvas?.getBoundingClientRect(), opts?.sidebarRightPx);

  // Use the AppOSD wrapper's cinematic panToTarget when available — it draws
  // the SVG trail/arrow + pulse marker, matching the behaviour the search
  // results use. Falls back to viewport.panTo on plain OpenSeadragon viewers.
  const usePanToTarget = typeof viewer.panToTarget === 'function';
  let panPromise: Promise<boolean | void> | null = null;
  if (usePanToTarget) {
    panPromise = viewer.panToTarget(pt.x, pt.y, { ...offsets, reportHighlight: opts?.owner === 'report' });
  } else {
    // Plain OSD viewer: use the same rendered transform as the report markers.
    let panTarget = pt;
    if (offsets.offsetXPx || offsets.offsetYPx) {
      const matrix = readCameraMatrix((x, y) => viewer.viewport.pixelFromPoint(new (OpenSeadragon as any).Point(x, y), true),
        canvas?.clientWidth ?? 0, viewer.viewport.getFlip?.() ?? false);
      const shift = cameraPixelDelta(matrix, offsets.offsetXPx, offsets.offsetYPx);
      if (shift) panTarget = new (OpenSeadragon as any).Point(pt.x + shift.x, pt.y + shift.y);
    }
    viewer.viewport.panTo(panTarget, true);
  }

  // No item -> no tooltip card, just the cinematic pan. Useful for seed-report
  // rows whose POI was excluded from the marker layer (perf-mode creatures,
  // etc.) but still has world coords.
  if (!item) {
    request.afterNavigation(panPromise, () => poiCards.close(), () => viewer.cancelNavigation?.());
    return;
  }

  // Show the tooltip AFTER the cinematic pan settles. Prefer awaiting the
  // pan Promise when panToTarget returns one; fall back to a fixed delay
  // for plain viewport.panTo.
  const showTooltipNow = () => {
    if (!request.isCurrent()) return;
    showMarkerTooltip(item, viewer, request);
  };

  request.afterNavigation(panPromise, showTooltipNow, () => viewer.cancelNavigation?.());
}

// ─── Orb Overlays ─────────────────────────────────────────────────────────

function showOrbTooltip(
  orb: { name?: string; text?: string; x: number; y: number },
  iconUrl: string,
  viewer: any,
  anchor: { x: number; y: number },
  request: POICardRequest = poiCards.begin()
): void {
  if (!request.isCurrent() || drawingOwnsMapPointer() || isDropOverlayActive()) return;
  discardMarkerCard();

  tooltipEl = document.createElement('div');
  (tooltipEl as any).__rebuild = () => showOrbTooltip(orb, iconUrl, viewer, anchor, request);
  tooltipEl.className = 'marker-tooltip';
  const header = document.createElement('div');
  header.className = 'poi-card-header';
  const spriteImg = document.createElement('img');
  spriteImg.src = iconUrl;
  spriteImg.style.cssText = 'width:28px;height:36px;image-rendering:pixelated;object-fit:contain';
  header.appendChild(spriteImg);
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:bold;color:var(--warning-fg);font-size:var(--panel-heading-size)';
  title.textContent = orb.name || 'Orb';
  header.appendChild(title);
  tooltipEl.appendChild(header);

  if (orb.text) {
    const desc = document.createElement('div');
    desc.style.cssText = 'color:var(--text-muted);font-size:var(--control-font-size);font-style:italic';
    desc.textContent = orb.text;
    tooltipEl.appendChild(desc);
  }

  const footer = document.createElement('div');
  footer.className = 'poi-card-footer';
  footer.textContent = `(${Math.round(orb.x)}, ${Math.round(orb.y)})`;
  tooltipEl.appendChild(footer);

  mountMarkerCard(tooltipEl, viewer, anchor, request);
}

/**
 * Hardcoded orb data for the dynamic map.
 * Orb positions are fixed game locations (not seed-dependent).
 * Each entry has: name, x, y (world coords), icon path (relative to public/).
 */
import orbsData from '../data/orbs.json';

const ORB_OVERLAY_UNLOCK_KEYS = [
  'sea_lava',
  'crumbling_earth',
  'tentacle',
  'nuke',
  'necromancy',
  'bomb_holy',
  'spiral_shot',
  'cloud_thunder',
  'firework',
  'exploding_deer',
  'material_cement',
];

async function addOrbOverlays(
  viewer: OSDViewer,
  result: GenerationResult,
  generationId: number,
  unlocks: string[] | null,
  isDaily: boolean,
  isCurrent = () => currentGenerationId === generationId,
  preparedIcon?: Promise<string | null>,
): Promise<void> {
  if (!isCurrent()) return;
  // Keep the same cleanup and unlock-switch lifetime as other seed art.
  // Older Daily tiles contain no eye art. The Flatbush index owns clicks.
  if (result.eyes) for (const eye of [...result.eyes.east, ...result.eyes.west]) {
    const image = eyeCanvas(eye.code, eye.name);
    if (!image) continue;
    image.className = 'dynamic-poi poi-eye-message';
    image.style.pointerEvents = 'none';
    viewer.addOverlay({ element: image, location: new OpenSeadragon.Rect(eye.x, eye.y, eye.width, eye.height) });
    dynamicOverlayElements.push(image);
  }
  // Nightmare orb markers use the seed-specific positions from Telescope.
  if (result.gameMode === "nightmare" || result.isNGP) return;

  // Filter orbs for the dynamic map
  const dynamicOrbs = orbsData.filter((orb: any) => orb.maps && orb.maps.includes('dynamic-main-branch'));
  if (dynamicOrbs.length === 0) return;

  // Build unlock set for collected detection
  const unlockSet = !isDaily && unlocks ? new Set(unlocks) : null;

  // Pre-render the empty orb sprite from the atlas (item:orbs/orb)
  let emptyOrbUrl: string | null = null;
  if (unlockSet && ORB_OVERLAY_UNLOCK_KEYS.some(key => unlockSet.has(key))) {
    emptyOrbUrl = await (preparedIcon ?? getPOISpriteFirstFrame({ type: 'item', item: 'orb', collected: true } as any));
  }
  if (!isCurrent()) return;

  activeOrbTargets = [];
  let addedCount = 0;
  for (const orb of dynamicOrbs) {
    if (!isCurrent()) return;

    // Determine if this orb is collected based on unlock state
    let isCollected = false;
    if (unlockSet) {
      const match = orb.icon.match(/orb_(\d+)\.png$/);
      if (match) {
        const orbIdx = parseInt(match[1], 10);
        const key = ORB_OVERLAY_UNLOCK_KEYS[orbIdx];
        if (key && unlockSet.has(key)) isCollected = true;
      }
    }

    // Use empty orb icon (item:orbs/orb) for collected, spell icon for uncollected
    const iconUrl = isCollected && emptyOrbUrl ? emptyOrbUrl : startupIcon(orb.icon);
    if (!iconUrl) continue;

    const x = orb.x;
    const y = orb.y;
    const orbWidth = 20; // World-coordinate width for orb icon
    const orbHeight = 25; // 4:5 aspect ratio matching 40x50px icon

    const el = document.createElement('img');
    el.src = iconUrl;
    el.className = 'dynamic-poi poi-orb';
    el.title = isCollected ? 'Orb (collected)' : orb.name || 'Orb';
    el.style.cssText = 'image-rendering: pixelated; width: 100%; height: 100%; cursor: pointer;';

    // Store position for canvas-click handler detection
    activeOrbTargets.push({ osdX: x, osdY: y, orb, iconUrl });

    viewer.addOverlay({
      element: el,
      location: new (OpenSeadragon as any).Rect(x - orbWidth / 2, y - orbHeight / 2, orbWidth, orbHeight),
    });
    dynamicOverlayElements.push(el);
    addedCount++;
  }
  console.log(`[OSD Bridge] Added ${addedCount} orb overlays (${unlockSet ? 'unlock-aware' : 'all visible'})`);
}

export async function renderGenerationResult(
  viewer: OSDViewer,
  result: GenerationResult,
  unlocks?: string[] | null,
  isDaily?: boolean,
  onFirstPaint?: () => void,
  cacheKey?: string,
  bakedDZIs?: BakedDziPlacement[] | null,
  // When true, dynamic-map already painted the baked DZIs directly the moment
  // the probe resolved (instant load). renderGenerationResult must NOT add
  // them again — doing so triggers a flicker when the second copy paints and
  // confuses the `cleanupOldItems` snapshot that runs after first-paint.
  bakedDZIsAlreadyOnScreen?: boolean,
  // When true, the baked DZIs already carry pixel scenes + POI marker sprites
  // in their pixels. Skip addPixelScenes() and the marker tile source entirely
  // except for the sprite repairs older bakes need. POI clicks use the spatial index built from
  // the prebaked generation.json (installClickHandler below).
  bakedDecorations?: boolean,
  forceApproximateTerrain = false,
  generationStartedAt = performance.now(),
  restoreTerrain = false,
  recentScenes?: ReturnType<typeof restoreRecentSceneBitmaps>,
  freshPages?: import('./generation-page').SharedPOIPages,
  inventory?: Promise<void>,
): Promise<void> {
  const generationId = ++currentGenerationId;
  const markerRequest = beginMarkerRequest(generationId);
  let completeArtwork = () => {};
  const artworkReady = new Promise<void>(resolve => { completeArtwork = resolve; });
  let completeTerrainDraw!: (drawn: boolean) => void;
  const terrainDrawn = new Promise<boolean>(resolve => { completeTerrainDraw = resolve; });
  let terrainPainted = false;
  let terrainViewport: { canPresentTerrain(): boolean } | undefined;
  const canDrawScenes = () => terrainPainted || (currentGenerationId === generationId && terrainViewport?.canPresentTerrain() === true);
  const useInstantTerrain = !bakedDZIs?.length && isInstantTerrainEnabled() && !forceApproximateTerrain &&
    (result.worldSize === 70 || result.isNGP || result.gameMode === 'nightmare');
  let fallbackRender: Promise<void> | undefined;
  clearLiquidWobble();
  clearPortalAnimations();
  // Only the main world owns the two quest sites. Older bakes already
  // contain their Moons and remain viewable until their next bake.
  const neutralMoons = !bakedDZIs?.length || bakedDZIs.some(region => region.pw === 0 && region.neutralMoons);
  const previews = neutralMoons ? prepareVisibleSuns(viewer, result, getActiveSunUnlocks()) : undefined;
  clearInstantTerrain();
  clearTerrainPngEncoders();
  (window as any).__osdViewer = viewer;

  // Snapshot old dynamic items (tiled images + HTML overlays) BEFORE adding
  // new content. We'll remove them AFTER new content is fully in place,
  // so there's never a visible gap where biome backgrounds disappear.
  const keepBiomeBackgrounds = (!bakedDZIs || bakedDZIs.length === 0) && !isGLTerrainEnabled();
  const oldWorldItems: any[] = [];
  try {
    const world = viewer.world;
    for (let i = 0; i < world.getItemCount(); i++) {
      const item = world.getItemAt(i);
      // Same base-layer test as clearDynamicOverlays. Routed through
      // isDynamicSeedItem so in-flight baked DZIs whose async success callback
      // hasn't yet tagged source.__bakedDzi are still captured for cleanup.
      if (item && isDynamicSeedItem(item) && !(keepBiomeBackgrounds && item.source?.__biomeBg)) {
        oldWorldItems.push(item);
      }
    }
  } catch {}
  const oldOverlayEls = [...dynamicOverlayElements];
  dynamicOverlayElements = [];
  const oldBlobUrls = [...dynamicBlobUrls];
  dynamicBlobUrls = [];
  dynamicTiledImages.clear();
  activeOrbTargets = [];

  // Prepare the world-wide hit targets alongside terrain in their own worker.
  // Local fallback stays behind the first terrain frame.
  const prepareMarkers = async () => {
    try {
      if (inventory) {
        await inventory;
        markerRequest.signal.throwIfAborted();
      }
      const fresh = useInstantTerrain && !restoreTerrain && !bakedDZIs?.length && !!result.tileLayers.length;
      let value: MarkerIndex, visible: MarkerData;
      if (bakedDecorations) {
        value = await buildMarkerIndex(result, markerRequest.signal, true);
        markerRequest.signal.throwIfAborted();
        const repairs = legacyBakedMarkerData(value, result.bakedMimicSpritesVersionByPW,
          result.bakedPhysicsSpritesVersionByPW, result.bakedCreatureSpritesVersionByPW, result.bakedSettledCards,
          result.bakedWandPositionVersionByPW, result.bakedTempleObjectVersionByPW);
        if (!repairs) return { value };
        const { spritesheet } = await loadSpritesheetAndAtlas();
        visible = Object.assign(repairs, { spritesheet });
      } else {
        visible = await buildMarkerData(result, markerRequest.signal, fresh ? freshPages ?? 'new' : true);
        value = visible;
      }
      markerRequest.signal.throwIfAborted();
      const source = createMarkerTileSource(visible, () => !stageMarkers || canDrawScenes());
      try {
        await source.prepareOverview?.(viewer, markerRequest.signal);
        markerRequest.signal.throwIfAborted();
        return { value, visible, source };
      } catch (error) {
        source.destroy?.();
        throw error;
      }
    } catch (error) { return { error }; }
  };
  let stageMarkers = false;
  const markerDataReady = bakedDZIs?.length || (typeof Worker !== 'undefined' && canPrepareMarkersInWorker(result))
    ? prepareMarkers() : undefined;
  // PNG encoding of the small collected-orb thumbnail can be deferred by the
  // browser for many frames. Do it during scene preparation, before the handoff.
  const collectedIcon = !isDaily && !result.isNGP && result.gameMode !== 'nightmare' &&
    unlocks?.some(key => ORB_OVERLAY_UNLOCK_KEYS.includes(key))
    ? getPOISpriteFirstFrame({ type: 'item', item: 'orb', collected: true } as any) : undefined;
  void collectedIcon?.catch(() => {}); // A replacement may cancel before attachment.

  let filter: string | undefined;
  let masksReady: Promise<StaticTerrainMask[]> | undefined;
  let entranceWork: Promise<EntranceLayer> | undefined;
  let entranceCoverage: LiquidMaskInputs['entrances'];
  let earlyInputs: Promise<ReturnType<typeof import('./instant-terrain').prepareViewportInputs> | undefined> | undefined;
  let selection: SceneSelection | undefined;
  const originalMasks = () => {
    // The compressed scene catalogue already contains immutable bitsets.
    // Reconstruct the placement list in memory and cache the packed GPU
    // clipping texture, avoiding an extra full-world IndexedDB transaction.
    return masksReady ??= instantSceneMasks(result, selection);
  };
  const loadMasks = async () => {
    const masks = await originalMasks();
    const entrance = await entranceWork;
    return entrance ? masks.concat(entrance.coverage.map(data => data.mask)) : masks;
  };
  let preparedScenes: (ScenePreparation & { result: GenerationResult }) | undefined;
  let scenesAttached = false;
  const discardPreparedScenes = () => {
    if (!preparedScenes || scenesAttached) return;
    releaseScenePreparation(preparedScenes);
    preparedScenes = undefined;
  };
  try {
  // Artwork can start before the asynchronous OSD background attachment.
  // Keep the actual layer order and the complete first-frame barrier intact.
  if (useInstantTerrain) {
    await ensureTelescopeModules();
    if (currentGenerationId !== generationId) return;
    // Restore masks while OSD attaches the static backgrounds. Never
    // reuse a filter predicate that cannot be represented by the cache key.
    const config = sceneFilterConfig(result);
    filter = config && JSON.stringify(config);
    const restoredRegular = restoreTerrain && !result.isNGP && !result.dailySeed && result.gameMode === 'normal' &&
      result.parallelWorlds.length === 3 && useParallelPipeline();
    if ((inventory || restoredRegular) && config) {
      // Select each immutable placement once for the mask, edge and art
      // consumers. Unkeyed user predicates still run per consumer.
      const captured: PixelScene[] = [];
      selection = compiledScenes(result) ?? { visible: renderableScenes(result, captured), captured,
        keys: restoredRegular ? new Map() : undefined };
    }
    if (result.worldCacheKey) void originalMasks().catch(() => {});
    if (!bakedDecorations && !isGLTerrainEnabled()) {
      const sceneResult = { ...result,
        pixelScenesByPW: Object.fromEntries(Object.entries(result.pixelScenesByPW).map(([key, scenes]) =>
          [key, scenes.filter(scene => !isRepeatedTempleTemplate(scene))])),
      };
      // Decoding authored artwork is independent of building terrain cutouts.
      // Keep attachment in OSD paint order below.
      const underlay: SceneUnderlay = { items: [] };
      const work = buildSceneBitmaps(sceneResult, generationId, sceneDecorations(result, true), !!result.tileLayers.length, result, recentScenes, undefined, selection, underlay);
      void work.catch(() => {}); // Terrain may fail or retire before joining.
      // An exact native edge patch depends on the generated world, not on
      // OSD attaching the backdrops. Recheck the current camera on attachment.
      const edges = result.tileLayers.length ? prepareSceneEdges(viewer, result, generationId, restoreTerrain, selection) : undefined;
      void edges?.catch(() => {}); // Observed when attached or discarded.
      preparedScenes = { result: sceneResult, work, edges, underlay };
    }
  }

  // Static geometry has no upper liquids or portal centers. Every Regular
  // path needs the seed art, including touch devices without a material worker.
  // New Daily tiles already own this layer and don't need the browser atlas.
  let bakedBasins: BasinPlacements | undefined;
  let seedBasins: Promise<BasinLayer> | undefined;
  if ((keepBiomeBackgrounds || bakedDZIs?.length) && capturedWaterMap(result) === 'dynamic-main-branch') {
    const rooms = basinPlacements(selection?.captured ?? Object.values(result.pixelScenesByPW).flat());
    if (bakedDZIs?.length) {
      const supplied = new Set(bakedDZIs.filter(p => p.basinVersion === BASIN_VERSION).map(p => p.pw));
      if (supplied.size) {
        bakedBasins = new Map();
        for (const [id, room] of rooms) if (room && supplied.has(Math.floor(room.x / (result.worldSize * 512) + 0.5))) {
          bakedBasins.set(id, room);
          rooms.delete(id);
        }
      }
    }
    if (rooms.size && pixelSceneConfig.enabled && pixelSceneConfig.layers.background && pixelSceneConfig.categories.temple) {
      seedBasins = import('../liquids/basin-backdrops').then(({ basinBackdrops }) =>
        basinBackdrops(rooms, result.biomeData.pixels, result.parallelWorlds)).catch(error => {
          console.warn('[OSD Bridge] Basin artwork unavailable', error);
          return undefined;
        });
      if (useInstantTerrain && !materialPreview && glTerrainDeps) {
        const grid = async () => {
          const lattice = await getWorldMaterialGrid(result);
          if (lattice) return lattice;
          markerRequest.signal.throwIfAborted();
          await prepareInstantTerrainResources(result, () => currentGenerationId === generationId);
          return getWorldMaterialGrid(result);
        };
        const base = seedBasins;
        const baseFilter = filter;
        if (filter) filter += '/entrance-gravity-v1';
        entranceWork = Promise.all([base, import('../liquids/entrance-layer')]).then(async ([layer, api]) => {
          if (!layer) throw new Error('Basin artwork unavailable');
          const entrance = await api.entranceLayer(result, rooms, originalMasks(),
            selection?.visible ?? renderableScenes(result), grid, baseFilter, markerRequest.signal);
          entranceCoverage = entrance?.coverage;
          return entrance;
        }).catch(error => {
          // Never re-use the settled cutouts if their replacement art failed.
          filter = baseFilter;
          if (!markerRequest.signal.aborted) console.warn('[OSD Bridge] Entrance spill unavailable', error);
          return undefined;
        });
        seedBasins = Promise.all([base, entranceWork]).then(([layer, entrance]) =>
          layer && entrance ? { ...layer, entrance } : layer);
      }
    }
  }
  if (useInstantTerrain) {
    if (restoreTerrain && filter && glTerrainDeps) primeSavedClip(result, glTerrainDeps, filter);
    if (selection?.keys && glTerrainDeps && hasEarlyMaterialGrid(result)) {
      const deps = glTerrainDeps;
      earlyInputs = Promise.all([loadInstantTerrain(), loadMasks()]).then(([api, masks]) => {
        if (currentGenerationId === generationId && !markerRequest.signal.aborted)
          return api.prepareViewportInputs(result, deps, masks, filter, markerRequest.signal);
      }).catch(() => undefined);
    }
  }

  // Add biome backgrounds as the bottom-most new layer.
  // Skipped when baked DZIs will replace them — the baked tiles already
  // include the biome bgs and the placeholder would otherwise flash visibly
  // under them on every refresh.
  let waitForVisibleSurface: (() => Promise<void>) | undefined;
  if (keepBiomeBackgrounds && (result.gameMode === "nightmare" || result.isNGP)) {
    await ensureTelescopeModules();
    if (currentGenerationId !== generationId) return;
    const layer = await prepareGeneratedBiomeBackground(result.biomeData.pixels, result.worldSize, result.worldCenter, GENERATOR_CONFIG, result.isNGP, result.biomeData.ngPlusWallCells);
    if (currentGenerationId !== generationId) return;
    addBiomeBgToOSD(viewer, () => currentGenerationId === generationId, layer, result.worldSize, result.parallelWorlds);
    if (result.biomeData.ngPlusSurfaceCells?.length) {
      const { addNGPlusSurface } = await import('./ng-plus-surface-tiles');
      waitForVisibleSurface = addNGPlusSurface(viewer, result.seed, result.biomeData.pixels, result.biomeData.ngPlusSurfaceCells,
        result.worldSize, result.parallelWorlds, () => currentGenerationId === generationId,
        item => dynamicTiledImages.add(item));
    }
  } else if (keepBiomeBackgrounds && !(viewer.viewer ?? viewer).__regularBackground) {
    addBiomeBgToOSD(viewer);
  }
  const attachedBasins = (keepBiomeBackgrounds || seedBasins) && pixelSceneConfig.enabled && pixelSceneConfig.layers.background
    ? await addSeedBackdrops(viewer, result, generationId, useInstantTerrain ? canDrawScenes : undefined,
      seedBasins, !!bakedDZIs?.length, preparedScenes?.underlay)
    : undefined;
  const liveBasins = bakedBasins ?? attachedBasins;
  if (bakedBasins && attachedBasins) for (const [id, room] of attachedBasins) bakedBasins.set(id, room);
  if (currentGenerationId !== generationId) return;
  if (entranceCoverage && preparedScenes?.edges) {
    const cuts = entranceCoverage.map(c => c.mask);
    preparedScenes.edges = preparedScenes.edges.then(layer => {
      if (layer && generationId === currentGenerationId) layer.setEntranceMasks(cuts);
      return layer;
    });
  }

  // Correct the captured base beneath both live terrain and archived Daily
  // pyramids. A baked view only reads its saved grid and the prebuilt artwork.
  if (result.isNGP && !isGLTerrainEnabled() && result.biomeData?.pixels?.length) {
    const { addNGPlusWater } = await import('./ng-plus-water');
    if (currentGenerationId !== generationId) return;
    const world = viewer.world;
    let index = 0;
    while (index < world.getItemCount()) {
      const item = world.getItemAt(index);
      if (isDynamicSeedItem(item) && !item.source?.__biomeBg) break;
      index++;
    }
    addNGPlusWater(viewer, result.biomeData.pixels, result.worldSize, result.parallelWorlds,
      generationId, index, () => currentGenerationId === generationId, item => dynamicTiledImages.add(item));
  }

  // Wrap onFirstPaint so the moment PW 0,0 of the new seed is in place we
  // ALSO purge the previous render's items. This avoids holding two full
  // generations in memory through the rest of the pipeline (~5-6s on FF
  // and Brave) and prevents the visible "old + new stacked" flicker the
  // user saw on heaven/hell.
  let oldItemsCleanedUp = false;
  const cleanupOldItems = () => {
    if (oldItemsCleanedUp) return;
    oldItemsCleanedUp = true;
    try {
      const world = viewer.world;
      for (const item of oldWorldItems) {
        try {
          world.removeItem(item);
        } catch {}
      }
    } catch {}
    for (const el of oldOverlayEls) {
      try {
        viewer.removeOverlay(el);
        el.remove();
      } catch {}
    }
    // Defer URL revoke a bit so any in-flight OSD tile request that already
    // grabbed the URL can still resolve.
    setTimeout(() => {
      for (const url of oldBlobUrls) {
        URL.revokeObjectURL(url);
      }
    }, 500);
  };
  const wrappedOnFirstPaint = () => {
    if (currentGenerationId !== generationId || terrainPainted) return;
    terrainPainted = true;
    (viewer.viewer ?? viewer).raiseEvent?.('terrain-ready', {});
    cleanupOldItems();
    (viewer.viewer ?? viewer).forceRedraw?.();
    try {
      onFirstPaint?.();
    } catch (e) {
      console.warn('[OSD Bridge] onFirstPaint threw:', e);
    }
    completeTerrainDraw(true);
  };

  // Biome layer: prefer baked DZIs from CF Static Assets workers when the
  // probe in dynamic-map.ts already validated them for this seed. Falls back
  // to the live dynamic composite when no baked set is available (any non-
  // daily seed or a deploy that hasn't caught up yet).
  let awaitingTerrainDraw = false;
  let liquidOpening: ReturnType<typeof prepareLiquidOpening> | undefined;
  const liquidScenes = selection?.visible;
  const capturedScenes = settleMaterials ? selection?.captured : undefined;
  let hasPreview = false;
  const liquidInputs: LiquidMaskInputs = {
    liveBasins, entrances: entranceCoverage,
    capture: capturedWaterMap(result),
    labFloors: settleMaterials && useInstantTerrain && !bakedDecorations && capturedWaterMap(result) === 'dynamic-main-branch'
      ? labFloors(result.biomeData.pixels, result.parallelWorlds, GENERATOR_CONFIG) : undefined,
    openingIdentity: !isDaily && !materialPreview && !result.dailySeed && result.worldCacheKey ? () => {
      const config = sceneEdgePrefix(result);
      if (config && currentGenerationId === generationId)
        return { restore: restoreTerrain, key: JSON.stringify([result.worldCacheKey, result.seed,
          result.parallelWorlds, capturedWaterMap(result), !!liveBasins, config]) };
    } : undefined,
    baked: bakedDZIs ?? undefined,
    // A successful instant viewport owns the material renderer. Keep
    // placements and raw scene inputs lazy until a close camera needs them.
    generated: useInstantTerrain && !bakedDecorations ? () => {
      if (currentGenerationId !== generationId) return;
      const captured = settleMaterials ? capturedScenes ?? [] : undefined;
      const visible = liquidScenes ?? renderableScenes(result, captured);
      return {
        seed: result.seed, worldCacheKey: result.worldCacheKey,
        biomePixels: result.biomeData.pixels,
        staticSpills: capturedWaterMap(result) === 'dynamic-main-branch',
        captured, liveBasins,
        bounds: worldBounds(result.worldSize, result.parallelWorlds),
        current: () => currentGenerationId === generationId,
        preview: settleMaterials ? async (bounds, pages, signal) => {
          if (signal.aborted || currentGenerationId !== generationId) return false;
          if (!hasPreview && !pages.length) return true;
          const changed = await updateMaterialPreview(result.seed, bounds, pages, signal);
          if (signal.aborted || currentGenerationId !== generationId) return false;
          // The opening solve and the edge workers can finish in either order.
          // Update both layers before the next draw, including a cached replay.
          void preparedScenes?.edges?.then(layer => {
            if (currentGenerationId === generationId) layer?.setMaterialPreview(bounds, changed ? pages : undefined);
          }, () => {}); // Scene attachment handles rejected edge preparation.
          if (terrainPainted && (changed || hasPreview)) (viewer.viewer ?? viewer).raiseEvent?.('material-preview-change', {});
          hasPreview = changed && pages.length > 0;
          return changed;
        } : undefined,
        scenes: visible.filter(scene => {
          const layers = pixelSceneConfig.layerOverrides[scene.name] ?? pixelSceneConfig.layerOverrides[scene.key];
          return !isRepeatedTempleTemplate(scene) && (layers?.mid ?? pixelSceneConfig.layers.mid);
        }),
        positionRoom: positionedRooms(result),
        loadScene: key => ensurePixelSceneData(key, { art: false }),
      };
    } : undefined,
    exclusions: bounds => liquidMarkerExclusions(activeMarkerData, bounds),
  };
  if (bakedDZIs && bakedDZIs.length > 0) {
    if (bakedDZIsAlreadyOnScreen) {
      // dynamic-map painted these the moment the probe resolved. Just hook
      // them into our cleanup tracking so removeItem() works on next reseed.
      try {
        const w = viewer.world;
        for (let i = 0; i < w.getItemCount(); i++) {
          const item = w.getItemAt(i);
          const url = item?.source?.tilesUrl;
          // DziTileSource rewrites ".../foo.dzi" into tilesUrl ".../foo_files/",
          // so match against that form, not the raw .dzi URL.
          if (typeof url === 'string' && bakedDZIs.some(p => url.startsWith(p.dziUrl.replace(/\.dzi$/, '_files/')))) {
            dynamicTiledImages.add(item);
            // Drop from oldWorldItems snapshot so cleanupOldItems doesn't
            // remove the DZIs we just painted.
            const idx = oldWorldItems.indexOf(item);
            if (idx >= 0) oldWorldItems.splice(idx, 1);
          }
        }
      } catch {}
      // First-paint already fired in dynamic-map (loading bar hid then).
      // Still call wrappedOnFirstPaint to trigger oldItems cleanup for any
      // PRE-baked-paint state (probably nothing in our flow, but defensive).
      try {
        wrappedOnFirstPaint();
      } catch {}
    } else {
      let firstPaintFired = false;
      addBakedDZIsToOSD(viewer, bakedDZIs, (item, _placement) => {
        if (currentGenerationId !== generationId) {
          try {
            viewer.world.removeItem(item);
          } catch {}
          return;
        }
        dynamicTiledImages.add(item);
        if (!firstPaintFired) {
          firstPaintFired = true;
          try {
            wrappedOnFirstPaint();
          } catch (e) {
            console.warn('[OSD Bridge] baked onFirstPaint threw:', e);
          }
        }
      });
    }
  } else {
    // Adding biomes initializes the OSD viewport bounds.
    let instant = false;
    if (useInstantTerrain) {
      const canPrepareInWorker = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
      const [{ addInstantTerrain }, masks] = await Promise.all([
        loadInstantTerrain(), (restoreTerrain && cacheKey) || canPrepareInWorker ? loadMasks : loadMasks(),
      ]);
      if (currentGenerationId !== generationId) return;
      if (glTerrainDeps) instant = await addInstantTerrain(viewer, result, glTerrainDeps,
        masks, () => currentGenerationId === generationId,
        item => {
          dynamicTiledImages.add(item);
          if (item.source?.canPresentTerrain) terrainViewport = item.source;
        }, wrappedOnFirstPaint,
        error => {
          if (currentGenerationId !== generationId) return;
          console.warn('[OSD Bridge] GPU terrain failed; rebuilding approximate layers:', error);
          fallbackRender = renderGenerationResult(viewer, result, unlocks, isDaily, onFirstPaint, cacheKey,
            null, false, false, true, generationStartedAt, false, undefined, undefined, inventory);
          void fallbackRender.catch(error => console.error('[OSD Bridge] Terrain fallback failed:', error));
        }, generationStartedAt, artworkReady, () => completeTerrainDraw(false), restoreTerrain, cacheKey, filter, earlyInputs,
        settleMaterials && liquidInputs.generated ? (available, signal) =>
          liquidOpening = prepareLiquidOpening(viewer, liquidInputs, available, signal) : undefined, liquidInputs.labFloors);
    }
    // The viewport may pack geometry while the final marker pages are in
    // flight. Its first draw still waits for artworkReady and the marker join.
    if (inventory) await inventory;
    if (currentGenerationId !== generationId) return fallbackRender;
    awaitingTerrainDraw = instant;
    if (!instant) await addBiomeLayersProgressively(viewer, result, generationId, wrappedOnFirstPaint, cacheKey);
    if (currentGenerationId !== generationId) return;
  }

    // Older Daily tiles carry cards at their spawn positions. Repair the
    // shelves here and the pickups in the ordinary marker layer above them.
    if (bakedDecorations) {
      const shelves = showTempleShelves() ? templeShopShelves(result, true) : [];
      if (shelves.length) {
        const patch = { ...result, pixelScenesByPW: { shelves }, tileLayers: [] };
        const work = buildSceneBitmaps(patch, generationId);
        await addPixelScenes(viewer, patch, generationId, { work });
        if (currentGenerationId !== generationId) return fallbackRender;
      }
    } else {
      // Native terrain paints repeated temples. Keep their coarse template
      // overlays only when using the approximate renderer, including fallback.
      if (awaitingTerrainDraw && preparedScenes) {
        scenesAttached = true; // addPixelScenes now owns both resources, including on failure.
        await addPixelScenes(viewer, preparedScenes.result, generationId, preparedScenes, result, canDrawScenes, restoreTerrain);
      } else {
        // Unsupported GPU paths still need their repeated temple templates.
        // Finish/release the subset first; the decoded cache reuses its art.
        const sceneResult = isGLTerrainEnabled() || awaitingTerrainDraw ? {
          ...result,
          pixelScenesByPW: Object.fromEntries(Object.entries(result.pixelScenesByPW).map(([key, scenes]) =>
            [key, scenes.filter(scene => !isRepeatedTempleTemplate(scene)
              && (!isGLTerrainEnabled() || scene.key.startsWith('static_tile/')))])),
        } : result;
        if (preparedScenes) await preparedScenes.work;
        discardPreparedScenes();
        await addPixelScenes(viewer, sceneResult, generationId, undefined, result, awaitingTerrainDraw ? canDrawScenes : undefined);
      }
      if (currentGenerationId !== generationId) return fallbackRender;
    }

    // The sparse NG+ surface is part of the background of this same frame.
    if (waitForVisibleSurface) {
      await waitForVisibleSurface();
      if (currentGenerationId !== generationId) return fallbackRender;
    }
    // OSD attaches a tiled image asynchronously. Queue the worker-built
    // layer behind scene art now, so a dense camera never shows terrain
    // followed a few frames later by thousands of markers. Keep hit testing
    // and overlays with the published generation. Non-viewport renderers
    // retain their normal tile lifecycle.
    const drawer = (viewer.viewer ?? viewer).drawer;
    if (awaitingTerrainDraw && markerDataReady && !drawer?.setMarkers &&
        drawer?.getType?.() === 'canvas') {
      const ready = await markerDataReady;
      if (currentGenerationId !== generationId) return fallbackRender;
      if (markerRequest.isCurrent() && !('error' in ready) && ready.visible && ready.source?.__drawViewport) {
        stageMarkers = true;
        await new Promise<void>(resolve => {
          const finish = () => {
            markerRequest.signal.removeEventListener('abort', finish);
            resolve();
          };
          markerRequest.signal.addEventListener('abort', finish, { once: true });
          viewer.addTiledImage({
            tileSource: ready.source, x: ready.visible.originX, y: ready.visible.originY, width: ready.visible.bboxWidth,
            success({ item }: any) {
              if (!markerRequest.isCurrent()) viewer.world.removeItem(item);
              else {
                item._isMarkerLayer = true;
                dynamicTiledImages.add(item);
                markerTiledImage = item;
              }
              finish();
            },
            error() { stageMarkers = false; finish(); },
          });
        });
        if (currentGenerationId !== generationId) return fallbackRender;
      }
    }
    completeArtwork();
    if (awaitingTerrainDraw) {
      if (!await terrainDrawn) return fallbackRender;
      // The draw notification runs inside OSD's animation frame. Yield a task
      // so the browser presents that frame before marker preparation starts.
      if (!stageMarkers) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    if (currentGenerationId !== generationId) return fallbackRender;

    // Pixel-scene hover debug (__pixelSceneHover) — register unconditionally so it
    // works on baked/daily seeds where addPixelScenes is skipped.
    registerPixelSceneHoverDebug(viewer, result);
    if (currentGenerationId !== generationId) return;

    const attachMarkers = async () => {
      if (!markerRequest.isCurrent()) return;
      // Orb icons render as individual overlays using the webp icons.
      await addOrbOverlays(viewer, result, generationId, unlocks ?? null, isDaily ?? false, markerRequest.isCurrent, collectedIcon);
      if (!markerRequest.isCurrent()) return;

      // 1. Build spatial index for POIs (markers). The index drives click hit
      // testing and is needed even when sprites are baked into the DZI pixels.
      pendingMarkerProgressGeneration = generationId;
      window.dispatchEvent(new CustomEvent('itemsGenerationProgress', { detail: { percentage: 0 } }));
      const markerOutcome = await (markerDataReady ?? prepareMarkers());
      if (!markerRequest.isCurrent()) return;
      if ('error' in markerOutcome) throw markerOutcome.error;
      const markerData = markerOutcome.value;
      window.dispatchEvent(new CustomEvent('itemsGenerationProgress', { detail: { percentage: 50 } }));
      if (!markerRequest.isCurrent()) return;

      installClickHandler(viewer, markerData);
      activeMarkerData = markerData;
      // If the HV filter was active before this generation, re-apply rings to the
      // new map. No-op when the predicate is null.
      rebuildHighValueOverlays();

      const emitItemsDone = markerRequest.completeProgress;

      const { visible: visibleMarkerData, source: markerTileSource } = markerOutcome;
      // Some legacy decorations only need a cutout, with no new paint.
      if (bakedDecorations && bakedDZIs) clipPriorBosses(bakedDZIs, visibleMarkerData?.items ?? [], result.poisByPW);
      if (stageMarkers || !visibleMarkerData) {
        // Already attached with terrain, or the DZI contains the sprites.
        emitItemsDone();
      } else {
        // 2. Add as a custom OSD tiled layer
        if (bakedDecorations && bakedDZIs) {
          clipLegacyStatueNuggets(bakedDZIs, visibleMarkerData.items);
        }
        const drawer = (viewer.viewer ?? viewer).drawer;
        if (drawer?.setMarkers) {
          markerTiledImage = drawer.setMarkers(markerTileSource, visibleMarkerData.originX, visibleMarkerData.originY, markerRequest.signal);
          emitItemsDone();
          return;
        }
        viewer.addTiledImage({
          tileSource: markerTileSource,
          x: visibleMarkerData.originX,
          y: visibleMarkerData.originY,
          width: visibleMarkerData.bboxWidth,
          success: (event: any) => {
            if (!markerRequest.isCurrent()) {
              try {
                viewer.world.removeItem(event.item);
              } catch {}
              return;
            }
            event.item._isMarkerLayer = true;
            dynamicTiledImages.add(event.item);
            markerTiledImage = event.item;

            emitItemsDone();
          },
          error: (err: any) => {
            if (!markerRequest.isCurrent()) return;
            console.warn('[OSD Bridge] Failed to add marker tiled image:', err);
            emitItemsDone();
          },
        });

        // Fallback: if OSD callback hasn't fired within 3s, force-complete the bar
        setTimeout(emitItemsDone, 3000);
      }
    };
    try {
      await attachMarkers();
    } catch (error) {
      if (markerRequest.isCurrent()) throw error;
    }
    if (currentGenerationId !== generationId) return;

    installPortalAnimations(viewer, result, getActiveSunUnlocks(), neutralMoons, previews, liveBasins);
    if (!awaitingTerrainDraw) liquidInputs.generated = undefined;
    installLiquidWobble(viewer, liquidInputs, liquidOpening);

    // GPU replacement waits for a complete viewport draw. Other paths retain
    // the empty-result safety net for old items.
    if (!awaitingTerrainDraw) cleanupOldItems();
  } catch (error) {
    // Failed artwork cannot release terrain. A later POI failure must leave
    // already visible terrain usable and navigable.
    if (currentGenerationId === generationId && !terrainPainted) clearInstantTerrain();
    throw error;
  } finally {
    discardPreparedScenes();
  }
}

export async function rebuildAltLayers(
  viewer: any,
  result: GenerationResult,
  unlocks: string[] | null,
  isDaily: boolean
): Promise<void> {
  const generationId = currentGenerationId;
  const markerRequest = beginMarkerRequest(generationId);

  // 1. Remove previous marker layer
  if (markerTiledImage) {
    try {
      if (markerTiledImage.dispose) markerTiledImage.dispose();
      else viewer.world.removeItem(markerTiledImage);
    } catch {}
    dynamicTiledImages.delete(markerTiledImage);
    markerTiledImage = null;
  }

  // 2. Remove previous orb overlays
  for (const el of dynamicOverlayElements) {
    try {
      viewer.removeOverlay(el);
    } catch {}
    el.remove();
  }
  dynamicOverlayElements = [];

  let markerData: MarkerData;
  try {
    // 3. Rebuild orb overlays
    await addOrbOverlays(viewer, result, generationId, unlocks, isDaily, markerRequest.isCurrent);
    if (!markerRequest.isCurrent()) return;

    // 4. Build new marker data
    markerData = await buildMarkerData(result, markerRequest.signal);
  } catch (error) {
    if (!markerRequest.isCurrent()) return;
    markerRequest.completeProgress();
    throw error;
  }
  if (!markerRequest.isCurrent()) return;

  // 5. Add as a custom OSD tiled layer
  const markerTileSource = createMarkerTileSource(markerData);
  await markerTileSource.prepareOverview?.(viewer, markerRequest.signal);
  if (!markerRequest.isCurrent()) { markerTileSource.destroy?.(); return; }
  installClickHandler(viewer, markerData);
  activeMarkerData = markerData;
  rebuildHighValueOverlays();

  const drawer = (viewer.viewer ?? viewer).drawer;
  if (drawer?.setMarkers) {
    markerTiledImage = drawer.setMarkers(markerTileSource, markerData.originX, markerData.originY, markerRequest.signal);
    markerRequest.completeProgress();
    return;
  }
  viewer.addTiledImage({
    tileSource: markerTileSource,
    x: markerData.originX,
    y: markerData.originY,
    width: markerData.bboxWidth,
    success: (event: any) => {
      if (!markerRequest.isCurrent()) {
        try {
          viewer.world.removeItem(event.item);
        } catch {}
        return;
      }
      event.item._isMarkerLayer = true;
      dynamicTiledImages.add(event.item);
      markerTiledImage = event.item;
      markerRequest.completeProgress();
    },
    error: (err: any) => {
      if (!markerRequest.isCurrent()) return;
      console.warn('[OSD Bridge] Failed to add marker tiled image:', err);
      markerRequest.completeProgress();
    },
  });
  if (pendingMarkerProgressGeneration === generationId) setTimeout(markerRequest.completeProgress, 3000);
}

export { getAllPOIsFlat } from "./poi-inventory";

// ─── getPOISpriteFirstFrame ─────────────────────────────────────────────────

const spriteFirstFrameCache = new Map<string, string | null>();

/**
 * Get a display-thumbnail URL (first frame for animated sprites). Particle
 * figures use Dust's bundled thumbnails; ordinary sprites use the atlas and
 * data.zip fallback. Shared by card headers and search results.
 */
export async function getPOISpriteFirstFrame(poi: ParticleIconPOI & {
  type: string;
  item?: string;
  sprite?: string;
  material?: string;
  enemy?: string;
  entity?: string;
}): Promise<string | null> {
  if (!isSpoilerFree()) {
    const thumbnail = particleIcon(poi, getActiveSunUnlocks());
    if (thumbnail) return thumbnail;
  }
  // Eagerly load atlas+spritesheet if not already cached
  let atlas = getAtlas();
  let spritesheet = getSpritesheet();
  if (!atlas || !spritesheet) {
    const loaded = await loadSpritesheetAndAtlas();
    atlas = loaded.atlas;
    spritesheet = loaded.spritesheet;
  }

  const rawKey = getSpriteKey(poi as POI, atlas);
  if (!rawKey) return null;

  // Apply spoiler-free transformation — swap sprite key if enabled
  const rootRawKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;
  const keyRawOut = applySpoilerFree(rootRawKey, atlas);
  const finalKeys = keyRawOut !== rootRawKey ? [keyRawOut] : Array.isArray(rawKey) ? rawKey : [rawKey];
  const key = finalKeys[0];
  if (key === 'item:orbs/orb' && finalKeys.length === 1) return collectedOrbIcon;

  // Cache key includes spoiler-free state to avoid stale entries
  const cacheKey = `${key}:${isSpoilerFree() ? 'sf' : 'ns'}`;
  if (spriteFirstFrameCache.has(cacheKey)) return spriteFirstFrameCache.get(cacheKey)!;

  if (atlas && spritesheet && atlas[key]) {
    const rootAtlas = atlas[key];
    const frame = FIRST_FRAME_SIZE[key];
    const canvasW = frame ? frame.w : rootAtlas.w;
    const canvasH = frame ? frame.h : rootAtlas.h;

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;

    // Draw all composite layers overlapping using their atlas origins
    const drawKeys = finalKeys;
    let rootScale = 1;
    let rootCenterX = canvasW / 2;
    let rootCenterY = canvasH / 2;
    let isFirst = true;

    for (const k of drawKeys) {
      if (atlas[k]) {
        const e = atlas[k];
        const f = FIRST_FRAME_SIZE[k];
        const sw = f ? f.w : e.w;
        const sh = f ? f.h : e.h;

        if (isFirst) {
          isFirst = false;
          const r_ox = e.ox ?? sw / 2;
          const r_oy = e.oy ?? sh / 2;
          rootCenterX = (canvasW - sw * rootScale) / 2 + r_ox * rootScale;
          rootCenterY = (canvasH - sh * rootScale) / 2 + r_oy * rootScale;
        }

        const l_ox = e.ox ?? sw / 2;
        const l_oy = e.oy ?? sh / 2;
        const drawX = rootCenterX - l_ox * rootScale;
        const drawY = rootCenterY - l_oy * rootScale;

        ctx.drawImage(spritesheet, e.x, e.y, sw, sh, drawX, drawY, sw * rootScale, sh * rootScale);
      }
    }

    const url = await new Promise<string>(resolve => {
      canvas.toBlob(blob => {
        resolve(blob ? URL.createObjectURL(blob) : '');
      }, 'image/png');
    });
    spriteFirstFrameCache.set(cacheKey, url || null);
    return url || null;
  }

  // Fallback: decode from data.zip directly (for sprites not in atlas)
  if (key.startsWith('wand:')) {
    const spriteName = key.replace('wand:', '');
    const rotated = await getRotatedWandSprite(spriteName);
    return rotated ? rotated.url : null;
  }

  return null;
}
