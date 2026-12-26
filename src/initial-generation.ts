import { prepareScenePixelInputs } from './telescope/prepared-scene-pixels';
import { openingKey, primeOpeningCamera } from './telescope/opening-camera';
import type { AppOSD } from './app_osd';
import { fetchDailySeed, fetchPreviousDailySeed } from './data_sources/daily_seed';
import { dynamicGameMode, isDynamicMap, NIGHTMARE_DEFAULT_SEED, type DynamicGameMode, type MapName } from './data_sources/tile_data';
import type { URLState } from './data_sources/url';
import { generationToken } from './initial-daily';
import { previousTerrainSeed } from './opening-workers';
import { isLightMode } from './light-mode';
import { getPillarFlagsFromURL } from './pillars-unlocks';
import { isInstantTerrainEnabled, shouldUseBakedTerrain } from './renderer_settings';
import { isLocalBakeView } from './telescope/baked-dzi-loader';
import { initTelescope, prewarmParallelWorlds } from './telescope/telescope-adapter';
import { TELESCOPE_VERSION } from './telescope/telescope-cache-version';
import { getCachedGeneration } from './telescope/tile-cache';
import { GENERATION_READ_WAIT_MS } from './telescope/generation-cache-records';
import { useParallelPipeline } from './telescope/parallel-pipeline';
import { telescopeCacheKey } from './telescope/cache-identity';
import { preloadPreviousTerrain, previousTerrainHint } from './telescope/instant-terrain-backend';
import { roomArtwork, roomMaterials } from './telescope/room-inputs';
import { provenance as sceneRevision } from 'virtual:noitamap-telescope-asset-identity';
import { decodeUnlocks, getUnlocksFromURL, getUrlUnlockKind } from './unlocks';

export function generationCacheKey(seed: number, unlockKey: string, isDaily: boolean, mode: DynamicGameMode, ngPlus = 0): string {
  // Older NG+ and Nightmare records include items from empty Snowy Chasm callbacks.
  const chasm = ngPlus > 0 || mode === "nightmare" ? "|snowchasm-items-v1" : "";
  return `${seed}-${unlockKey}${ngPlus > 0 ? `|ng-plus-${ngPlus}` : ""}${mode === "nightmare" ? "|nightmare-wang-v3" : ""}${chasm}${isDaily ? "|daily-loadout-v1" : ""}`;
}

/** Previewing a URL must not persist a mod payload before its request owns
 * the viewer. A missing payload still uses the normal stored unlock list. */
export function generationSettings(forceAll: boolean, preview = false) {
  const kind = getUrlUnlockKind();
  let unlocks = preview && kind === 'mod'
    ? decodeUnlocks(new URLSearchParams(location.search).get('u')!)
    : getUnlocksFromURL();
  if (forceAll) unlocks = null;
  else if (kind === 'none') unlocks = [];
  const lightMode = isLightMode();
  const pillarFlags = getPillarFlagsFromURL();
  const pillarKey = pillarFlags ? 'p' + pillarFlags.length + ':' + pillarFlags.slice().sort().join(',') : 'p-';
  const unlockKey = (unlocks ? unlocks.sort().join(',') : 'all') + (lightMode ? '|lm' : '') + '|' + pillarKey;
  return { unlocks, lightMode, pillarFlags, unlockKey };
}

type ObserveTerrain = NonNullable<Parameters<typeof getCachedGeneration>[1]>;
type Candidate = { token: number; key: string; read: typeof getCachedGeneration; expiry?: ReturnType<typeof setTimeout> };
const initial = new WeakMap<object, Candidate>();

function startSnapshot(viewer: object, token: number, key: string, provisional = false) {
  let header: Parameters<ObserveTerrain>[0] | undefined, observer: ObserveTerrain | undefined;
  const pending = getCachedGeneration(key, identity => {
    header = identity;
    observer?.(identity);
  });
  const candidate: Candidate = { token: token + 1, key, read: (_, notify) => {
    if (header) notify?.(header);
    else observer = notify;
    return pending;
  } };
  initial.set(viewer, candidate);
  // A new Daily can take the baked route and never visit the live reader.
  // Bound the lifetime of that unused world to one cache-read window.
  if (provisional) candidate.expiry = setTimeout(() => {
    if (initial.get(viewer) === candidate) initial.delete(viewer);
  }, GENERATION_READ_WAIT_MS);
}

/** Called after mod-tab handoff, in parallel with the toolbar import.
 * The real request still resolves its full identity and owns every draw. */
export async function startInitialGeneration(route: URLState, opening: Promise<{ osd: AppOSD; map: MapName }>, token: number) {
  const map = route.map ?? 'dynamic-main-branch', seed = route.seed;
  if (generationToken !== token || !isDynamicMap(map) || seed === undefined || route.dailySeed ||
      isLocalBakeView() || !isInstantTerrainEnabled()) return;
  const mode = dynamicGameMode(map), level = route.ngPlus ?? 0;
  const mayBake = shouldUseBakedTerrain(location.search) && level <= 1;
  if (mode === 'nightmare' && mayBake && seed === NIGHTMARE_DEFAULT_SEED) return;
  const cacheKey = () => generationCacheKey(seed, generationSettings(false, true).unlockKey, false, mode, level);
  let started: string | undefined;
  // On a same-tab desktop reload, read the previous live snapshot during
  // Daily revalidation. A different publication, seed, mode or unlock key
  // cannot consume it. No request for artwork or generation starts here.
  if (mode === 'normal' && !level && !isLightMode() && useParallelPipeline() && previousTerrainSeed(seed) &&
      localStorage.getItem('noitamap-telescope-version') === TELESCOPE_VERSION) {
    const opened = await opening;
    if (opened.map !== map || generationToken !== token || !isInstantTerrainEnabled()) return;
    started = cacheKey();
    startSnapshot(opened.osd, token, started, true);
    // The foreground request can take ownership before the Daily probes
    // finish. Decode the matching camera now, without displaying it.
    const hint = previousTerrainHint(telescopeCacheKey(started, true), sceneRevision);
    if (hint) primeOpeningCamera(opened.osd, openingKey(hint.world));
  }
  if (mode === 'normal') {
    if (await fetchDailySeed() === seed || generationToken !== token) return;
    if (mayBake) {
      const previous = await fetchPreviousDailySeed();
      if (previous === null || previous === seed) return;
    }
  }
  const opened = await opening;
  if (opened.map !== map || generationToken !== token || !isInstantTerrainEnabled()) return;
  // The confirmed live route needs this artwork on both a hit and a miss.
  // Join the tab's shared scene preparation. Only an active foreground
  // request may start the generator on a cache miss.
  void prepareScenePixelInputs();
  void initTelescope({ presentationOnly: true }).catch(() => {}); // Foreground startup retries failures.
  // New visitors also need the immutable scene inputs. Only a matching cache
  // receipt permits a snapshot read before normal version invalidation.
  if (localStorage.getItem('noitamap-telescope-version') !== TELESCOPE_VERSION) {
    // The normal request will invalidate this stale cache. Its side worlds can
    // load seed-independent templates now, coalescing with the foreground job.
    if (!isLightMode()) prewarmParallelWorlds();
    return;
  }
  const key = cacheKey();
  if (mode === 'normal' && !level && !isLightMode() && useParallelPipeline()) {
    const prior = preloadPreviousTerrain(seed, telescopeCacheKey(key, true), sceneRevision);
    if (prior) {
      opened.osd.viewer?.staticBackgroundResidency?.prioritizeRestore?.();
      primeOpeningCamera(opened.osd, openingKey(prior));
      // The regular desktop viewer will need the same immutable room
      // materials after this read. Start the nested texture imports now,
      // with Telescope's interceptors installed and its atlas in flight.
      void Promise.allSettled([
        roomArtwork(), roomMaterials(),
        import('./telescope/terrain-scenes').then(api => api.loadSceneMaterialPainter()),
      ]);
    }
  }
  if (started !== key) startSnapshot(opened.osd, token, key);
}

/** An initial snapshot belongs to the first request only. A handoff, mode
 * change or other replacement must do its own lookup. */
export function takeInitialGeneration(viewer: object, token: number, key: string) {
  const candidate = initial.get(viewer);
  initial.delete(viewer);
  clearTimeout(candidate?.expiry);
  return candidate?.token === token && candidate.key === key ? candidate.read : getCachedGeneration;
}
