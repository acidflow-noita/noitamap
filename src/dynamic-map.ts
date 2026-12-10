import { provenance as sceneRevision } from "virtual:noitamap-telescope-asset-identity";
import { telescopeCacheKey } from "./telescope/cache-identity";
import { clearSavedTerrainView, restoreTerrainView } from './telescope/generated-view-cache';
import { restoreRecentSceneBitmaps } from './telescope/recent-scene-bitmaps';
import { releaseCpuTerrainWorkers } from './telescope/cpu-terrain-client';
import { dailyMapPrefix } from "./telescope/daily-bake-status";
import type { DailyWarmupView } from './telescope/daily-asset-prewarm';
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
import { fetchDailySeed, fetchPreviousDailySeed } from "./data_sources/daily_seed";
import { parseURL, updateURLWithSeed, clearSeedParams } from "./data_sources/url";
import { getCachedGeneration, cacheGeneration } from "./telescope/tile-cache";
import { generateDynamicMap, initTelescope, prewarmParallelWorlds, releaseParallelWorlds, restoreNGPlusTerrainCells, type GenerationResult } from "./telescope/telescope-adapter";
import { ensureTelescopeCacheVersion } from "./telescope/telescope-cache-version";
import { prewarmInstantTerrain, releaseInstantTerrainBackend } from "./telescope/instant-terrain-backend";
import { getUnlocksFromURL, unlocksChanged, UNLOCK_KEYS, getUrlUnlockKind } from "./unlocks";
import { getPillarFlagsFromURL } from "./pillars-unlocks";
import { beginAltSeed, prewarmAlt, resetAltCache } from "./unlocks-toggle";
import { isLightMode } from "./light-mode";
import { isSimplisticBackground } from "./simplistic-background";
import { skyMode } from './sky/modes';
import { clearSeededSky, showSeededSky, skyStartTime, setWeatherTerrain } from "./sky/layer";
import { createScenePrefetchGate } from "./telescope/scene-prefetch-gate";
import { createGenerationCheckpoint, yieldMapTask } from './telescope/generation-task';
import {
  renderGenerationResult,
  clearDynamicOverlays,
  cancelPendingDynamicTerrain,
  getAllPOIsFlat,
  hasDynamicOverlays,
  ensurePersistentBiomeBackgrounds,
  resetPersistentBiomeBackgrounds,
  prefetchAllSceneBitmaps,
  prepareInstantTerrainResources,
  warmCustomMapArtwork,
  prewarmMapPresentation,
} from "./telescope/telescope-osd-bridge";
import { probeBakedDZIs, isLocalBakeView, type BakedDziProbeResult, type BakedSky, type WorldRenderIds } from "./telescope/baked-dzi-loader";
import { perkNameKey } from "./telescope/perk-i18n";
import { gameTranslator } from "./game-translations/translator";

// ─── Types & state ───────────────────────────────────────────────────────────

export interface DynamicMapOptions {
  gameMode?: DynamicGameMode;
  ngPlus?: number;
  /** OSD viewer instance */
  viewer: any;
  /** Called with flat POI list so dynamic search can index it */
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
  const output: DynamicPOI[] = [];
  const checkpoint = createGenerationCheckpoint(undefined, yieldMapTask);
  for (const [world, pois] of Object.entries(result.poisByPW)) {
    for (let start = 0; start < pois.length; start += 256) {
      const pause = checkpoint();
      if (pause) await pause;
      if (token !== generationToken) return;
      const flat = getAllPOIsFlat({ poisByPW: { [world]: pois.slice(start, start + 256) } });
      for (const poi of flat) output.push(Object.assign(poi, { id: poi.id!, name: buildPOIName(poi) }));
    }
  }
  ready(output);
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

// ─── Background comparison-seed prewarm (seed report) ────────────────────────

/** Cache key for a daily-style (all-unlocks) generation of `seed`. Must match
 *  the key the live daily render writes (including the light-mode suffix) so
 *  the seed-report comparison lookup hits. Dailies always render all-unlocked,
 *  so the unlock portion is always "all". */
function generationCacheKey(seed: number, unlockKey: string, isDaily: boolean, mode: DynamicGameMode, ngPlus = 0): string {
  return `${seed}-${unlockKey}${ngPlus > 0 ? `|ng-plus-${ngPlus}` : ""}${mode === "nightmare" ? "|nightmare-wang-v3" : ""}${isDaily ? "|daily-loadout-v1" : ""}`;
}
export function dailyCacheKey(seed: number): string {
  return generationCacheKey(seed, `all${isLightMode() ? "|lm" : ""}|p-`, currentGameMode === "normal", currentGameMode, currentNGPlus);
}

/** Exercise the custom-seed path without changing the Daily's URL, layers,
 * unlock selection or progress indicator. Its workers and program survive a reseed. */
export async function warmCustomMapFromDaily(signal: AbortSignal, view: DailyWarmupView = 'baked'): Promise<void> {
  signal.throwIfAborted();
  const seed = 786433191, light = isLightMode();
  const key = generationCacheKey(seed, `all${light ? "|lm" : ""}|p-`, false, "normal");
  const instant = isInstantTerrainEnabled();
  const started = performance.now();
  console.info(`[Dynamic warmup] Starting custom seed ${seed}`);
  const gpu = view === 'baked' && instant && new URLSearchParams(location.search).get('terrain-presentation') !== 'gpu'
    ? prewarmInstantTerrain({ workerOnly: true }) : Promise.resolve(false);
  const assets = view === 'baked' ? prewarmMapPresentation() : undefined;
  prewarmParallelWorlds(light ? [0] : undefined);
  const [cached] = await Promise.all([
    ensureTelescopeCacheVersion().then(() => getCachedGeneration(key)),
    initTelescope({ background: true, workerLayout: true }),
  ]);
  signal.throwIfAborted();
  const hit = !!cached?.tileLayers?.length;
  const result = hit ? cached : await generateDynamicMap({
    seed, dailySeed: false, unlocks: null, parallelWorlds: light ? [0] : undefined,
    workerLayout: 'required', signal,
  });
  signal.throwIfAborted();
  if (instant) result.worldCacheKey = JSON.stringify([telescopeCacheKey(key, true), sceneRevision, result.skyStartedAt ?? 'legacy']);
  await Promise.all([
    assets,
    !hit && cacheGeneration(key, seed, result),
    // A live Daily already owns a hot renderer. Keep its graphics context
    // bound to that world while preparing the custom seed's generation data.
    view === 'baked' && warmCustomMapArtwork(result, gpu, signal),
  ]);
  signal.throwIfAborted();
  console.info(`[Dynamic warmup] Ready for custom seeds in ${((performance.now() - started) / 1000).toFixed(2)}s`, { seed, cachedGeneration: hit });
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
  const existing = pendingSeedCaches.get(key);
  if (existing) return existing;

  const run = (async (): Promise<boolean> => {
    try {
      if (await getCachedGeneration(key)) return true;
    } catch {
      /* cache read failed - fall through and regenerate */
    }

    const gen = bgGenChain.then(async () => {
      return generateDynamicMap({
        workerLayout: typeof Worker !== "undefined",
        seed,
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
      pendingSeedCaches.delete(key);
    });

  pendingSeedCaches.set(key, run);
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
  try {
    opts.onRequestStateChange?.(true);
    if (myToken !== generationToken) return null;
    return await runDynamicMapRequest(seed, isDailyParam, opts, myToken);
  } finally {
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
  const runStarted = performance.now();
  scenePrefetchLifetime?.abort();
  scenePrefetchLifetime = undefined;
  const gameMode = opts.gameMode ?? "normal";
  if (gameMode === "nightmare" && parseURL().dailySeed) updateURLWithSeed(seed, false);
  const ngPlus = gameMode === "nightmare" ? 0 : opts.ngPlus ?? 0;
  const modeChanged = currentGameMode !== gameMode || ngPlus !== currentNGPlus;
  const changingWorld = currentSeed !== null && (modeChanged || seed !== currentSeed);
  if (modeChanged || seed !== currentSeed || !skySelectedAt) {
    skySelectedAt = Date.now();
  }
  const modeSky = skyMode(gameMode, ngPlus);
  const showSky = !isSimplisticBackground();
  if (!showSky) clearSeededSky(viewer);
  clearSavedTerrainView(viewer);
  beginAltSeed(seed, gameMode, ngPlus);
  opts.onMapReplacementStart?.();
  if (myToken !== generationToken) return null;

  const noBaked = ngPlus > 1 || !shouldUseBakedTerrain(window.location.search) || (gameMode === "nightmare" && seed !== NIGHTMARE_DEFAULT_SEED);
  if (showSky && noBaked) showSeededSky(viewer, seed, ngPlus, skySelectedAt, undefined, modeSky);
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
    prewarmMapPresentation(ngPlus ? "ng-plus" : gameMode);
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
  if (!isDaily && gameMode === "normal") {
    try {
      const dailySeed = await fetchDailySeed();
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
  let unlocks = getUnlocksFromURL();
  const urlKind = getUrlUnlockKind();
  if (!noBaked && (isDaily || gameMode === "nightmare")) unlocks = null;
  else if (urlKind === "none") unlocks = [];
  // (urlKind === "all" → unlocks stays null → telescope's default = all)
  const lightMode = isLightMode();
  // Dedicated pillar achievement channel (`&p=`). Independent of `&u=`: it only
  // affects pillar segment lock state, but a change must still re-render, so it
  // joins the cache key.
  const pillarFlags = getPillarFlagsFromURL();
  const pillarKey = pillarFlags ? "p" + pillarFlags.length + ":" + pillarFlags.slice().sort().join(",") : "p-";
  const unlockKey = (unlocks ? unlocks.sort().join(",") : "all") + (lightMode ? "|lm" : "") + "|" + pillarKey;

  // A daily button can leave a forced live preview of the very same seed.
  // Its baked/live route is part of presentation identity, not the geometry
  // cache key: the existing pixels must not suppress the baked-map probe.
  if (!modeChanged && seed === currentSeed && unlockKey === currentUnlocksKey && isDaily === currentIsDaily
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

  // Yield so the browser can paint the loading indicator before telescope
  // blocks the main thread during initialization (~700ms first load).
  await new Promise((r) => setTimeout(r, 0));
  if (myToken !== generationToken) return null;

  // The initial viewer may already have queued the validated Daily layers.
  // Every other route probes here before starting the live renderer.
  let bakedAlreadyPainted = false;
  // ?nb=1 disables the baked fast path entirely. The bake page uses it so a
  // re-bake of an already-deployed seed still runs a real local generation
  // (the export hooks need live tileLayers, which the baked path never has).
  // Once a verified bake supplies terrain, a failed POI read can leave its
  // tiles on screen. A Regular Daily without usable tiles can render its seed.
  let bakeOnly = gameMode === "nightmare" && !noBaked;
  const bakedProbePromise: Promise<{ probe: BakedDziProbeResult; generation: GenerationResult | null } | null> = (async () => {
    try {
      if (noBaked) return null;
      // Resolve the prefix with minimal round-trips. fetchDailySeed is already
      // cached (resolveSeed + the fast-path pre-warm), so this is usually free;
      // the previous-daily lookup (an extra request) only fires when the seed
      // isn't today's — keeping the common daily overlay off that RTT.
      let prefix: import("./telescope/baked-dzi-loader").BakedMapPrefix | null =
        gameMode === "nightmare" ? "nightmare" : isLocalBakeView() ? dailyMapPrefix("daily", ngPlus) : null;
      const todayDaily = prefix ? null : await (initialDaily?.today ?? fetchDailySeed()).catch(() => null);
      if (!prefix && todayDaily !== null && seed === todayDaily) {
        prefix = dailyMapPrefix("daily", ngPlus);
      } else if (!prefix) {
        const prevDaily = await fetchPreviousDailySeed().catch(() => null);
        if (prevDaily !== null && seed === prevDaily) prefix = dailyMapPrefix("previous-daily", ngPlus);
        if (!prefix && isDaily && ngPlus === 1 && (todayDaily === null || prevDaily === null)) bakeOnly = true;
      }
      if (!prefix || myToken !== generationToken) return null;
      bakeOnly = gameMode === "nightmare" || ngPlus === 1 || isLocalBakeView();
      // Start Daily metadata alongside manifests so tile downloads cannot queue it.
      // Every ordinary Daily uses the published all-unlocked POIs.
      const worlds: ("left" | "middle" | "right")[] = lightMode ? ["middle"] : ["left", "middle", "right"];
      const readDailyMetadata = async (revision: string | WorldRenderIds = String(seed), times?: WorldRenderIds) => {
        const { fetchBakedGeneration } = await import("./telescope/baked-generation");
        if (times) return fetchBakedGeneration(prefix, worlds, seed, revision, false, times);
        return fetchBakedGeneration(prefix, worlds, seed, revision);
      };
      const needsRevision = prefix === "nightmare" || ngPlus === 1;
      const generationPromise = needsRevision ? null : readDailyMetadata().catch(() => null);
      const initial = prefix === "daily" || prefix === "ng-plus-daily" ? await initialDaily?.tiles : null;
      if (myToken !== generationToken) return null;
      const startSky = (bakedSeed: number, sky: BakedSky, stamp?: string) => {
        if (showSky && sky.skyStartedAt !== undefined && myToken === generationToken)
          showSeededSky(viewer, bakedSeed, ngPlus, skyStartTime(sky, stamp, skySelectedAt), sky.skyOverviewUrl, modeSky);
      };
      let probe = initial ?? await probeBakedDZIs(prefix, seed, undefined, startSky);
      if (!probe.baked && !probe.unpublishedNGPlus && myToken === generationToken)
        probe = await probeBakedDZIs(prefix, seed, AbortSignal.timeout(15000), startSky);
      if (myToken !== generationToken) return null;
      if (!probe.baked) {
        // An NG+1 Daily can be opened before the independent baker publishes it.
        // Partial publications and failed POI reads keep their baked ownership.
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
        // Hide live-render controls as soon as the bake is selected; fetching
        // generation.json must not leave a disabled switch visible in between.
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
      if (!generation && myToken === generationToken) {
        // Nightmare validates metadata against all three manifests. A stale
        // Daily response gets one retry keyed to the publication we just read.
        if (needsRevision) {
          const { fetchBakedGeneration } = await import("./telescope/baked-generation");
          const edges = ngPlus === 1 || probe.includesNightmareEdges === true;
          generation = times ? await fetchBakedGeneration(prefix, worlds, seed, probe.renderId, edges, times) :
            await fetchBakedGeneration(prefix, worlds, seed, probe.renderId, edges);
        } else {
          generation = matchingMetadata(await readDailyMetadata(publishedRevision || probe.placements[0]?.bust || String(seed), times));
        }
      }
      return { probe, generation };
    } catch (e) {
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

  try {
    // 0b. Await the probe. Non-daily seeds resolve ~instantly (seed lookups
    // are cached, prefix misses return null immediately). A generation.json
    // hit supplies this seed's biome map, POIs and scenes from the bake.
    // Baked terrain needs no live renderer or speculative asset preparation.
    const bakedData = await bakedProbePromise;
    if (myToken !== generationToken) return null;
    if (showSky && !noBaked) {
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
      prewarmMapPresentation(ngPlus ? "ng-plus" : gameMode);
    }
    // UI hooks (spoiler-free toggle) need to know when the view is served
    // from baked pyramids: identities are flattened into the pixels there,
    // so spoiler-free cannot work and the toggle gets disabled.
    window.dispatchEvent(new CustomEvent("bakedSeedChange", { detail: {
      baked: !!bakedData?.probe?.baked,
      fullPixelsBaked: bakedData?.probe.baked === true && bakedData.probe.fullPixelsBaked,
    } }));

    let t: number;
    let result: GenerationResult | null = null;
    let restoreTerrain = false;
    let recentScenes: ReturnType<typeof restoreRecentSceneBitmaps> | undefined;
    let saving: Promise<void> | undefined;
    // Daily equipment differs from a normal run of the same seed.
    // Keep old daily records out of this lookup without clearing terrain assets.
    let cacheKey = generationCacheKey(seed, unlockKey, isDaily, gameMode, ngPlus);

    if (bakedData?.generation) {
      result = bakedData.generation;
      // Daily/previous-daily artifacts remain daily even when ds=1 was omitted.
      cacheKey = generationCacheKey(seed, `all${lightMode ? "|lm" : ""}|p-`, gameMode === "normal", gameMode, ngPlus);
      console.log(`[DynamicMap] Baked generation.json hit — reusing seed metadata`);
      await yieldMapTask();
      if (myToken !== generationToken) return null;
    } else {
    const instant = isInstantTerrainEnabled();
    const worldIdentity = (started?: number) => instant ? JSON.stringify([
      telescopeCacheKey(cacheKey, true), sceneRevision, started ?? "legacy",
    ]) : undefined;
    const skyStartedAt = skySelectedAt ?? Date.now();
    const worldCacheKey = worldIdentity(skyStartedAt);
    if (instant) recentScenes = restoreRecentSceneBitmaps(cacheKey, () => myToken === generationToken, signal);
    // A reload can paint its saved camera while the UI starts. On a live seed
    // switch the incoming terrain layer takes the snapshot in normal map order.
    const savedView = instant && !changingWorld ? restoreTerrainView(viewer, cacheKey) : Promise.resolve(false);
    // On reload the saved image and the input handlers can start while the
    // worker links its program. Waiting until that image was handed to the
    // drawer delayed the first new zoom by the entire restore path.
    let warming = false;
    if (instant && !changingWorld && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
      && new URLSearchParams(location.search).get('terrain-presentation') !== 'gpu') {
      warming = true;
      void prewarmInstantTerrain({ workerOnly: true });
    }
    const warmMissingTerrain = () => {
      if (!instant || warming || myToken !== generationToken) return;
      warming = true;
      void prewarmInstantTerrain();
    };
    void savedView.then(visible => { if (!visible) warmMissingTerrain(); });
    // The stored result already has terrain, placements and POIs for this
    // exact seed and save. Only presentation is common to hits and misses.
    const lookupStarted = performance.now();
    const cacheReady = ensureTelescopeCacheVersion().then(() => getCachedGeneration(cacheKey));
    const assetsReady = earlyInit
      ? earlyInit.then(failure => { if (failure) throw failure.error; })
      : prepareArtwork();
    // A cache miss can start the generator and side workers while artwork is
    // loading. A usable stored HD map only needs presentation.
    const generatorReady = cacheReady.then(async cached => {
      if (myToken !== generationToken) return null;
      const usable = cached?.tileLayers?.length && (cached.gameMode ?? "normal") === gameMode && cached.ngPlus === ngPlus
        ? cached : null;
      console.log(`[DynamicMap] Generation cache: ${((performance.now() - lookupStarted) / 1000).toFixed(2)}s (${usable ? "HIT" : "MISS"})`);
      if (usable) { usable.worldCacheKey = worldIdentity(usable.skyStartedAt); opts.onGenerationCacheHit?.(); }
      if (!usable) {
        warmMissingTerrain();
        prewarmParallelWorlds(lightMode ? [0] : undefined);
      }
      const legacyNG = usable && ngPlus > 0 && !usable.biomeData.ngPlusWallCells;
      if (!usable || legacyNG || !isInstantTerrainEnabled()) {
        await initTelescope({ workerLayout: typeof Worker !== "undefined" });
        if (legacyNG && myToken === generationToken) restoreNGPlusTerrainCells(ngPlus, usable.biomeData);
      }
      // A saved camera can paint without a new upload. Leave the page thread
      // free for its artwork. A missing snapshot still starts preparation early.
      if (usable && myToken === generationToken && isInstantTerrainEnabled())
        void savedView.then(visible => {
          if (myToken === generationToken && !visible)
            return prepareInstantTerrainResources(usable, () => myToken === generationToken);
        }).catch(error =>
          console.warn("[DynamicMap] Terrain preparation unavailable:", error));
      return usable;
    });
    [result] = await Promise.all([generatorReady, assetsReady]);
    if (myToken !== generationToken) return null;
    restoreTerrain = !!result;

    if (!result) {
      // 2. Generate with unlock state
      t = performance.now();
      window.dispatchEvent(new CustomEvent("biomeGenerationProgress", { detail: { percentage: 0 } }));
      console.log(`[DynamicMap] Generating seed ${seed} (unlocks: ${unlocks ? unlocks.length + "/" + UNLOCK_KEYS.length : "all"})...`);
      result = await generateDynamicMap({ workerLayout: typeof Worker !== "undefined", signal, skyStartedAt, seed, gameMode, ngPlus, dailySeed: isDaily, unlocks, pillarFlags, parallelWorlds: lightMode ? [0] : undefined,
        onTerrainReady: isInstantTerrainEnabled() && !bakedData?.probe.baked ? terrain => {
          if (myToken !== generationToken) return;
          void prepareInstantTerrainResources({ ...terrain, worldCacheKey }, () => myToken === generationToken).catch(error =>
            console.warn("[DynamicMap] Early terrain preparation unavailable:", error));
        } : undefined,
      });
      if (myToken !== generationToken) return null;
      console.log(`[DynamicMap] Generation: ${((performance.now() - t) / 1000).toFixed(2)}s`);

      result.worldCacheKey = worldCacheKey;
      // Save alongside rendering. A reload after completion must see the committed snapshot.
      saving = cacheGeneration(cacheKey, seed, result).catch((e) => console.warn("[DynamicMap] Cache write failed:", e));
    }
    } // end telescope path

    if (!restoreTerrain && isInstantTerrainEnabled() && !bakedData?.probe.baked) {
      void prepareInstantTerrainResources(result, () => myToken === generationToken).catch(error =>
        console.warn("[DynamicMap] Terrain preparation unavailable:", error));
    }

    // 4. Stamp orb POIs with collected flag based on current unlock state.
    //    Daily seed: NEVER mark as collected — always show orbs with spells inside,
    //    since players want to see where all the spells are.
    //    Non-daily: mark collected orbs as empty (spell already taken in a prior run).
    const ORB_UNLOCK_KEYS = [
      "sea_lava", "crumbling_earth", "tentacle", "nuke", "necromancy",
      "bomb_holy", "spiral_shot", "cloud_thunder", "firework",
      "exploding_deer", "material_cement",
    ];
    if (unlocks && !isDaily) {
      const unlockSet = new Set(unlocks);
      for (const pois of Object.values(result.poisByPW)) {
        let orbCounter = 0;
        for (const poi of pois) {
          if (poi.type === "item" && poi.item === "orb") {
            // Assign orbIndex if missing (e.g. from old cached data)
            if ((poi as any).orbIndex == null) (poi as any).orbIndex = orbCounter;
            const idx = (poi as any).orbIndex;
            const key = typeof idx === "number" ? ORB_UNLOCK_KEYS[idx] : (poi as any).unlockKey;
            (poi as any).collected = key ? unlockSet.has(key) : false;
            orbCounter++;
          }
        }
      }
    }

    // 4.5. Assign persistent IDs to POIs recursively so nested items (e.g., boss drops, spawned wands) can be deep-linked
    const assignId = (poi: any, prefix: string, index: number) => {
      if (!poi.id) {
        const type = poi.type || "unknown";
        const x = Math.round(poi.x || 0);
        const y = Math.round(poi.y || 0);
        poi.id = `d-${prefix}_${type}_${x}_${y}_${index}`;
      }
      if (Array.isArray(poi.items)) poi.items.forEach((child: any, i: number) => assignId(child, `${poi.id}_item`, i));
    };
    const checkpoint = createGenerationCheckpoint(undefined, yieldMapTask);
    for (const [pwKey, pois] of Object.entries(result.poisByPW)) {
      const prefix = `pw_${pwKey.replace(/,/g, '_')}`;
      for (let i = 0; i < pois.length; i++) {
        const pause = checkpoint();
        if (pause) {
          await pause;
          if (myToken !== generationToken) return null;
        }
        assignId(pois[i], prefix, i);
      }
    }
    if (bakedData?.generation && bakedData.probe.baked) {
      // Offline reports use these same deep-link IDs. Snapshot the completed
      // data only once per verified set of world publications.
      const regions = bakedData.probe.placements.map(p => p.publication);
      const publication = regions.length && regions.every(Boolean) ? JSON.stringify(regions) : undefined;
      // A fresh private profile has no version marker. Finish any required
      // invalidation before saving this Daily, or the custom-seed warmup will
      // erase the snapshot we just wrote and the next reload must write it again.
      void ensureTelescopeCacheVersion().then(() => cacheGeneration(cacheKey, seed, result, publication)).catch(() => {});
    }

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
      clearSavedTerrainView(viewer);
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
    await renderGenerationResult(viewer as any, result, unlocks, isDaily, onFirstPaint, cacheKey, bakedDZIs, bakedAlreadyPainted, bakedDecorations, false, runStarted, restoreTerrain, recentScenes);
    if (myToken !== generationToken) return null;
    console.log(`[DynamicMap] Render: ${((performance.now() - t) / 1000).toFixed(2)}s`);
    if (saving) await saving;
    if (myToken !== generationToken) return null;
    lastResult = result;
    setWeatherTerrain(viewer, result);
    dynamicRendered = true;

    // Log summary of what was generated
    const allPois = Object.values(result.poisByPW).flat();
    const poiCounts = allPois.reduce(
      (acc, p) => {
        acc[p.type] = (acc[p.type] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );
    console.log("[Telescope] Generated PoI summary:", poiCounts);

    // 5. Export flat POI list for search
    t = performance.now();
    if (onPOIsReady) {
      await publishSearchPOIs(result, onPOIsReady, myToken);
      if (myToken !== generationToken) return null;
    }
    console.log(`[DynamicMap] POI export + index: ${((performance.now() - t) / 1000).toFixed(2)}s`);

    const warmAlternate = async (generate: boolean) => {
      try { await prewarmAlt(seed, isDaily, generate, gameMode, ngPlus); }
      catch (e) { console.warn("[DynamicMap] alt-unlocks pre-warm failed:", e); }
    };
    if (restoreTerrain || bakedData?.probe.baked) void warmAlternate(false);
    if (!bakedData?.probe.baked) {
      const lifetime = scenePrefetchLifetime = new AbortController();
      const gate = createScenePrefetchGate(viewer, lifetime.signal);
      // An initial paint can precede a zoom or pan. Give visible tiles first
      // use of the renderer before generating the alternate unlock state.
      const alternate = !restoreTerrain && gate.wait().then(ready => {
        if (ready && myToken === generationToken) return warmAlternate(true);
      });
      void Promise.allSettled([alternate, prefetchAllSceneBitmaps(() => myToken === generationToken, gate.wait)]).then(() => {
        gate.dispose();
        if (scenePrefetchLifetime === lifetime) scenePrefetchLifetime = undefined;
      });
    }

    return result;
  } catch (err) {
    if (myToken === generationToken) clearSavedTerrainView(viewer);
    if (myToken === generationToken && (err as Error)?.name !== "AbortError")
      console.error("[DynamicMap] Pipeline failed:", err);
    return null;
  } finally {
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
  clearSavedTerrainView(viewer);
  clearSeededSky(viewer);
  scenePrefetchLifetime?.abort();
  scenePrefetchLifetime = undefined;
  releaseParallelWorlds();
  releaseInstantTerrainBackend();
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
