import { eyeMessages } from "./eye-messages";
import { scanWorldSpawns } from "./scan-world-spawns";
import { nightmarePitScenes } from "./nightmare-lava-pit";
import { captureWorlds } from "./world-coverage";
import { finalizeGeneration } from "./finalize-generation";
import { bottomElevatorColumns } from "./terrain-elevator";
import { changedNGPlusWalls } from "./terrain-metadata";
import { changedNGPlusSurfaceCells } from "./ng-plus-surface-layout";
import { loadTelescopeModules } from "./load-telescope";
import { bindSceneInputs, getPixelSceneData } from './scene-inputs';
export { getPixelSceneData, getPixelSceneImgElement, ensurePixelSceneData, getAllPixelSceneKeys,
  recolorPixelSceneForBiome, recolorPixelScene, MATERIAL_COLOR_CONVERSION } from './scene-inputs';
import { isInstantTerrainEnabled, useRenderPerfGeneration } from "../renderer_settings";
/**
 * telescope-adapter.ts
 *
 * Main adapter that wraps telescope's generation pipeline into a clean
 * async API for noitamap.
 */

import { installTelescopeShim } from "./telescope-dom-shim";
import { installFetchInterceptor, installImageSrcInterceptor } from "./telescope-data-bridge";
import { getDataZip } from "../data-archive";
import { ensureTelescopeCacheVersion } from "./telescope-cache-version";
import { completeWorldPlacements, correctWorldSpawns } from './world-corrections';
import { assembleInventory, type WorldInventory } from './world-inventory';
import PwWorker from "./pw-worker?worker";
import { ParallelWorldWorkerPool, worldScanLimit } from "./pw-worker-pool";
import { unpackWorkerSpawns, type WorkerSpawns } from "./worker-spawns";
import { loadWangTemplates } from "./wang-templates";
import { createGenerationCheckpoint, runGenerationTask, waitForGenerationWork, yieldGenerationTask } from "./generation-task";
function createWorldPool() {
  const count = typeof window === 'undefined' || !useRenderPerfGeneration() ? 2 : worldScanLimit(globalThis.navigator);
  return new ParallelWorldWorkerPool(() => new PwWorker(), count);
}
let parallelWorldWorkerPool = createWorldPool();
export const tryWorldClip: ParallelWorldWorkerPool['tryClip'] = (...args) => parallelWorldWorkerPool.tryClip(...args);
export const tryWorldSave: ParallelWorldWorkerPool['trySave'] = (...args) => parallelWorldWorkerPool.trySave(...args);

// Telescope modules
let generateBiomeData: any;
let BIOME_CONFIG: any;
let generateBiomeTiles: any;
let scanSpawnFunctions: any;
let getSpecialPoIs: any;
let prescanSpawnFunctions: any;
function restoreSceneImages(scenes: PixelScene[]): void {
  for (const scene of scenes) {
    if (scene && scene.imgElement === undefined && scene.key && getPixelSceneData(scene.key))
      scene.imgElement = getPixelSceneData(scene.key).imgElement || null;
  }
}

let GENERATOR_CONFIG: any;
let UNLOCKABLES: any;
let setUnlocks: any;
let getWorldSize: any;
let getWorldCenter: any;
let addStaticPixelScenes: any;
let telescopeApp: any;
let BIOME_COLOR_LOOKUP: any;
export let TILE_OVERLAY_COLORS: any;

// ─── Types ──────────────────────────────────────────────────────────────────

export interface TileLayer {
  biomeName: string;
  canvas: HTMLCanvasElement;
  correctedX: number;
  correctedY: number;
  w: number;
  h: number;
  buffer: Uint8Array;
  width: number;
  height: number;
  xmax: number;
  ymax: number;
  tileSize: number;
  tileIndices: Uint16Array;
  numHTiles: number;
  numVTiles: number;
  path: Array<{ x: number; y: number }>;
  pixelScenesByPW: Record<string, any>;
}

export interface POI {
  type: string;
  item?: string;
  x: number;
  y: number;
  highlight?: boolean;
  spell?: string;
  material?: string;
  cards?: string[];
  biome?: string;
  [key: string]: any;
}

export interface PixelScene {
  /** Local rendering input. Never part of the generated scene inventory. */
  roomGrid?: import('./room-materials').RoomGrid;
  imgElement: HTMLCanvasElement | OffscreenCanvas | Uint8Array | Uint8ClampedArray;
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
  key: string;
  variantKey?: string;
  /** Original mountain stamp when its visible material is clipped to a Mines chunk. */
  entranceOrigin?: { x: number; y: number };
  /** Draw-only group of overlapping mountain stamps in one destination chunk. */
  entranceParts?: PixelScene[];
  spawnPoints?: any[];
}

export interface GenerationResult {
  worldCacheKey?: string;
  /** Optional Sage snapshot shipped with a baked daily. */
  sage?: unknown;
  /** Validated selected-seed counts shipped with a daily bake. */
  reportInventory?: import("../report-inventory").ReportInventorySnapshot;
  /** Per-world decoration revision, retained when loading old daily bakes. */
  bakedMimicSpritesVersionByPW?: Record<number, number>;
  bakedPhysicsSpritesVersionByPW?: Record<number, number>;
  bakedCreatureSpritesVersionByPW?: Record<number, number>;
  /** Horizontal worlds whose decoration pixels already contain spell shelves. */
  bakedTempleShelves?: number[];
  /** Horizontal worlds baked with Holy Mountain cards at rest. */
  bakedSettledCards?: number[];
  bakedWandPositionVersionByPW?: Record<number, number>;
  bakedTempleObjectVersionByPW?: Record<number, number>;
  bakedTrapRenderIds?: string[];
  bakedSpellRenderIds?: Record<number, string>;
  spellLandings?: Record<number, string>;
  lukkiPoses?: Record<number, string>;
  seed: number;
  dailySeed?: boolean;
  gameMode?: string;
  calendar?: { month: number; day: number };
  /** Absolute start time for the game's UTC-dependent winter weather. */
  skyStartedAt?: number;
  startingLoadoutVersion?: number;
  ngPlus: number;
  isNGP: boolean;
  worldSize: number;
  worldCenter: number;
  tileLayers: TileLayer[];
  biomeData: any;
  /** POIs keyed by "pw,pwVertical" e.g. "0,0", "-1,0", "1,0" */
  poisByPW: Record<string, POI[]>;
  /** Pixel scenes keyed by "pw,pwVertical" */
  pixelScenesByPW: Record<string, PixelScene[]>;
  eyes?: ReturnType<typeof eyeMessages>;
  parallelWorlds: number[];
}

export interface GenerateOptions {
  /** Foreground maps prefer a worker. A speculative Daily generation requires one. */
  workerLayout?: boolean | 'required';
  /** Opt in to complete, ID-bearing worker pages on a fresh Regular world. */
  onInventory?: (inventory: WorldInventory) => void;
  markerPorts?: (worlds: number[], center: number) => MessagePort[] | undefined;
  /** The layout already owns all materials at these final coordinates. */
  onSceneBatch?: (layers: TileLayer[], scenes: PixelScene[]) => void;
  seed: number;
  /** A terrain patch retains the original sky clock independently of the game calendar. */
  skyStartedAt?: number;
  /** Obsolete background work stops at the existing task/checkpoint boundaries. */
  signal?: AbortSignal;
  ngPlus?: number;
  dailySeed?: boolean;
  /** Which horizontal parallel worlds to generate for */
  parallelWorlds?: number[];
  /** Game mode: 'normal' or 'nightmare' */
  gameMode?: string;
  /** Unlocked spell keys. null = all unlocked. */
  unlocks?: string[] | null;
  /** Raw achievement flags from the mod's dedicated pillar channel (`&p=`).
   *  When provided, drives pillar segment lock state directly; falls back to
   *  `unlocks` (spell-key inference) when null/undefined. */
  pillarFlags?: string[] | null;
  /** Start independent GPU preparation before scanning POIs and scene placements.
   * This snapshot is not a complete map and must not be presented as one. */
  onTerrainReady?: (terrain: Pick<GenerationResult,
    "seed" | "gameMode" | "ngPlus" | "isNGP" | "worldSize" | "worldCenter" | "tileLayers" |
    "biomeData" | "parallelWorlds"> & { packedFills?: import('./worker-layout').WorkerFills }) => void;
}

// ─── State ──────────────────────────────────────────────────────────────────

// Both paths need the scene catalogue. Only a new generation needs the world
// templates and spawn tables. A later Generate joins the same preparation.
type TelescopeInputs = { artwork: Promise<void>; loadGenerator: () => Promise<void>; loadWang: () => Promise<void> };
let presentationInit: Promise<TelescopeInputs> | null = null;
let wangInit: Promise<void> | undefined;
let generatorInit: Promise<void> | null = null;
let backgroundInitialization: AbortController | null = null;
let biomeAssets: { ng0: Uint32Array | null; ngp: Uint32Array | null; nightmare: Uint32Array | null } = {
  ng0: null,
  ngp: null,
  nightmare: null,
};

// ─── Initialization ─────────────────────────────────────────────────────────

/** The immutable template is also loaded on generation-cache hits. Recover
 * these cell claims from the cached layout without regenerating tiles or POIs. */
export function restoreNGPlusTerrainCells(ngPlus: number, biomeData: GenerationResult['biomeData']): void {
  if (!ngPlus || !biomeAssets.ngp) return;
  const walls = changedNGPlusWalls(ngPlus, biomeData.pixels, biomeAssets.ngp);
  if (walls) biomeData.ngPlusWallCells = walls;
  const surface = changedNGPlusSurfaceCells(ngPlus, biomeData.pixels, biomeAssets.ngp, BIOME_CONFIG.W_NGP);
  if (surface) biomeData.ngPlusSurfaceCells = surface;
}

/**
 * One-time setup: install DOM shim, fetch interceptor, load base assets.
 * Safe to call multiple times (no-ops after first).
 */
export async function initTelescope(options: { background?: boolean; presentationOnly?: boolean; workerLayout?: boolean } = {}): Promise<void> {
  // A live-map caller promotes existing work immediately, including any
  // queued idle callback. It joins the same module/asset promise.
  if (!options.background) backgroundInitialization?.abort();
  if (!presentationInit) {
    const idle = options.background ? new AbortController() : null;
    backgroundInitialization = idle;
    presentationInit = _doInitTelescope(idle?.signal).catch(error => {
      presentationInit = null;
      throw error;
    });
  }
  // The live renderer has its palette and startup art without opening the
  // complete archive. Generation, the legacy renderer and baking retain the
  // ordinary archive requirement, including the original failure handling.
  if (options.presentationOnly && isInstantTerrainEnabled()) return (await presentationInit).artwork;
  const start = performance.now();
  const [inputs, archive] = await Promise.all([presentationInit, getDataZip('render')]);
  if (!archive) throw new Error("[Telescope] Game asset index failed to load");
  performance.measure?.("noitamap.telescope.init.archive", { start, end: performance.now() });
  if (options.presentationOnly) return inputs.artwork;
  generatorInit ??= Promise.all([inputs.artwork, inputs.loadGenerator()]).then(() => {}).catch(error => { generatorInit = null; throw error; });
  if (options.workerLayout) return generatorInit;
  wangInit ??= inputs.loadWang().catch(error => { wangInit = undefined; throw error; });
  await Promise.all([generatorInit, wangInit]);
  backgroundInitialization = null;
}

async function _doInitTelescope(background?: AbortSignal): Promise<TelescopeInputs> {
  console.log("[Telescope] Initializing...");
  const started = performance.now();
  // Immutable prepared scenes can download/decompress while the
  // generator modules initialize. Injection still waits for their settings.
  const preparedScenes = import("./prepared-scenes").then(async api => {
    await api.prepareSceneInputs(useRenderPerfGeneration());
    return api;
  });
  void preparedScenes.catch(() => {}); // awaited below; avoid early rejection warnings
  const measure = (name: string, from: number) => performance.measure?.(
    `noitamap.telescope.init.${name}`, { start: from, end: performance.now() },
  );

  // 1. Install DOM shim before any telescope code reads the DOM
  installTelescopeShim({
    clearSpawnPixels: true,
    recolorMaterials: true,
    enableEdgeNoise: true,
    fixHolyMountainEdgeNoise: true,
  });

  // Module evaluation requests game files through the interceptors. Each
  // file reader joins the same in-flight catalog, so imports can start now.
  installFetchInterceptor();
  installImageSrcInterceptor();
  const modulesStarted = performance.now();
  const modules = loadTelescopeModules().then(value => {
    measure("modules", modulesStarted);
    return value;
  });
  const telescope = await modules;
  const biomeGenMod = telescope.biomeGenMod;
  const tileGenMod = telescope.tileGenMod;
  const poiScannerMod = telescope.poiScannerMod;
  const pixelSceneMod = telescope.pixelSceneMod;
  const genConfigMod = telescope.genConfigMod;
  const unlocksMod = telescope.unlocksMod;
  const utilsMod = telescope.utilsMod;
  const imageProcessingMod = telescope.imageProcessingMod;
  const staticSpawnsMod = telescope.staticSpawnsMod;
  const pngSanitizerMod = telescope.pngSanitizerMod;
  const appMod = telescope.appMod;
  const settingsMod = telescope.settingsMod;
  const potionConfigMod = telescope.potionConfigMod;

  // 4b. Push our shim settings into telescope's centralized appSettings.
  //     Telescope refactored from reading DOM checkboxes directly to using
  //     an appSettings object (settings.js). Without this call, clearSpawnPixels
  //     defaults to false and spawn pixels reappear on the map.
  settingsMod.updateSettings({
    clearSpawnPixels: true,
    recolorMaterials: true,
    enableEdgeNoise: true,
    fixHolyMountainEdgeNoise: true,
    enableStaticPixelScenes: "all",
    skipCosmeticScenes: false,
    excludeTaikasauva: false,
    excludeEdgeCases: false,
    showEnemies: true,
  });

  generateBiomeData = biomeGenMod.generateBiomeData;
  BIOME_CONFIG = biomeGenMod.BIOME_CONFIG;
  generateBiomeTiles = tileGenMod.generateBiomeTiles;
  scanSpawnFunctions = poiScannerMod.scanSpawnFunctions;
  getSpecialPoIs = poiScannerMod.getSpecialPoIs;
  prescanSpawnFunctions = poiScannerMod.prescanSpawnFunctions;
  GENERATOR_CONFIG = genConfigMod.GENERATOR_CONFIG;
  UNLOCKABLES = unlocksMod.UNLOCKABLES;
  setUnlocks = unlocksMod.setUnlocks;
  getWorldSize = utilsMod.getWorldSize;
  getWorldCenter = utilsMod.getWorldCenter;
  addStaticPixelScenes = staticSpawnsMod.addStaticPixelScenes;
  telescopeApp = appMod.app;
  BIOME_COLOR_LOOKUP = imageProcessingMod.BIOME_COLOR_LOOKUP;
  TILE_OVERLAY_COLORS = imageProcessingMod.TILE_OVERLAY_COLORS;

  // Enable all regions before scene prescanning. Seed/PRNG work starts only
  // after the source assets have finished loading.
  for (const key of Object.keys(GENERATOR_CONFIG)) {
    GENERATOR_CONFIG[key].enabled = true;
  }

  const assetsStarted = performance.now();
  const loadBaseMaps = async () => {
    const from = performance.now();
    const [ng0Img, ngpImg, nightmareImg] = await Promise.all([
      pngSanitizerMod.loadPNG("./data/biome_maps/biome_map.png", { bitmap: false }),
      pngSanitizerMod.loadPNG("./data/biome_maps/biome_map_newgame_plus.png", { bitmap: false }),
      pngSanitizerMod.loadPNG("./data/biome_maps/biome_map_nightmare.png", { bitmap: false }).catch(() => null),
    ]);
    const applyGammaFix = (img: any) => {
      const data = img.data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0x40)
          data[i + 2] = 0x42;
      }
      return data;
    };
    biomeAssets = {
      ng0: applyGammaFix(ng0Img),
      ngp: applyGammaFix(ngpImg),
      nightmare: nightmareImg ? applyGammaFix(nightmareImg) : null,
    };
    if (!biomeAssets.ng0) throw new Error("[Telescope] Failed to load NG0 biome map");
    measure("base-maps", from);
  };
  const loadTimed = async (name: string, load: () => Promise<unknown>) => {
    const from = performance.now();
    await load();
    measure(name, from);
  };
  // Cached pixel scenes still need their materials and artwork. Install the
  // exact same catalogue before letting a restored map draw or accept clicks.
  const artwork = loadTimed("pixel-scenes", async () => {
    const { installPreparedScenes } = await preparedScenes;
    // Start the display atlas once here. The parallel-world workers only
    // place scenes and the art workers load their painter on first use.
    void pixelSceneMod.initPixelSceneTextures?.();
    await installPreparedScenes(pixelSceneMod, useRenderPerfGeneration());
    bindSceneInputs(pixelSceneMod, potionConfigMod);
  });
  // Failed assets may be retried by a later Generate or restored map.
  void artwork.catch(() => { presentationInit = null; });
  return { artwork, loadWang: () => loadTimed("wang-templates", () => loadWangTemplates(GENERATOR_CONFIG, pngSanitizerMod.loadPNG, background)), loadGenerator: async () => {
    // Search, labels and tooltips use Noitamap's localized dictionaries.
    // No placement callback consumes the standalone Telescope UI glossary.
    await loadBaseMaps();
    measure("assets", assetsStarted);
    await ensureTelescopeCacheVersion();
    measure("total", started);
    console.log("[Telescope] Initialization complete");
  } };
}

// ─── Generation ─────────────────────────────────────────────────────────────

/** Release large immutable scene tables only when leaving the dynamic map.
 * Reseeding keeps these workers warm; a later visit starts with a fresh pool. */
export function releaseParallelWorlds(): void {
  parallelWorldWorkerPool.dispose();
  parallelWorldWorkerPool = createWorldPool();
}

/** A published Daily can prepare the same worker the next custom seed will use.
 * Only this cancellable job owns its initialization. It leaves the Daily's
 * page thread, renderer and generation queue available for navigation. */
export async function warmGenerationWorker(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (typeof Worker === 'undefined') return;
  console.info('[Dynamic warmup] Starting generation worker');
  await parallelWorldWorkerPool.run({
    pw: 0, fullPixels: useRenderPerfGeneration(), gameMode: 'normal',
    prepareOnly: true, warmLayout: true,
  }, undefined, signal);
  console.info('[Dynamic warmup] Generation worker ready');
}

/** Load side-world worker assets concurrently with the main thread. Single-world
 * callers (including the baker) do not allocate the extra scene tables. */
export function prewarmParallelWorlds(worlds: number[] = [-1, 0, 1]): void {
  if (typeof Worker === "undefined" || !worlds.some(pw => pw !== 0)) return;
  // The worker has its own compact template directory. It can initialize
  // while the viewer verifies the much larger artwork catalog.
  void parallelWorldWorkerPool.prewarm(useRenderPerfGeneration())
    .catch(error => console.warn("[Telescope] Side-world prewarm unavailable:", error));
}

/**
 * Run the full telescope generation pipeline for a given seed.
 *
 * @param opts.seed — The seed number
 * @param opts.ngPlus — NG+ count (default 0)
 * @param opts.dailySeed — If true, force all unlocks ON
 * @param opts.parallelWorlds — Horizontal PW indices to scan (default [-1, 0, 1])
 */
export async function generateDynamicMap(opts: GenerateOptions): Promise<GenerationResult> {
  opts.signal?.throwIfAborted();
  // A generation may resume after navigation while its assets/tiles awaited.
  // Keep its original pool so disposal rejects late dispatch rather than
  // starting workers in the new pool after the dynamic map has closed.
  const workerPool = parallelWorldWorkerPool;
  prewarmParallelWorlds(opts.parallelWorlds ?? captureWorlds(opts.gameMode, (opts.ngPlus ?? 0) > 0));
  await initTelescope({ workerLayout: !!opts.workerLayout, background: opts.workerLayout === 'required' });

  return runGenerationTask(() => generatePreparedMap(opts, workerPool));
}

async function generatePreparedMap(opts: GenerateOptions, workerPool: ParallelWorldWorkerPool): Promise<GenerationResult> {
  opts.signal?.throwIfAborted(); // A request can be cancelled while queued.
  const skyStartedAt = opts.skyStartedAt ?? Date.now();
  const seed = opts.seed;
  const ngPlus = opts.ngPlus ?? 0;
  const dailySeed = opts.dailySeed ?? false;
  const parallelWorlds = opts.parallelWorlds ?? captureWorlds(opts.gameMode, (opts.ngPlus ?? 0) > 0);
  const gameMode = opts.gameMode ?? "normal";
  const isNGP = ngPlus > 0;

  console.log(
    `[Telescope] Generating: seed=${seed}, NG+=${ngPlus}, daily=${dailySeed}, PWs=${parallelWorlds.join(",")}`,
  );
  const t0 = performance.now();

  // Set unlocks:
  //   daily seed                -> ALL unlocked (locked-in for daily fairness)
  //   opts.unlocks == null      -> ALL unlocked (no URL param, no mod data
  //                                — match telescope's native default so
  //                                fresh visitors see the same wand contents
  //                                they would in standalone telescope)
  //   opts.unlocks == []        -> NOTHING unlocked (explicit empty list)
  //   opts.unlocks = [keys...]  -> exactly those keys unlocked (mod source)
  if (dailySeed || opts.unlocks == null) {
    setUnlocks(Object.keys(UNLOCKABLES));
  } else {
    setUnlocks(opts.unlocks);
  }

  // World dimensions
  const worldSize = getWorldSize(isNGP, gameMode);
  const worldCenter = getWorldCenter(isNGP, gameMode);
  const useNGPDimensions = isNGP || gameMode === "nightmare";
  const w = useNGPDimensions ? BIOME_CONFIG.W_NGP : BIOME_CONFIG.W_NG0;
  const h = useNGPDimensions ? BIOME_CONFIG.H_NGP : BIOME_CONFIG.H_NG0;
  const base = isNGP ? biomeAssets.ngp : gameMode === "nightmare" ? biomeAssets.nightmare : biomeAssets.ng0;

  if (!base) throw new Error("[Telescope] Biome map assets not loaded");

  // Step 1: Generate biome data
  const biomeData = generateBiomeData(seed, ngPlus, gameMode, base, w, h);
  restoreNGPlusTerrainCells(ngPlus, biomeData);

  // Debug: Log all unique colors to see if they match constants
  const uniqueColors = new Set(Array.from(biomeData.pixels));
  console.log(
    "[Telescope Debug] Unique colors in biomeData:",
    Array.from(uniqueColors).map((c: any) => "0x" + (c >>> 0).toString(16).padStart(8, "0")),
  );

  // Fix: Ensure alpha is set. The library might return signed or unsigned depending on bits.
  for (let i = 0; i < biomeData.pixels.length; i++) {
    biomeData.pixels[i] = (biomeData.pixels[i] | 0xff000000) >>> 0;
  }

  // Step 1b: Populate the shimmed app's recolorOffscreen canvas.
  // Each pixel at (chunkX, chunkY) holds the background color for that chunk.
  {
    const recolorCanvas = document.createElement("canvas");
    recolorCanvas.width = w;
    recolorCanvas.height = h;
    const ctx = recolorCanvas.getContext("2d")!;
    const id = ctx.createImageData(w, h);

    // The library's app.recolorOffscreenBuffer is RGB only (stride 3)
    const outBuffer = new Uint8Array(w * h * 3);

    const surfaceBiomes = [0x1133f1, 0xf7cf8d, 0x36d517, 0xd6d8e3, 0xcc9944, 0x48e311];
    const surfaceLevel = 14;
    for (let i = 0; i < biomeData.pixels.length; i++) {
      let color = biomeData.pixels[i] & 0xffffff;
      const isSurface = surfaceBiomes.includes(color);
      if (BIOME_COLOR_LOOKUP[color]) {
        if (isSurface && i > w * surfaceLevel) {
          color = BIOME_COLOR_LOOKUP[color];
        } else if (isSurface) {
          const depthFactor = Math.min(Math.floor(i / w) / surfaceLevel, 1);
          const r = 0x87 + (0xbb - 0x87) * depthFactor;
          const g = 0xce + (0xdd - 0xce) * depthFactor;
          color = (r << 16) | (g << 8) | 0xeb;
        } else {
          color = BIOME_COLOR_LOOKUP[color];
        }
      }

      const r = (color >> 16) & 0xff;
      const g = (color >> 8) & 0xff;
      const b = color & 0xff;

      id.data[i * 4] = r;
      id.data[i * 4 + 1] = g;
      id.data[i * 4 + 2] = b;
      id.data[i * 4 + 3] = 255;

      outBuffer[i * 3] = r;
      outBuffer[i * 3 + 1] = g;
      outBuffer[i * 3 + 2] = b;
    }
    ctx.putImageData(id, 0, 0);
    telescopeApp.recolorOffscreen = recolorCanvas;
    telescopeApp.recolorOffscreenBuffer = outBuffer;
    telescopeApp.w = w;
    telescopeApp.h = h;
    telescopeApp.ngPlusCount = ngPlus;
    telescopeApp.gameMode = gameMode;
    telescopeApp.biomeData = biomeData;

    // Populate heaven recolor buffer (from top row of main recolor, matching app.js logic)
    if (biomeData.heavenPixels) {
      const heavenCanvas = document.createElement("canvas");
      heavenCanvas.width = w;
      heavenCanvas.height = h;
      const ctxH = heavenCanvas.getContext("2d")!;
      const heavenId = ctxH.createImageData(w, h);
      const heavenBuffer = new Uint8Array(w * h * 3);
      for (let i = 0; i < biomeData.heavenPixels.length; i++) {
        // Use top row pixels of main recolor map for heaven (same as app.js)
        heavenId.data[i * 4] = id.data[(i * 4) % (w * 4)];
        heavenId.data[i * 4 + 1] = id.data[(i * 4 + 1) % (w * 4)];
        heavenId.data[i * 4 + 2] = id.data[(i * 4 + 2) % (w * 4)];
        heavenId.data[i * 4 + 3] = 255;
        heavenBuffer[i * 3] = id.data[(i * 4) % (w * 4)];
        heavenBuffer[i * 3 + 1] = id.data[(i * 4 + 1) % (w * 4)];
        heavenBuffer[i * 3 + 2] = id.data[(i * 4 + 2) % (w * 4)];
      }
      ctxH.putImageData(heavenId, 0, 0);
      telescopeApp.recolorOffscreenHeaven = heavenCanvas;
      telescopeApp.recolorOffscreenHeavenBuffer = heavenBuffer;
    }

    // Populate hell recolor buffer
    if (biomeData.hellPixels) {
      const hellCanvas = document.createElement("canvas");
      hellCanvas.width = w;
      hellCanvas.height = h;
      const ctxHe = hellCanvas.getContext("2d")!;
      const hellId = ctxHe.createImageData(w, h);
      const hellBuffer = new Uint8Array(w * h * 3);
      for (let i = 0; i < biomeData.hellPixels.length; i++) {
        const hColor = biomeData.hellPixels[i] & 0xffffff;
        const recolor = BIOME_COLOR_LOOKUP[hColor] || hColor;
        const hr = (recolor >> 16) & 0xff;
        const hg = (recolor >> 8) & 0xff;
        const hb = recolor & 0xff;
        hellId.data[i * 4] = hr;
        hellId.data[i * 4 + 1] = hg;
        hellId.data[i * 4 + 2] = hb;
        hellId.data[i * 4 + 3] = 255;
        hellBuffer[i * 3] = hr;
        hellBuffer[i * 3 + 1] = hg;
        hellBuffer[i * 3 + 2] = hb;
      }
      ctxHe.putImageData(hellId, 0, 0);
      telescopeApp.recolorOffscreenHell = hellCanvas;
      telescopeApp.recolorOffscreenHellBuffer = hellBuffer;
    }
  }

  const perks: Record<string, any> = {}; // No perks active by default
  // Split parallel worlds into main (0) and background (-1, 1, etc)
  const mainWorlds = parallelWorlds.filter((w) => w === 0);
  const backgroundWorlds = parallelWorlds.filter((w) => w !== 0);

  // Reuse isolated workers across seeds. They prepare immutable scenes directly
  // from the compact asset pack while the main thread initializes, avoiding
  // hundreds of MB of main-thread structured cloning per seed.
  const basicInput = (pw: number) => ({
    biomeData, seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes: false, dailySeed,
  });
  const baseRequest = (pw: number) => ({
    ...basicInput(pw), unlocks: dailySeed || opts.unlocks == null ? null : opts.unlocks, fullPixels: useRenderPerfGeneration(),
    ...(pw === 0 && { recolor: { w, h, recolorOffscreenBuffer: telescopeApp.recolorOffscreenBuffer,
      recolorOffscreenHeavenBuffer: telescopeApp.recolorOffscreenHeavenBuffer,
      recolorOffscreenHellBuffer: telescopeApp.recolorOffscreenHellBuffer } }),
  });

  const compile = opts.onInventory && !isNGP && !dailySeed && gameMode === 'normal' && useRenderPerfGeneration() &&
    mainWorlds.length === 1 && backgroundWorlds.length === 2 && backgroundWorlds.every(pw => Math.abs(pw) === 1);
  const compileInput = (pw: number) => ({ ...baseRequest(pw), worldCenter, worldSize, pillarFlags: opts.pillarFlags });
  let early: ReturnType<ParallelWorldWorkerPool['startCompiledLayout']>;
  // Step 2: Generate tiles
  let layout: Awaited<ReturnType<ParallelWorldWorkerPool["runLayout"]>> | undefined;
  if (opts.workerLayout) {
    try {
      const input = { pw: 0, fullPixels: useRenderPerfGeneration(),
        pixels: biomeData.pixels, w, h, seed, ngPlus, gameMode, prepareSnapshot: !!opts.onInventory };
      if (compile) {
        const order = [0, ...backgroundWorlds];
        early = workerPool.startCompiledLayout(input, order.map(compileInput), opts.signal,
          () => opts.markerPorts?.(order, worldCenter));
      }
      layout = await (early?.layout ?? workerPool.runLayout(input, opts.signal));
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (opts.workerLayout === 'required') throw error;
      console.warn("[Telescope] Layout worker unavailable, using the local generator:", error);
      await initTelescope();
    }
  }
  const tileLayers: TileLayer[] = layout?.layers ?? await generateBiomeTiles(
    biomeData.pixels, w, h, GENERATOR_CONFIG, seed, ngPlus, 0, gameMode, createGenerationCheckpoint(opts.signal),
  );
  // A linked layout has already yielded to the workers. Dispatch
  // terrain on receipt, then give input its turn at the next checkpoint.
  if (!early || !layout) await yieldGenerationTask(opts.signal);

  // Initialize pixel scene caches on each layer
  for (const layer of tileLayers) {
    layer.pixelScenesByPW = {};
  }

  opts.signal?.throwIfAborted();
  opts.onTerrainReady?.({ seed, gameMode, ngPlus, isNGP, worldSize, worldCenter,
    tileLayers, biomeData, parallelWorlds, ...(layout?.packedFills && { packedFills: layout.packedFills }) });
  const elevatorColumns = bottomElevatorColumns(tileLayers, biomeData.pixels, worldSize);

  // Step 3: Prescan spawn functions (once per seed, reused across PWs)
  const tileSpawns: WorkerSpawns = layout?.spawns ?? prescanSpawnFunctions(tileLayers, isNGP, gameMode);
  await yieldGenerationTask(opts.signal);

  // Step 4: Scan each PW
  const poisByPW: Record<string, POI[]> = {};
  const pixelScenesByPW: Record<string, PixelScene[]> = {};

  // Pre-load telescope modules needed for wand naming (avoid repeated dynamic imports in loop)
  const telescopeMods = await loadTelescopeModules();
  opts.signal?.throwIfAborted();

  const world = { seed, gameMode, ngPlus, isNGP, dailySeed, worldSize, worldCenter, biomeData,
    parallelWorlds, poisByPW, pixelScenesByPW };

  const worldInput = (pw: number) => ({ ...basicInput(pw), elevatorColumns });
  const request = (pw: number) => ({ ...baseRequest(pw), tileSpawns, elevatorColumns });
  if (opts.onInventory && layout && compile) {
    try {
      // Wire order is stable even if a side scan completes first. The same
      // pages go straight to the marker index, cache and interaction model.
      const packets = [0, ...backgroundWorlds].map(async (pw, i) => {
        const packet = await (early?.packets[i] ?? workerPool.compile({ ...compileInput(pw), tileSpawns, elevatorColumns,
          prepareSnapshot: !!layout.snapshot }, opts.signal));
        opts.signal?.throwIfAborted();
        opts.onSceneBatch?.(tileLayers, packet.pixelScenes);
        return packet;
      });
      const inventory = await waitForGenerationWork(assembleInventory(packets, restoreSceneImages, opts.signal,
        layout.snapshot && { port: layout.snapshot, layers: tileLayers.length }), opts.signal);
      opts.signal?.throwIfAborted();
      const eyes = eyeMessages(world);
      opts.onInventory(inventory);
      performance.mark?.('noitamap.world.compiled');
      return { ...world, skyStartedAt, startingLoadoutVersion: 1, calendar: { ...telescopeMods.settingsMod.appSettings.date },
        tileLayers, eyes, poisByPW: inventory.poisByPW, pixelScenesByPW: inventory.pixelScenesByPW };
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (opts.workerLayout === 'required') throw error;
      console.warn('[Telescope] Compiled world unavailable, retrying ordinary scans:', error);
    }
  }
  const scanOnWorker = (pw: number) => workerPool.run(request(pw), undefined, opts.signal);
  const centerScan = layout && mainWorlds.length ? scanOnWorker(0).catch(error => {
    opts.signal?.throwIfAborted();
    if (opts.workerLayout === 'required') throw error;
    console.warn("[Telescope] Center-world worker unavailable, using the local scanner:", error);
    return undefined;
  }) : undefined;
  const workerPromises = backgroundWorlds.map(scanOnWorker);
  // Observe failures immediately: workers can now finish while the UI runs
  // between main-world stages. Still propagate the failure at the join below.
  const workerResultsReady = Promise.all(workerPromises);
  void workerResultsReady.catch(() => {});

  // Keep each deterministic scan intact; return to the browser between planes.
  for (const pw of mainWorlds) {
    const pwKey = `${pw},0`; // vertical PW always 0 for noitamap

    const workerResult = centerScan && await waitForGenerationWork(centerScan, opts.signal);
    const scanned = workerResult ?? await scanWorldSpawns({ ...worldInput(pw), tileSpawns: unpackWorkerSpawns(tileSpawns) },
      { scanSpawnFunctions, getSpecialPoIs, addStaticPixelScenes }, () => yieldGenerationTask(opts.signal));
    pixelScenesByPW[pwKey] = scanned.pixelScenes;
    if (workerResult) restoreSceneImages(scanned.pixelScenes);
    if (gameMode === "nightmare" && !isNGP)
      scanned.pixelScenes.splice(scanned.surfaceSceneCount, 0,
        ...nightmarePitScenes(biomeData.pixels, worldSize, worldCenter, telescopeMods.genConfigMod.BIOME_COLOR_TO_NAME));

    poisByPW[pwKey] = correctWorldSpawns(scanned.pois, pw, world, opts, telescopeMods);
  }

  // Wait for background worlds to finish
  if (workerPromises.length > 0) {
    console.log(`[Telescope] Waiting for ${workerPromises.length} background parallel worlds...`);
    const workerResults = await waitForGenerationWork(workerResultsReady, opts.signal);
    opts.signal?.throwIfAborted();
    for (const res of workerResults) {
      const pwKey = `${res.pw},0`;
      poisByPW[pwKey] = correctWorldSpawns(res.pois, res.pw, world, opts, telescopeMods);
      if (res.pixelScenes) {
        // Worker stripped imgElement before postMessage to avoid FF's slow
        // structured clone of large per-scene byte arrays. Rehydrate from this
        // thread's PIXEL_SCENE_DATA so downstream code (compositing, etc) sees
        // the same shape as before.
        restoreSceneImages(res.pixelScenes);
        if (!pixelScenesByPW[pwKey]) pixelScenesByPW[pwKey] = [];
        pixelScenesByPW[pwKey] = pixelScenesByPW[pwKey].concat(res.pixelScenes);
      }
    }
  }

  completeWorldPlacements(world, opts, telescopeMods);

  const t1 = performance.now();
  console.log(`[Telescope] Generation complete in ${((t1 - t0) / 1000).toFixed(2)}s`);

  return finalizeGeneration({
    seed,
    gameMode,
    dailySeed,
    calendar: { ...telescopeMods.settingsMod.appSettings.date },
    skyStartedAt,
    startingLoadoutVersion: 1,
    ngPlus,
    isNGP,
    worldSize,
    worldCenter,
    tileLayers,
    biomeData,
    poisByPW,
    pixelScenesByPW,
    parallelWorlds,
  });
}
