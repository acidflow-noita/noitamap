import type { AppOSD } from './app_osd';
import { fetchDailySeed, fetchPreviousDailySeed } from './data_sources/daily_seed';
import { dynamicGameMode, isDynamicMap, NIGHTMARE_DEFAULT_SEED, type DynamicGameMode, type MapName } from './data_sources/tile_data';
import type { URLState } from './data_sources/url';
import { generationToken } from './initial-daily';
import { isLightMode } from './light-mode';
import { getPillarFlagsFromURL } from './pillars-unlocks';
import { isInstantTerrainEnabled, shouldUseBakedTerrain } from './renderer_settings';
import { isLocalBakeView } from './telescope/baked-dzi-loader';
import { initTelescope } from './telescope/telescope-adapter';
import { TELESCOPE_VERSION } from './telescope/telescope-cache-version';
import { getCachedGeneration } from './telescope/tile-cache';
import { decodeUnlocks, getUnlocksFromURL, getUrlUnlockKind } from './unlocks';

export function generationCacheKey(seed: number, unlockKey: string, isDaily: boolean, mode: DynamicGameMode, ngPlus = 0): string {
  return `${seed}-${unlockKey}${ngPlus > 0 ? `|ng-plus-${ngPlus}` : ""}${mode === "nightmare" ? "|nightmare-wang-v3" : ""}${isDaily ? "|daily-loadout-v1" : ""}`;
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
type Candidate = { token: number; key: string; read: typeof getCachedGeneration };
const initial = new WeakMap<object, Candidate>();

/** Called after mod-tab handoff, in parallel with the toolbar import. Never
 * speculate on a possible publication, create a renderer or run generation.
 * The real request still resolves its full identity and owns every draw. */
export async function startInitialGeneration(route: URLState, opening: Promise<{ osd: AppOSD; map: MapName }>, token: number) {
  const map = route.map ?? 'dynamic-main-branch', seed = route.seed;
  if (generationToken !== token || !isDynamicMap(map) || seed === undefined || route.dailySeed ||
      isLocalBakeView() || !isInstantTerrainEnabled()) return;
  const mode = dynamicGameMode(map), level = route.ngPlus ?? 0;
  const mayBake = shouldUseBakedTerrain(location.search) && level <= 1;
  if (mode === 'nightmare' && mayBake && seed === NIGHTMARE_DEFAULT_SEED) return;
  // Only an already current cache is eligible. Leave invalidation, upgrades
  // and recovery from unavailable storage to the regular request.
  if (localStorage.getItem('noitamap-telescope-version') !== TELESCOPE_VERSION) return;
  if (mode === 'normal') {
    if (await fetchDailySeed() === seed || generationToken !== token) return;
    if (mayBake) {
      const previous = await fetchPreviousDailySeed();
      if (previous === null || previous === seed) return;
    }
  }
  const opened = await opening;
  if (opened.map !== map || generationToken !== token || !isInstantTerrainEnabled()) return;
  const key = generationCacheKey(seed, generationSettings(false, true).unlockKey, false, mode, level);
  // The confirmed live route needs this artwork on both a hit and a miss.
  // initTelescope installs its own interceptors and joins one tab-wide
  // promise. Only the normal foreground request may start the generator.
  void initTelescope({ presentationOnly: true }).catch(() => {}); // Foreground startup retries failures.
  let header: Parameters<ObserveTerrain>[0] | undefined, observer: ObserveTerrain | undefined;
  const pending = getCachedGeneration(key, identity => {
    header = identity;
    observer?.(identity);
  });
  initial.set(opened.osd, { token: token + 1, key, read: (_, notify) => {
    if (header) notify?.(header);
    else observer = notify;
    return pending;
  } });
}

/** An initial snapshot belongs to the first request only. A handoff, mode
 * change or other replacement must do its own lookup. */
export function takeInitialGeneration(viewer: object, token: number, key: string) {
  const candidate = initial.get(viewer);
  initial.delete(viewer);
  return candidate?.token === token && candidate.key === key ? candidate.read : getCachedGeneration;
}
