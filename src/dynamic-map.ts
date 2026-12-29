import { provenance as sceneRevision } from "virtual:noitamap-telescope-asset-identity";
import { getDateAndTime } from './worldgen/generation-settings';
import { generationSeason, seasonalRevision } from './worldgen/generation-season';
import { telescopeCacheKey } from "./telescope/cache-identity";
import { warmMarkerWorker, discardMarkerWorker } from './telescope/marker-worker-client';
import { sceneArtists, releaseSceneArtists } from './telescope/scene-art-client';
import { primeEntranceLookup } from './telescope/mines-entrance';
import { previousTerrainSeed } from './opening-workers';
import { canRestoreOpeningTerrain, openDailyView, clearOpeningCamera, saveOpeningCamera, openingKey } from './telescope/opening-camera';
import { openingCameraQueue } from './telescope/opening-camera-queue';
import { prewarmLiquidOpening } from './liquids';
import { restingSurfaces } from './telescope/terrain-display';
import { restoreRecentSceneBitmaps } from './telescope/recent-scene-bitmaps';
import { releaseCpuTerrainWorkers } from './telescope/cpu-terrain-client';
import { dailyMapPrefix } from "./telescope/daily-bake-status";
import { NIGHTMARE_DEFAULT_SEED, type DynamicGameMode } from "./data_sources/tile_data";
import { isInstantTerrainEnabled, shouldUseBakedTerrain } from "./renderer_settings";
/**
 * dynamic-map.ts
 *
 * Orchestrates the complete dynamic map pipeline:
 *   1. Resolve seed (URL param → daily fetch → set URL)
 *   2. Check IndexedDB tile cache
 *   3. Load data.zip (browser-cached)
 *   4. Run telescope generation pipeline
 *   5. Cache result in IndexedDB
 *   6. Render tiles + POIs + pixel scenes onto OSD
 *   7. Index POIs into FlexSearch for dynamic search
 */

import { addBakedWorlds, beginDynamicRequest, dynamicRequestSignal, generationToken, type InitialDaily } from "./initial-daily";
import { fetchDailySeed, fetchPreviousDailySeed, isKnownCustomSeed } from "./data_sources/daily_seed";
import { parseURL, updateURLWithSeed, clearSeedParams } from "./data_sources/url";
import { getCachedGeneration, cacheGeneration, readAheadGeneration, type PreviousGeneration } from "./telescope/tile-cache";
import { generateDynamicMap, initTelescope, prewarmParallelWorlds, releaseParallelWorlds, restoreNGPlusTerrainCells, tryWorldSave, type GenerationResult } from "./telescope/telescope-adapter";
import { ensureTelescopeCacheVersion } from "./telescope/telescope-cache-version";
import { preloadTerrainModules, prewarmInstantTerrain, primeTerrainRestore, releaseInstantTerrainBackend } from "./telescope/instant-terrain-backend";
import { UNLOCK_KEYS } from "./unlocks";
import { scanEditedWorld, type EditedWorld } from './telescope/edited-world';
import { checkEditedSeed, coldDesktopLink, generationCacheKey, generationSettings, takeInitialGeneration } from "./initial-generation";
import { beginAltSeed, prewarmAlt, resetAltCache } from "./unlocks-toggle";
import { isLightMode } from "./light-mode";
import { isConstrainedConnection } from './map-connection';
import { skyMode } from './sky/modes';
import { clearSeededSky, showSeededSky, skyStartTime, setWeatherTerrain } from "./sky/layer";
import { createScenePrefetchGate } from "./telescope/scene-prefetch-gate";
import { backgroundAssetYield } from './telescope/background-idle';
import { createGenerationCheckpoint, yieldGenerationTask, yieldMapTask } from './telescope/generation-task';
import { projectCompiledSearch, type CompiledLabels } from './telescope/compiled-search';
import { appendSearchPOI, type WorldPOI } from './telescope/poi-inventory';
import { assignPoiIds } from './telescope/poi-ids';
import { limitMainWorldPOIs } from './telescope/world-coverage';
import { primeSearchText } from './search/world-search';
import { connectMarkerScans, primeMarkerRecords, loadMarkerAtlas, loadSpritesheetAndAtlas, startMarkerFeed } from './telescope/poi-spatial-index';
import { warmMarkerPainter } from './telescope/marker-art';
import { observeGenerationInput, useParallelPipeline } from './telescope/parallel-pipeline';
import { beginTransitionBackdrop } from './telescope/transition-backdrop';
import { NavigationUnderlay } from './telescope/navigation-underlay';
import { applyOrbCollection } from './telescope/orb-collection';
import { sendInventoryPages, type WorldInventory } from './telescope/world-inventory';
import { sharePOIPages, type SharedPOIPages } from './telescope/generation-page';
import {
  renderGenerationResult,
  clearDynamicOverlays,
  cancelPendingDynamicTerrain,
  hasDynamicOverlays,
  ensurePersistentBiomeBackgrounds,
  resetPersistentBiomeBackgrounds,
  prefetchAllSceneBitmaps,
  prepareInstantTerrainResources,
  prepareWorldArtwork,
  prewarmMapPresentation,
  prewarmGeneratedSceneModules,
  primeCachedPresentation,
} from "./telescope/telescope-osd-bridge";
import { probeBakedDZIs, isLocalBakeView, type BakedDziProbeResult, type BakedSky, type WorldRenderIds } from "./telescope/baked-dzi-loader";
import { perkNameKey } from "./telescope/perk-i18n";
import { gameTranslator } from "./game-translations/translator";

// ─── Types & state ───────────────────────────────────────────────────────────

declare global {
  interface Window {
    __noitamapSeedRecovery?: (signal: AbortSignal) => (error: unknown) => void;
  }
}

export interface DynamicMapOptions {
  /** A submitted number, distinct from a URL, mod handoff or Daily button. */
  fromSeedInput?: boolean;
  gameMode?: DynamicGameMode;
  ngPlus?: number;
  /** OSD viewer instance */
  viewer: any;
  onSeedFocus?: () => void;
  onSeedEdit?: (seed: number, bulk: boolean) => void | (() => void);
  /** Stage indexing concurrently with rendering. Visibility waits for onPOIsReady. */
  onPreparePOIs?: (pois: DynamicPOI[], world?: string, labels?: CompiledLabels) => void;
  /** Commit the search and interaction data for a successfully rendered world. */
  onPOIsReady?: (pois: DynamicPOI[]) => void;
  /** Invalidate outgoing interactions immediately, before seed resolution awaits network work. */
  onMapReplacementStart?: () => void;
  /** Covers the whole current request, including lookup, metadata and failures. */
  onRequestStateChange?: (pending: boolean) => void;
  /** The renderer is restoring an already generated seed. */
  onGenerationCacheHit?: () => void;
  /** Called when generation starts / ends (for loading indicator) */
  onLoadingChange?: (isLoading: boolean) => void;
  /** Called with the seed that was used (after resolution) */
  onSeedResolved?: (seed: number, isDaily: boolean) => void;
}

export interface DynamicPOI {
  id: string;
  type: string;
  item?: string;
  name?: string;
  pw: number;
  worldX: number;
  worldY: number;
  [key: string]: any;
}

async function publishSearchPOIs(result: GenerationResult, ready: NonNullable<DynamicMapOptions['onPOIsReady']>, token: number) {
  const output: WorldPOI[] = [];
  const checkpoint = createGenerationCheckpoint();
  for (const [world, pois] of Object.entries(result.poisByPW)) {
    const pw = Number.parseInt(world, 10);
    for (let start = 0; start < pois.length; start += 256) {
      const pause = checkpoint();
      if (pause) await pause;
      if (token !== generationToken) return;
      const end = Math.min(start + 256, pois.length);
      for (let i = start; i < end; ++i) appendSearchPOI(output, pw, pois[i], buildPOIName);
    }
  }
  ready(output as (WorldPOI & { id: string })[]);
}

let currentGameMode: DynamicGameMode = "normal";
let currentNGPlus = 0;
export function getCurrentNGPlus(): number { return currentNGPlus; }
let currentSeed: number | null = null;
let skySelectedAt = 0;
let currentIsDaily: boolean = false;
let currentUnlocksKey: string | null = null;
let currentAllowsBaked: boolean | null = null;
let lastResult: GenerationResult | null = null;
let completedLive: PreviousGeneration | undefined;
let cancelReadAhead: (() => void) | undefined;
let dynamicRendered: boolean = false;
let scenePrefetchLifetime: AbortController | undefined;
/** Get the seed currently displayed on the dynamic map */
export function getCurrentDynamicSeed(): number | null {
  return currentSeed;
}

/** Only a completed presentation can make Generate a no-op. */
export function getCompletedDynamicSeed(): number | null {
  return dynamicRendered ? currentSeed : null;
}

export function getCurrentIsDaily(): boolean {
  return currentIsDaily;
}

export function getLastGenerationResult(): GenerationResult | null {
  return lastResult;
}

let entryOwner: AbortSignal | undefined;

/** Focus can warm the existing worker pool after a live restore. Only an
 * edit supplies a seed. The Daily and baked paths still wait for an edit. */
export function prepareSeedEntry(viewer: any, baked: boolean, seed?: number, bulk = false) {
  if (seed === undefined && (baked || currentIsDaily)) return;
  if (!dynamicRendered || currentGameMode !== 'normal' || currentNGPlus || isLightMode() ||
      !isInstantTerrainEnabled() || !useParallelPipeline() || isConstrainedConnection() ||
      document.hidden || navigator.onLine === false) return;
  const signal = dynamicRequestSignal();
  if (!signal.aborted && !baked && seed !== undefined) checkEditedSeed(viewer, seed, settings => {
    if (signal.aborted || currentIsDaily || settings.lightMode || !isInstantTerrainEnabled() ||
        !isKnownCustomSeed(seed) || navigator.hardwareConcurrency < 8 ||
        isConstrainedConnection() || navigator.onLine === false) return;
    return scanEditedWorld(seed, settings);
  }, bulk);
  if (signal.aborted) return;
  if (signal === entryOwner) {
    // Aborting an in-flight scan can retire a worker. The next valid
    // edit may refill the pool, which otherwise stays warm across edits.
    if (!baked && seed !== undefined) prewarmParallelWorlds();
    return;
  }
  entryOwner = signal;
  // Let focus and the caret paint before starting extra workers.
  const start = () => {
    if (signal.aborted || signal !== entryOwner) return;
    if (document.hidden || isConstrainedConnection() || navigator.onLine === false) {
      entryOwner = undefined;
      return;
    }
    // A restored seed needs no generator or painters until a different
    // seed is requested. Prepare those missing modules while the field is active.
    if (!baked) {
      if (!sceneArtists(false)) sceneArtists()?.primeEntrance();
      prewarmParallelWorlds();
      // A restored display can own a terrain worker that has only ever
      // read cached textures. Load its generator modules without a seed.
      preloadTerrainModules();
      warmMarkerWorker('generated');
      return;
    }
    void initTelescope({ background: true, workerLayout: true }).catch(() => {
      if (entryOwner === signal) entryOwner = undefined;
    });
    prewarmParallelWorlds();
    void prewarmMapPresentation('normal', !!(viewer.viewer ?? viewer).__regularBackground);
    preloadTerrainModules();
    void prewarmInstantTerrain({ workerOnly: true });
    // Start the stamp lookup import in the page realm too. It only needs
    // the installed archive hooks and never reads an unsubmitted seed.
    void primeEntranceLookup().catch(() => {});
    const osd = viewer.viewer ?? viewer;
    if (osd.viewport?.getZoom?.(true) * osd.drawer?.canvas?.width < .04)
      void loadSpritesheetAndAtlas().then(({ spritesheet }) => warmMarkerPainter(spritesheet, signal)).catch(() => {});
    warmMarkerWorker();
    sceneArtists()?.primeEntrance();
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 100 });
  else setTimeout(start, 0);
}

// ─── Background comparison-seed prewarm (seed report) ────────────────────────

/** Cache key for a daily-style (all-unlocks) generation of `seed`. Must match
 *  the key the live daily render writes (including the light-mode suffix) so
 *  the seed-report comparison lookup hits. Dailies always render all-unlocked,
 *  so the unlock portion is always "all". */
export function dailyCacheKey(seed: number): string {
  return generationCacheKey(seed, `all${isLightMode() ? "|lm" : ""}|p-`, currentGameMode === "normal", currentGameMode, currentNGPlus);
}

// Dedupe concurrent requests for the same seed; serialize the heavy
// generations so at most one background gen runs at a time.
const pendingSeedCaches = new Map<string, Promise<boolean>>();
let bgGenChain: Promise<unknown> = Promise.resolve();

/**
 * Ensure a seed's POIs are generated and cached in IndexedDB for the seed
 * report's background comparison. Never renders and never reads the live map's
 * OSD state, so it is safe once the current map has settled (the seed report
 * calls it only after indexing is "ready"). Resolves true when the seed is
 * cached (already present or freshly generated), false on failure.
 */
export function ensureSeedCached(seed: number, isDaily: boolean): Promise<boolean> {
  const lightMode = isLightMode();
  const gameMode = currentGameMode, ngPlus = currentNGPlus;
  const daily = isDaily && gameMode === "normal";
  const key = generationCacheKey(seed, `all${lightMode ? "|lm" : ""}|p-`, daily, gameMode, ngPlus);
  const calendar = getDateAndTime(), season = generationSeason(calendar);
  const pendingKey = seasonalRevision(key, season);
  const existing = pendingSeedCaches.get(pendingKey);
  if (existing) return existing;

  const run = (async (): Promise<boolean> => {
    try {
      if (await getCachedGeneration(key, undefined, season)) return true;
    } catch {
      /* cache read failed - fall through and regenerate */
    }

    const gen = bgGenChain.then(async () => {
      return generateDynamicMap({
        workerLayout: typeof Worker !== "undefined",
        seed,
        calendar,
        ngPlus,
        dailySeed: daily,
        gameMode,
        unlocks: null,
        parallelWorlds: lightMode ? [0] : undefined,
      });
    });
    // Keep the serial chain alive even if this generation throws.
    bgGenChain = gen.catch(() => undefined);

    const result = await gen;
    if (!result) return false;
    await cacheGeneration(key, seed, result);
    return true;
  })()
    .catch((e) => {
      console.warn(`[DynamicMap] ensureSeedCached(${seed}) failed:`, e);
      return false;
    })
    .finally(() => {
      pendingSeedCaches.delete(pendingKey);
    });

  pendingSeedCaches.set(pendingKey, run);
  return run;
}

// ─── Seed resolution ─────────────────────────────────────────────────────────

/**
 * Work out which seed to use based on URL params.
 * - ?se=<num> present → use that exact seed; ?ds=1 preserves daily mode
 * - ?ds=1 without ?se → fetch today's seed and pin it in the URL
 * - Neither present → treat as daily seed (fetch + set both params)
 */
export async function resolveSeed(isCurrent = () => true, requirePublishedDaily = false, startupSeed?: Promise<number>, gameMode: DynamicGameMode = "normal"): Promise<{ seed: number; isDaily: boolean }> {
  const urlState = parseURL();
  if (gameMode === "nightmare") {
    const seed = urlState.seed ?? NIGHTMARE_DEFAULT_SEED;
    if (isCurrent()) updateURLWithSeed(seed, false);
    return { seed, isDaily: false };
  }

  if (urlState.seed !== undefined) {
    // Shared daily links must keep their explicit seed even after rollover.
    // ds controls generation mode; it never overrides an explicit identity.
    return { seed: urlState.seed, isDaily: !!urlState.dailySeed };
  }

  // No seed identity: daily-only links and the default map resolve today.
  // A failed lookup must never invent a seed and label it as today's Daily.
  // Leave the URL unchanged so retry can resolve the published seed.
  const seed = await (startupSeed ?? fetchDailySeed(requirePublishedDaily));
  if (isCurrent()) updateURLWithSeed(seed, true);
  return { seed, isDaily: true };
}

// ─── Main pipeline ───────────────────────────────────────────────────────────

/**
 * Run the full dynamic map pipeline for a given seed.
 * Safe to call multiple times — clears previous overlays first.
 */
export async function runDynamicMap(
  seed: number,
  isDailyParam: boolean,
  opts: DynamicMapOptions,
): Promise<GenerationResult | null> {
  const myToken = beginDynamicRequest();
  let releaseBackdrop: (() => void) | undefined;
  try {
    opts.onRequestStateChange?.(true);
    if (myToken !== generationToken) return null;
    if (!isDailyParam && currentSeed !== null && currentSeed !== seed && !opts.ngPlus &&
        (opts.gameMode ?? 'normal') === 'normal' && !isLightMode() && useParallelPipeline())
      releaseBackdrop = beginTransitionBackdrop(opts.viewer, dynamicRequestSignal(), NavigationUnderlay.forTransition);
    return await runDynamicMapRequest(seed, isDailyParam, opts, myToken);
  } finally {
    releaseBackdrop?.();
    if (myToken === generationToken) opts.onRequestStateChange?.(false);
  }
}

async function runDynamicMapRequest(
  seed: number,
  isDailyParam: boolean,
  opts: DynamicMapOptions,
  myToken: number,
  initialDaily?: InitialDaily,
): Promise<GenerationResult | null> {
  const { viewer, onLoadingChange, onPOIsReady, onSeedResolved } = opts;
  const signal = dynamicRequestSignal();
  const recoverImport = opts.fromSeedInput ? window.__noitamapSeedRecovery?.(signal) : undefined;
  const runStarted = performance.now();
  scenePrefetchLifetime?.abort();
  scenePrefetchLifetime = undefined;
  const gameMode = opts.gameMode ?? "normal";
  if (gameMode === "nightmare" && parseURL().dailySeed) updateURLWithSeed(seed, false);
  const ngPlus = gameMode === "nightmare" ? 0 : opts.ngPlus ?? 0;
  const modeChanged = currentGameMode !== gameMode || ngPlus !== currentNGPlus;
  const calendar = getDateAndTime(), season = generationSeason(calendar);
  const seasonChanged = !!lastResult?.tileLayers?.length && !!lastResult.calendar &&
    generationSeason(lastResult.calendar) !== season;
  const changingWorld = currentSeed !== null && (modeChanged || seed !== currentSeed);
  if (modeChanged || seed !== currentSeed || !skySelectedAt) {
    skySelectedAt = Date.now();
  }
  const modeSky = skyMode(gameMode, ngPlus);
  clearOpeningCamera(viewer);
  beginAltSeed(seed, gameMode, ngPlus, calendar);
  opts.onMapReplacementStart?.();
  if (myToken !== generationToken) return null;

  const publishedMode = ngPlus <= 1 && (gameMode !== "nightmare" || seed === NIGHTMARE_DEFAULT_SEED);
  const routeSearch = window.location.search;
  const noBaked = !publishedMode || !shouldUseBakedTerrain(routeSearch);
  if (noBaked) showSeededSky(viewer, seed, ngPlus, skySelectedAt, undefined, modeSky);
  // These changes already require replacement, before Daily detection can
  // await the network. On a different seed, remove its foreground in the same input task.
  const retiredEarly = modeChanged || seed !== currentSeed || currentAllowsBaked !== !noBaked || !dynamicRendered;
  if (retiredEarly) {
    dynamicRendered = false; // returning to this seed must restart its stopped renderer
    if (changingWorld) {
      clearDynamicOverlays(viewer, !modeChanged && gameMode === 'normal' && ngPlus === 0);
    } else cancelPendingDynamicTerrain();
  }
  if (noBaked && isInstantTerrainEnabled()) {
    prewarmMapPresentation(ngPlus ? "ng-plus" : gameMode, (viewer.viewer ?? viewer).__regularBackground);
  }
  async function prepareArtwork() {
    const start = performance.now();
    await initTelescope({ presentationOnly: true });
    if (myToken === generationToken)
      console.log(`[DynamicMap] Presentation assets: ${((performance.now() - start) / 1000).toFixed(2)}s`);
  }
  // Explicit live GPU requests need these assets regardless of daily identity.
  // Capture rejection immediately; an obsolete request may never await this work.
  const earlyInit = noBaked && isInstantTerrainEnabled()
    ? prepareArtwork().then(() => null, error => ({ error }))
    : null;

  // Auto-detect daily seed: if not explicitly daily, compare against today's daily.
  // This handles the mod sending ?se=<seed> without ds=1 when the player is on a daily run.
  let isDaily = gameMode === "normal" && (isDailyParam || isLocalBakeView());
  // A known custom number can leave Daily immediately. For an unknown pair
  // overlap the reads and use the same answer for loadout and baked routing.
  const submitted = opts.fromSeedInput && !isDaily && gameMode === "normal";
  const custom = submitted && isKnownCustomSeed(seed);
  const previous = submitted && !custom && !noBaked ? fetchPreviousDailySeed().catch(() => null) : null;
  let today = initialDaily?.today;
  if (!isDaily && !custom && gameMode === "normal") {
    try {
      today ??= fetchDailySeed();
      const dailySeed = await today;
      if (myToken !== generationToken) return null;
      if (dailySeed === seed) {
        isDaily = true;
        console.log(`[DynamicMap] Seed ${seed} matches today's daily seed, auto-detecting as daily`);
        // Update URL to reflect daily status so the UI shows correctly on reload
        updateURLWithSeed(seed, true);
      }
    } catch {
      // Daily seed fetch failed — continue as non-daily
    }
  }
  if (myToken !== generationToken) return null;

  // Read unlock state from URL (caches to localStorage automatically).
  // The shareable shorthand tokens (`u=all`, `u=none`) override the mod
  // list — `none` means "render with nothing unlocked", `all` means default.
  const allUnlocked = (isDaily || gameMode === "nightmare") && publishedMode &&
    (!noBaked || shouldUseBakedTerrain(routeSearch, 'loadout'));
  const { unlocks, lightMode, pillarFlags, unlockKey } = generationSettings(allUnlocked);

  // A daily button can leave a forced live preview of the very same seed.
  // Its baked/live route is part of presentation identity, not the geometry
  // cache key: the existing pixels must not suppress the baked-map probe.
  if (!modeChanged && !seasonChanged && seed === currentSeed && unlockKey === currentUnlocksKey && isDaily === currentIsDaily
    && currentAllowsBaked === !noBaked && dynamicRendered && hasDynamicOverlays()) {
    console.log(`[DynamicMap] Seed ${seed} is already active with same unlocks, skipping redundant render.`);
    // Still re-emit POIs so search is populated (it may have been cleared)
    if (onPOIsReady && lastResult) {
      await publishSearchPOIs(lastResult, onPOIsReady, myToken);
      if (myToken !== generationToken) return null;
    }
    onLoadingChange?.(false);
    setWeatherTerrain(viewer, lastResult);
    return lastResult;
  }

  // The requested identity changes before assets/rendering finish. Until the
  // replacement completes, lastResult still belongs to the outgoing map.
  dynamicRendered = false;

  // Daily detection can also change the renderer for the same seed. Stop its
  // old requests before preparing the replacement resources.
  if (!retiredEarly) cancelPendingDynamicTerrain();

  onLoadingChange?.(true);

  // Both startup and Regular desktop switches yield to publication or
  // storage. Queue that I/O before the next full background repaint.
  const liveSwitch = changingWorld && !isDaily && !lightMode && gameMode === 'normal' &&
    ngPlus === 0 && useParallelPipeline();
  if ((currentSeed !== null && !liveSwitch) || !isInstantTerrainEnabled()) await new Promise(r => setTimeout(r, 0));
  if (myToken !== generationToken) return null;

  // The initial viewer may already have queued the validated Daily layers.
  // Every other route probes here before starting the live renderer.
  let bakedAlreadyPainted = false;
  let dailyView: ReturnType<typeof openDailyView>;
  // ?nb=1 disables the baked fast path entirely. The bake page uses it so a
  // re-bake of an already-deployed seed still runs a real local generation
  // (the export hooks need live tileLayers, which the baked path never has).
  // Once a verified bake supplies terrain, a failed POI read can leave its
  // tiles on screen. A Regular Daily without usable tiles can render its seed.
  let bakeOnly = gameMode === "nightmare" && !noBaked;
  const bakedProbePromise: Promise<{ probe: BakedDziProbeResult; generation: GenerationResult | null } | null> = (async () => {
    try {
      if (noBaked || custom) return null;
      // Resolve the prefix with minimal round-trips. fetchDailySeed is already
      // cached (resolveSeed + the fast-path pre-warm), so this is usually free;
      // the previous-daily lookup (an extra request) only fires when the seed
      // isn't today's — keeping the common daily overlay off that RTT.
      let prefix: import("./telescope/baked-dzi-loader").BakedMapPrefix | null =
        gameMode === "nightmare" ? "nightmare" : isLocalBakeView() ? dailyMapPrefix("daily", ngPlus) : null;
      const todayDaily = prefix ? null : await (today ?? fetchDailySeed()).catch(() => null);
      if (!prefix && todayDaily !== null && seed === todayDaily) {
        prefix = dailyMapPrefix("daily", ngPlus);
      } else if (!prefix) {
        const prevDaily = await (previous ?? fetchPreviousDailySeed()).catch(() => null);
        if (prevDaily !== null && seed === prevDaily) prefix = dailyMapPrefix("previous-daily", ngPlus);
        if (!prefix && isDaily && ngPlus === 1 && (todayDaily === null || prevDaily === null)) bakeOnly = true;
      }
      if (!prefix || myToken !== generationToken) return null;
      bakeOnly = gameMode === "nightmare" || ngPlus === 1 || isLocalBakeView();
      // Fetch the reader alongside the manifests. Each publication selects
      // its metadata format before any large response is requested.
      const worlds: ("left" | "middle" | "right")[] = lightMode ? ["middle"] : ["left", "middle", "right"];
      const reader = import("./telescope/baked-generation");
      void reader.catch(() => {}); // A cancelled or unavailable bake may never join.
      const needsRevision = prefix === "nightmare" || ngPlus === 1;
      const initial = prefix === "daily" || prefix === "ng-plus-daily" ? await initialDaily?.tiles : null;
      if (myToken !== generationToken) return null;
      const startSky = (bakedSeed: number, sky: BakedSky, stamp?: string) => {
        if (sky.skyStartedAt !== undefined && myToken === generationToken)
          showSeededSky(viewer, bakedSeed, ngPlus, skyStartTime(sky, stamp, skySelectedAt), sky.skyOverviewUrl, modeSky);
      };
      let probe = initial ?? await probeBakedDZIs(prefix, seed, undefined, startSky);
      if (!probe.baked && !probe.unpublishedNGPlus && !probe.incompatiblePlacements && myToken === generationToken)
        probe = await probeBakedDZIs(prefix, seed, AbortSignal.timeout(15000), startSky);
      if (myToken !== generationToken) return null;
      if (!probe.baked) {
        // An NG+1 Daily can be opened before the independent baker publishes it.
        // Partial publications and failed POI reads keep their baked ownership.
        if (probe.incompatiblePlacements && !isLocalBakeView()) bakeOnly = false;
        if (ngPlus === 1 && probe.unpublishedNGPlus) bakeOnly = false;
        return { probe, generation: null };
      }
      bakeOnly = true;
      if (myToken === generationToken) {
        if (!initial?.baked) {
          clearDynamicOverlays(viewer);
          addBakedWorlds(viewer, probe, myToken);
        }
        bakedAlreadyPainted = true;
        // Mark the displayed terrain as baked while its metadata loads.
        window.dispatchEvent(new CustomEvent("bakedSeedChange", { detail: {
          baked: true, fullPixelsBaked: probe.fullPixelsBaked,
        } }));
        onLoadingChange?.(false);
      }
      const publishedRevision = probe.worldRenderIds ?? probe.renderId;
      const namedWorlds = ['left', 'middle', 'right'] as const;
      const publishedTimes: WorldRenderIds = {};
      for (const placement of probe.placements) {
        const world = namedWorlds[placement.pw + 1];
        if (world && placement.publication) publishedTimes[world] = placement.bust;
      }
      const times = Object.keys(publishedTimes).length ? publishedTimes : undefined;
      const packs = probe.generationPacks;
      const edges = ngPlus === 1 || probe.includesNightmareEdges === true;
      const readMetadata = async (revision?: string | WorldRenderIds, publicationTimes?: WorldRenderIds) => {
        const { fetchBakedGeneration } = await reader;
        if (signal.aborted) return null;
        return fetchBakedGeneration(prefix, worlds, seed, revision, { includesCaptureEdges: edges, publicationTimes, packs, signal });
      };
      const generationPromise = packs ? readMetadata(publishedRevision, times).catch(() => null)
        : needsRevision ? null : readMetadata(String(seed)).catch(() => null);
      // Start the optional dictionary read during metadata transfer. Adoption
      // waits for all three packs and the ordinary label + inventory checks.
      const key = isDaily && prefix === 'daily' && !lightMode && !unlocks && !isLocalBakeView() &&
        packs?.left && packs.middle && packs.right
        ? JSON.stringify(['daily-pois-v1', import.meta.url, seed, seasonalRevision(sceneRevision, season),
          packs.left.sha256, packs.middle.sha256, packs.right.sha256])
        : undefined;
      const closeSearch = key ? primeSearchText(key, signal) : undefined;
      if (key && initialDaily) dailyView = openDailyView(viewer, key, probe, signal);
      // Baked tiles already contain the sprites. Start just the hit-test
      // atlas and the index worker alongside the published POI data.
      if (myToken === generationToken) {
        void loadMarkerAtlas().catch(() => {});
        if (!lightMode) warmMarkerWorker();
      }
      const matchingMetadata = (data: Awaited<typeof generationPromise>) => {
        for (const world of worlds) {
          const expected = typeof publishedRevision === "string" ? publishedRevision : publishedRevision?.[world];
          const received = data?.worldRenderIds?.[world];
          if (expected && received && expected !== received) return null;
          const fileTime = data?.worldPublishedAt?.[world];
          if (fileTime && times?.[world] && fileTime !== times[world]) return null;
        }
        return data;
      };
      let generation = matchingMetadata(await generationPromise);
      if (!generation && myToken === generationToken && !packs) {
        // Nightmare validates metadata against all three manifests. A stale
        // Daily response gets one retry keyed to the publication we just read.
        if (needsRevision) {
          generation = await readMetadata(probe.renderId, times);
        } else {
          generation = matchingMetadata(await readMetadata(publishedRevision || probe.placements[0]?.bust || String(seed), times));
        }
      }
      if (key && generation?.verifiedDaily && myToken === generationToken && !signal.aborted) {
        generation.poiCacheKey = key;
        primeMarkerRecords(key, Object.entries(generation.poisByPW).map(([k, rows]) => [k, rows.length]), signal);
      } else {
        closeSearch?.();
        dailyView?.(false);
      }
      return { probe, generation };
    } catch (e) {
      dailyView?.(false);
      console.warn("[DynamicMap] baked-DZI probe threw:", e);
      return null;
    }
  })();

  // Background artwork and generation are independent. Start the artwork now,
  // join before presentation, and never attach it to a superseded map. A live
  // request needs no previous-daily lookup; the baked probe alone owns that.
  const backgroundReady = bakedProbePromise.then(async data => {
    if (!ngPlus && gameMode === "normal" && !bakeOnly && !data?.probe.baked && myToken === generationToken) {
      await ensurePersistentBiomeBackgrounds(viewer, () => myToken === generationToken);
    }
  }).catch(error => console.warn("[DynamicMap] Biome background unavailable:", error));

  currentGameMode = gameMode;
  currentNGPlus = ngPlus;
  currentSeed = seed;
  currentIsDaily = isDaily;
  currentUnlocksKey = unlockKey;
  currentAllowsBaked = !noBaked;

  onSeedResolved?.(seed, isDaily);

  let finishInputSample: (() => void) | undefined;
  let markerScans: ReturnType<typeof connectMarkerScans>;
  const edit: { world?: EditedWorld } = {};
  let canWarmGraphics = true;
  try {
    // 0b. Await the probe. Non-daily seeds resolve ~instantly (seed lookups
    // are cached, prefix misses return null immediately). A generation.json
    // hit supplies this seed's biome map, POIs and scenes from the bake.
    // Baked terrain needs no live renderer or speculative asset preparation.
    const bakedData = await bakedProbePromise;
    if (myToken !== generationToken) return null;
    // The baked terrain is inseparable from its old sprites. Keep the
    // published sky clock while rendering a consistent replacement.
    if (bakedData && !bakedData.probe.baked && bakedData.probe.incompatiblePlacements)
      skySelectedAt = bakedData.probe.skyStartedAt ?? skySelectedAt;
    if (!noBaked) {
      const publication = bakedData?.probe.baked ? bakedData.probe : undefined;
      const stamp = publication?.placements.find(placement => placement.pw === 0)?.bust;
      // The middle manifest owns the published sky. Legacy bakes supply
      // their clock through the matching generation metadata instead.
      const timing = publication?.skyStartedAt !== undefined ? publication : bakedData?.generation;
      const clock = skyStartTime(timing ?? null, stamp, skySelectedAt);
      showSeededSky(viewer, seed, ngPlus, clock, publication?.skyOverviewUrl, modeSky);
    }
    if (bakeOnly && !bakedData?.generation) {
      // Valid pyramids were attached above. Keep those tiles usable even if
      // the matching POI files are unavailable. Selecting the map again retries.
      if (!bakedData?.probe.baked) clearDynamicOverlays(viewer);
      lastResult = null;
      opts.onPOIsReady?.([]);
      console.warn("[DynamicMap] Published bake unavailable or missing metadata", seed, bakedData?.probe);
      return null;
    }
    // Ordinary custom seeds can start downloading artwork once the baked
    // route is known. A saved viewport can draw before the GPU starts linking.
    if (!noBaked && !bakedData?.probe.baked && isInstantTerrainEnabled()) {
      prewarmMapPresentation(ngPlus ? "ng-plus" : gameMode, (viewer.viewer ?? viewer).__regularBackground);
    }
    // Keep the loading strip and marker controls in sync with the selected terrain.
    window.dispatchEvent(new CustomEvent("bakedSeedChange", { detail: {
      baked: !!bakedData?.probe?.baked,
      fullPixelsBaked: bakedData?.probe.baked === true && bakedData.probe.fullPixelsBaked,
    } }));

    let t: number;
    let result: GenerationResult | null = null;
    let restoreTerrain = false;
    let saving: Promise<void> | undefined;
    let freshPages: SharedPOIPages | undefined;
    let compiled: WorldInventory | undefined;
    let parallel = false;
    let recentScenes: ReturnType<typeof restoreRecentSceneBitmaps> | undefined;
    // Daily equipment differs from a normal run of the same seed.
    // Keep old daily records out of this lookup without clearing terrain assets.
    let cacheKey = generationCacheKey(seed, unlockKey, isDaily, gameMode, ngPlus);

    if (bakedData?.probe.baked || lightMode) releaseSceneArtists();
    if (lightMode || (bakedData?.probe.baked && !bakedData.generation)) discardMarkerWorker();
    if (bakedData?.generation) {
      result = bakedData.generation;
      // Daily/previous-daily artifacts remain daily even when ds=1 was omitted.
      cacheKey = generationCacheKey(seed, `all${lightMode ? "|lm" : ""}|p-`, gameMode === "normal", gameMode, ngPlus);
      console.log(`[DynamicMap] Baked generation.json hit — reusing seed metadata`);
      await yieldMapTask();
      if (myToken !== generationToken) return null;
    } else {
    const instant = isInstantTerrainEnabled();
    if (instant && !lightMode && !isDaily && !bakedData?.probe.baked) {
      const osd = viewer.viewer ?? viewer;
      const zoom = (!changingWorld && parseURL().pos?.zoom) || osd.viewport?.getZoom?.(true);
      prewarmLiquidOpening(osd, zoom, signal);
    }
    const worldIdentity = (started?: number) => instant ? JSON.stringify([
      telescopeCacheKey(cacheKey, true), seasonalRevision(sceneRevision, season), started ?? "legacy",
    ]) : undefined;
    const skyStartedAt = skySelectedAt ?? Date.now();
    const worldCacheKey = worldIdentity(skyStartedAt);
    if (instant) recentScenes = restoreRecentSceneBitmaps(cacheKey, () => myToken === generationToken, signal);
    // Creating the browser's first GL context can block the UI while its
    // GPU process starts. A validated header can start restoration right
    // away. On a cold miss let artwork, workers and storage get going first.
    const preview = instant && !changingWorld && !isDaily ? openingCameraQueue() : undefined;
    const startGraphics = () => {
      if (!canWarmGraphics || !instant || signal.aborted || myToken !== generationToken) return;
      canWarmGraphics = false;
      void prewarmInstantTerrain({ coordinateLink: preview?.link });
    };
    if (changingWorld) startGraphics();
    // The stored result already has terrain, placements and POIs for this
    // exact seed and save. Only presentation is common to hits and misses.
    const lookupStarted = performance.now();
    let restoreAllowed = true, cancelRestore: (() => void) | undefined, cancelPresentation: (() => void) | undefined;
    const readGeneration = takeInitialGeneration(viewer, myToken, cacheKey, season,
      custom && instant && changingWorld && !ngPlus && !lightMode && useParallelPipeline()
        ? edit : undefined);
    const cacheReady = ensureTelescopeCacheVersion().then(() => !instant
      ? getCachedGeneration(cacheKey, undefined, season)
      : readGeneration(cacheKey, header => {
          if (header.seed !== seed || (header.gameMode ?? 'normal') !== gameMode || header.ngPlus !== ngPlus) return;
          recentScenes?.onGenerationHeader();
          if (!restoreAllowed || myToken !== generationToken) return;
          const id = worldIdentity(header.skyStartedAt)!;
          if (Number.isSafeInteger(header.skyStartedAt)) preview?.show(viewer, openingKey(id), signal);
          startGraphics();
          cancelRestore = primeTerrainRestore(id, seed, signal);
          cancelPresentation = primeCachedPresentation(viewer, id, signal, header);
        }, season));
    const assetsReady = earlyInit
      ? earlyInit.then(failure => { if (failure) throw failure.error; })
      : prepareArtwork();
    // Toolbar startup can claim the request before startInitialGeneration
    // finishes its Daily checks. Overlap the same cold link with cache
    // invalidation. Artwork and storage have both been dispatched above.
    if (instant && !changingWorld && !isDaily && !lightMode && gameMode === 'normal' &&
        !ngPlus && coldDesktopLink(seed)) {
      prewarmParallelWorlds();
      startGraphics();
    }
    // On a Windows Firefox reload, fast artwork can beat the saved header.
    // Linking first would block the camera's GL upload for the whole link.
    // The header starts graphics above. A miss still starts it here.
    const waitForHeader = preview && canRestoreOpeningTerrain() && previousTerrainSeed(seed);
    void (waitForHeader ? cacheReady : assetsReady).then(startGraphics, () => {});
    // A cache miss can start the generator and side workers while artwork is
    // loading. A usable stored HD map only needs presentation.
    const generatorReady = cacheReady.then(async cached => {
      if (myToken !== generationToken) { cancelRestore?.(); return null; }
      const usable = cached?.tileLayers?.length && (cached.gameMode ?? "normal") === gameMode && cached.ngPlus === ngPlus
        ? cached : null;
      console.log(`[DynamicMap] Generation cache: ${((performance.now() - lookupStarted) / 1000).toFixed(2)}s (${usable ? "HIT" : "MISS"})`);
      if (usable) { usable.worldCacheKey = worldIdentity(usable.skyStartedAt); opts.onGenerationCacheHit?.(); }
      if (!usable) {
        restoreAllowed = false;
        cancelRestore?.();
        cancelPresentation?.();
        clearOpeningCamera(viewer);
        // The independent painters load their catalogues during generation.
        // Never start them speculatively for a baked Daily or a cache hit.
        if (instant) {
          parallel = !lightMode && !isDaily && gameMode === 'normal' && !ngPlus &&
            !bakedData?.probe.baked && useParallelPipeline();
          if (parallel) {
            finishInputSample = observeGenerationInput(signal);
            // Cold room and border imports depend on the artwork archive.
            // Start them alongside layout after a confirmed cache miss.
            if (!changingWorld) void assetsReady.then(() => {
              if (myToken === generationToken && !signal.aborted) prewarmGeneratedSceneModules();
            }).catch(() => {});
          }
          preloadTerrainModules(parallel ? seed : undefined);
          if (!lightMode) {
            const artists = sceneArtists();
            if (parallel && !changingWorld) artists?.primeEntrance('rooms');
            if (!edit.world) warmMarkerWorker();
          }
        }
        prewarmParallelWorlds(lightMode ? [0] : undefined);
      }
      const legacyNG = usable && ngPlus > 0 && !usable.biomeData.ngPlusWallCells;
      // The compiled worker path starts the render index read together
      // with layout. Joining it here would put the index ahead of all scans.
      if ((!usable && !parallel) || legacyNG || !isInstantTerrainEnabled()) {
        await initTelescope({ workerLayout: typeof Worker !== "undefined" });
        if (legacyNG && myToken === generationToken) restoreNGPlusTerrainCells(ngPlus, usable.biomeData);
      }
      if (usable && myToken === generationToken && instant)
        void prepareInstantTerrainResources(usable, () => myToken === generationToken)
          .finally(() => { restoreAllowed = false; cancelRestore?.(); }).catch(error =>
            console.warn("[DynamicMap] Terrain preparation unavailable:", error));
      return usable;
    });
    // A confirmed desktop miss can dispatch layout while the immutable
    // scene pack is inflating. The scanner already joins the scene store
    // before consuming the results. A hit or fallback still needs its art
    // here, and an early artwork rejection must end the lookup promptly.
    const dispatch = generatorReady.then(cached => !cached && parallel ? undefined : assetsReady);
    [result] = await Promise.all([generatorReady, Promise.race([assetsReady, dispatch])]);
    if (myToken !== generationToken) return null;
    restoreTerrain = !!result;

    if (!result) {
      // 2. Generate with unlock state
      t = performance.now();
      window.dispatchEvent(new CustomEvent("biomeGenerationProgress", { detail: { percentage: 0 } }));
      console.log(`[DynamicMap] Generating seed ${seed} (unlocks: ${unlocks ? unlocks.length + "/" + UNLOCK_KEYS.length : "all"})...`);
      const draft = edit.world;
      edit.world = undefined; // The foreground request now owns cancellation.
      const generate: typeof generateDynamicMap = draft
        ? request => draft.take(request, scans => { markerScans = scans; })
        : generateDynamicMap;
      const generation = generate({ workerLayout: typeof Worker !== "undefined", signal, skyStartedAt, calendar, seed, gameMode, ngPlus, dailySeed: isDaily, unlocks, pillarFlags, parallelWorlds: lightMode ? [0] : undefined,
        onInventory: parallel ? inventory => { compiled = inventory; } : undefined,
        markerPorts: parallel ? (order, center) => (markerScans = connectMarkerScans(seed, center, order, signal))?.ports : undefined,
        onSceneBatch: parallel ? (layers, scenes) =>
          prepareWorldArtwork(layers, scenes, seed, () => myToken === generationToken, liveSwitch) : undefined,
        onTerrainReady: isInstantTerrainEnabled() && !bakedData?.probe.baked ? terrain => {
          if (myToken !== generationToken) return;
          markerScans?.terrain(terrain);
          void prepareInstantTerrainResources({ ...terrain, worldCacheKey }, () => myToken === generationToken,
            { ...terrain, dailySeed: isDaily }).catch(error =>
            console.warn("[DynamicMap] Early terrain preparation unavailable:", error));
        } : undefined,
      });
      // The synchronous first display context can stall the main thread.
      // Let layout, scene imports and worker requests leave this task first.
      if (parallel && !changingWorld) void yieldGenerationTask().then(startGraphics, () => {});
      result = await generation;
      if (myToken !== generationToken) return null;
      if (parallel) await assetsReady;
      if (myToken !== generationToken) return null;
      console.log(`[DynamicMap] Generation: ${((performance.now() - t) / 1000).toFixed(2)}s`);

      result.worldCacheKey = worldCacheKey;
      freshPages = compiled?.read ?? sharePOIPages(result.poisByPW);
    }
    } // end telescope path

    if (!restoreTerrain && isInstantTerrainEnabled() && !bakedData?.probe.baked) {
      void prepareInstantTerrainResources(result, () => myToken === generationToken).catch(error =>
        console.warn("[DynamicMap] Terrain preparation unavailable:", error));
    }

    if (!compiled) applyOrbCollection(result.poisByPW, unlocks, isDaily);

    // Terrain and artwork can already consume the final scene coordinates.
    // Only marker projection, persistence and search need stable link IDs.
    const feed = parallel && freshPages ? startMarkerFeed(result, signal, freshPages, viewer, compiled && markerScans) : undefined;
    markerScans?.cancel(); // Release any unclaimed lease after a fallback.
    markerScans = undefined;
    const inventory = compiled ? sendInventoryPages(compiled, signal, feed) : assignPoiIds(result.poisByPW, signal, feed);
    if (parallel) {
      void inventory.catch(() => {}); // Joined by the owning render below.
      // Give the browser an input turn after unpacking the world and
      // dispatching its marker pages. The workers keep running meanwhile.
      if (compiled) await yieldGenerationTask(signal);
    } else await inventory;
    if (myToken !== generationToken) return null;
    if (lightMode) limitMainWorldPOIs(result);
    const save = () => {
      const saveStarted = performance.now();
      return cacheGeneration(cacheKey, seed, result, undefined, freshPages, feed ? tryWorldSave : undefined, compiled?.snapshot).then(() => {
        performance.measure?.("noitamap.generation.persistence", { start: saveStarted });
      }).catch((e) => console.warn("[DynamicMap] Cache write failed:", e));
    };
    if (freshPages) {
      saving = parallel ? inventory.then(async () => {
        if (compiled) await yieldGenerationTask();
        if (myToken === generationToken) return save();
      }, () => {}) : save();
    }
    // Start the search worker during artwork preparation. Only the current
    // generation may stage results, and only a completed render publishes.
    const world = result.poiCacheKey ?? result.worldCacheKey;
    let prepared: DynamicPOI[] | undefined;
    const stageSearch = async () => {
      if (compiled) {
        // The compiled feed already yielded after the marker handoff.
        // Project in bounded slices alongside artwork and clipping.
        const { pois, labels } = await projectCompiledSearch(compiled, buildPOIName, signal);
        if (myToken !== generationToken) return;
        opts.onPreparePOIs!(pois, world, labels);
        prepared = pois;
      } else await publishSearchPOIs(result, pois => {
        opts.onPreparePOIs!(pois, world);
        prepared = pois;
      }, myToken);
    };
    const search = onPOIsReady && opts.onPreparePOIs ? (parallel ? inventory.then(stageSearch) : stageSearch()).catch(error => {
      if (myToken === generationToken) console.warn("[DynamicMap] Retrying search preparation after render:", error);
    }) : undefined;

    // 5. Render onto OSD (skeleton placeholders are removed inside after real biome backgrounds load)
    t = performance.now();
    console.log(
      `[DynamicMap] Rendering seed ${seed} with ${result.parallelWorlds?.length || 3} worlds, worldCenter=${result.worldCenter}`,
    );
    // The instant renderer reports from the completed terrain/art camera draw.
    // Indexing interactive markers can continue after the map is visible.
    let firstPaintFired = false;
    const onFirstPaint = () => {
      if (firstPaintFired || myToken !== generationToken) return;
      firstPaintFired = true;
      clearOpeningCamera(viewer);
      console.log(`[DynamicMap] First paint, seed ${seed}: ${((performance.now() - runStarted) / 1000).toFixed(2)}s total, ${((performance.now() - t) / 1000).toFixed(2)}s presentation`);
      onLoadingChange?.(false);
    };
    // Probe result was already awaited at step 0b.
    const bakedProbe = bakedData?.probe ?? null;
    // Light mode: only the middle world's baked DZI is loaded (matches
    // generateDynamicMap's parallelWorlds: [0] above).
    const bakedDZIs = bakedProbe && bakedProbe.baked
      ? (lightMode ? bakedProbe.placements.filter((p) => p.pw === 0) : bakedProbe.placements)
      : null;
    const bakedDecorations = !!(bakedProbe && bakedProbe.baked && bakedProbe.decorationsBaked);
    if (bakedProbe) {
      if (bakedProbe.baked) {
        console.log(`[DynamicMap] Using baked ${bakedProbe.prefix}-* DZIs (${bakedProbe.placements.length} regions); skipping live biome composite${bakedDecorations ? " + scenes + markers" : ""}`);
      } else {
        console.log(`[DynamicMap] Baked DZIs not used: ${bakedProbe.reason}`);
      }
    }
    await backgroundReady;
    if (myToken !== generationToken) return null;
    // The viewport PNG and approximate composites use a separate key from
    // the world upload. Keep the live terrain pass on the same scan revision.
    const renderKey = bakedDZIs ? cacheKey : seasonalRevision(cacheKey, season);
    await renderGenerationResult(viewer as any, result, unlocks, isDaily, onFirstPaint, renderKey, bakedDZIs, bakedAlreadyPainted, bakedDecorations, false, runStarted, restoreTerrain, recentScenes, freshPages,
      parallel ? inventory : undefined);
    if (myToken !== generationToken) return null;
    console.log(`[DynamicMap] Render: ${((performance.now() - t) / 1000).toFixed(2)}s`);
    lastResult = result;
    dailyView?.(!!result.poiCacheKey);
    if (bakedData?.generation && bakedData.probe.baked) {
      // Offline reports use these same deep-link IDs. Snapshot the completed
      // data only once per verified set of world publications.
      const regions = bakedData.probe.placements.map(p => p.publication);
      const publication = regions.length && regions.every(Boolean) ? JSON.stringify(regions) : undefined;
      // A fresh private profile has no version marker. Finish any required
      // invalidation before saving this Daily so a later live seed can reuse
      // the same cache without erasing the freshly written snapshot.
      void ensureTelescopeCacheVersion().then(async () => {
        // Packing the offline snapshot competes with the first camera draw.
        if (result.poiCacheKey) await backgroundAssetYield(signal);
        if (myToken === generationToken) await cacheGeneration(cacheKey, seed, result, publication);
      }).catch(() => {});
    }

    if (!isDaily && result.worldCacheKey && !bakedData?.probe.baked) {
      const id = openingKey(result.worldCacheKey);
      saveOpeningCamera(viewer, id, signal, () => {
        if (myToken !== generationToken || id !== openingKey(result.worldCacheKey!)) return;
        return restingSurfaces((viewer.viewer ?? viewer).drawer);
      });
    }
    setWeatherTerrain(viewer, result);

    if (import.meta.env.DEV) {
      const counts: Record<string, number> = Object.create(null);
      for (const pois of Object.values(result.poisByPW)) {
        for (const p of pois) counts[p.type] = (counts[p.type] ?? 0) + 1;
      }
      console.log("[Telescope] Generated PoI summary:", counts);
    }

    // 5. Export flat POI list for search
    t = performance.now();
    if (onPOIsReady) {
      if (search) await search;
      if (myToken !== generationToken) return null;
      if (prepared) onPOIsReady(prepared);
      else await publishSearchPOIs(result, onPOIsReady, myToken);
      if (myToken !== generationToken) return null;
    }
    console.log(`[DynamicMap] POI publication: ${((performance.now() - t) / 1000).toFixed(2)}s`);

    // Keep the completion/refresh contract, but let the map and its search
    // index serve interactions while the cache transaction finishes.
    if (saving) await saving;
    if (myToken !== generationToken) return null;
    dynamicRendered = true;
    // Only a completed live switch can nominate the preceding map for a
    // single return. Never retain the renderer's mutable GenerationResult.
    const prior = completedLive;
    cancelReadAhead?.();
    cancelReadAhead = undefined;
    completedLive = undefined;
    if (!isDaily && !lightMode && !bakedData?.probe.baked && result.worldCacheKey &&
        Number.isSafeInteger(result.skyStartedAt) && typeof requestIdleCallback === 'function') {
      completedLive = { cacheKey: telescopeCacheKey(cacheKey, true), seed, gameMode, ngPlus,
        skyStartedAt: result.skyStartedAt! };
      if (prior && prior.cacheKey !== completedLive.cacheKey)
        cancelReadAhead = readAheadGeneration(prior, signal);
    }

    // Only a previously selected unlock view warrants another generation.
    // The card toggle calls requestVariant when the user picks something new.
    void Promise.resolve(prewarmAlt(seed, isDaily, false, gameMode, ngPlus)).catch(error =>
      console.warn("[DynamicMap] Selected unlock variant unavailable:", error));
    if (!bakedData?.probe.baked) {
      const lifetime = scenePrefetchLifetime = new AbortController();
      const gate = createScenePrefetchGate(viewer, lifetime.signal);
      void Promise.resolve(prefetchAllSceneBitmaps(() => myToken === generationToken, gate.wait))
        .catch(error => console.warn("[DynamicMap] Scene prefetch failed:", error))
        .finally(() => {
          gate.dispose();
          if (scenePrefetchLifetime === lifetime) scenePrefetchLifetime = undefined;
        });
    }

    return result;
  } catch (err) {
    dailyView?.(false);
    if (myToken === generationToken) clearOpeningCamera(viewer);
    if (myToken === generationToken && (err as Error)?.name !== "AbortError") {
      console.error("[DynamicMap] Pipeline failed:", err);
      recoverImport?.(err);
    }
    return null;
  } finally {
    canWarmGraphics = false;
    edit.world?.cancel(); // A replacement may have arrived before dispatch.
    markerScans?.cancel(); // Aborted or failed before the marker feed could claim it.
    finishInputSample?.();
    // A superseded request does not own the replacement map's loading state.
    if (myToken === generationToken) onLoadingChange?.(false);
  }
}

/**
 * Convenience wrapper: resolve seed from URL then run the full pipeline.
 */
export async function runDynamicMapFromURL(opts: DynamicMapOptions, requirePublishedDaily = false, initialDaily?: InitialDaily): Promise<GenerationResult | null> {
  // Own the request before Daily resolution awaits the network. A newer seed
  // or clearDynamicMap must invalidate both its URL write and pipeline start.
  const token = initialDaily?.token ?? beginDynamicRequest();
  const isCurrent = () => token === generationToken;
  if (!isCurrent()) return null;
  try {
    opts.onRequestStateChange?.(true);
    if (!isCurrent()) return null;
    const { seed, isDaily } = await resolveSeed(isCurrent, requirePublishedDaily, initialDaily?.today, opts.gameMode);
    if (!isCurrent()) return null;
    return await runDynamicMapRequest(seed, isDaily, opts, token, initialDaily);
  } catch (error) {
    // A failed older lookup must not replace a newer map with an error panel.
    if (!isCurrent()) return null;
    throw error;
  } finally {
    if (isCurrent()) opts.onRequestStateChange?.(false);
  }
}

/**
 * Clear all dynamic overlays from the viewer.
 */
export function clearDynamicMap(viewer: any): void {
  cancelReadAhead?.();
  cancelReadAhead = undefined;
  completedLive = undefined;
  clearOpeningCamera(viewer);
  clearSeededSky(viewer);
  scenePrefetchLifetime?.abort();
  scenePrefetchLifetime = undefined;
  releaseParallelWorlds();
  releaseInstantTerrainBackend();
  discardMarkerWorker();
  clearDynamicOverlays(viewer);
  releaseCpuTerrainWorkers();
  resetPersistentBiomeBackgrounds();
  currentGameMode = "normal";
  currentNGPlus = 0;
  currentSeed = null;
  currentIsDaily = false;
  currentUnlocksKey = null;
  currentAllowsBaked = null;
  dynamicRendered = false;
  lastResult = null;
  beginDynamicRequest();
  clearSeedParams();
  // Drop pre-warmed alt-unlocks POIs — they belong to the seed we just left.
  resetAltCache();
  window.dispatchEvent(new CustomEvent("bakedSeedChange", { detail: { baked: false, fullPixelsBaked: false } }));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function buildPOIName(p: any): string {
  if (p.type === "wand" && p.name) return p.name;
  // Explicit in-game name key (item_chest_dark, item_chest_light, item_musicstone,
  // item_essence_stone, ...) is the authoritative localized name — prefer it.
  if (p.nameKey) {
    const t = gameTranslator.translateItem(String(p.nameKey));
    if (t !== p.nameKey) return t;
  }
  // Perks: prefer the proper in-game name (perk_<id>) over the raw "perk" item id.
  if (p.item === "perk" && p.perk) {
    const k = perkNameKey(p.perk);
    const t = gameTranslator.translateItem(k);
    if (t !== k) return t;
  }
  // Emerald Tablets carry a descriptive per-location name ("Emerald Tablet
  // (Sea of Lava)"); prefer it over the raw item id so search results are
  // distinguishable and "tablet" tokenizes as its own word.
  if (p.item === "emerald_tablet") return p.name || "Emerald Tablet";
  // Achievement pillar segments carry the curated achievement title
  // ("Suomuhauki", "The Tower") — never surface the raw "pillar_segment" id.
  if (p.item === "pillar_segment") return p.name || "Achievement Pillar";
  if (p.item) return p.item;
  // An entity may carry an explicit display name (e.g. a boss reward "Sampo");
  // prefer it over the raw entity id (boss_centipede_sampo).
  if (p.type === "entity" && p.name) return p.name;
  if (p.type === "entity" && p.entity) return p.entity;
  if (p.name) return p.name;
  if (p.type) return p.type;
  return "Unknown";
}
