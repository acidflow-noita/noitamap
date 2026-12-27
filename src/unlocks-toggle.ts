/**
 * Unlocks-toggle: per-POI-card view-mode flip between the seed's unlock
 * variants. Three variants exist conceptually:
 *
 *   "all"  — every spell-unlock enabled. Telescope's native default.
 *   "none" — nothing unlocked. Strictest possible spell pool.
 *   "mod"  — the unlock list supplied via the `?u=` URL param (the
 *            noitamap in-game mod reads save00 and deeplinks here).
 *
 * Without `?u=`: the active toggle has TWO states — "all" ↔ "none".
 * With    `?u=`: THREE states — "mod" → "all" → "none" → "mod" → ...
 *
 * The PRIMARY variant is the one used to generate the visible map:
 *   - no `?u=`  → "all"
 *   - with `?u=`→ "mod"
 *
 * The map requests only the selected variant. POI tooltip cards swap their contents
 * instantly once the requested variant is ready; until then they show an
 * "indexing" placeholder on the lock button.
 *
 * The active view is persisted in localStorage so it survives reloads.
 * Whenever the `?u=` value changes (mod re-deeplinks with fresh save00
 * data), the view is reset to "mod"/primary so the freshest data is shown.
 */

import { generateDynamicMap, type GenerationResult } from "./telescope/telescope-adapter";
import { assignPoiIds } from "./telescope/poi-ids";
import { getDateAndTime } from "./worldgen/generation-settings";
import { generationSeason } from "./worldgen/generation-season";
import { limitMainWorldPOIs } from "./telescope/world-coverage";
import { getUnlocksFromURL, getUrlUnlockKind } from "./unlocks";
import { getSunUnlocks } from "./sun-unlocks";
import { getPillarFlagsFromURL } from "./pillars-unlocks";
import type { DynamicGameMode } from "./data_sources/tile_data";
import { isLightMode } from "./light-mode";
import { getCurrentIsDaily } from "./dynamic-map";

export type UnlockDescriptor = "all" | "none" | "mod";
type AltReadyListener = (descriptor: UnlockDescriptor, seed: number) => void;

const VIEW_STORAGE = "noitamap-unlocks-view";
const URL_KEY_STORAGE = "noitamap-unlocks-url-key";
const SUN_URL_STORAGE = "noitamap-sun-unlocks-url-key";

// Per-seed, per-descriptor cache. Keys: `${seed}|${descriptor}`.
const altCache = new Map<string, GenerationResult>();
const altIndexes = new Map<string, Map<string, any>>();
const pendingDescriptors = new Map<string, Promise<void>>();
let altLifetime = new AbortController();
let readyListeners: AltReadyListener[] = [];
const persistentReadyListeners: AltReadyListener[] = [];
let viewListeners: Array<(v: UnlockDescriptor) => void> = [];

let lastSeedSeen: number | null = null;
let lastMode: DynamicGameMode = "normal";
let lastNGPlus = 0;
let primaryCalendar: ReturnType<typeof getDateAndTime> | undefined;

/** Bind speculative work to the requested seed before any network lookup or
 * primary generation wait. A completed same-seed variant remains reusable. */
export function beginAltSeed(seed: number, gameMode: DynamicGameMode = "normal", ngPlus = 0,
  calendar?: ReturnType<typeof getDateAndTime>): void {
  // Unlock toggles belong to the displayed generation, even if the user
  // opens them after midnight. Only a new primary request can change season.
  if (lastSeedSeen === seed && lastMode === gameMode && lastNGPlus === ngPlus &&
      (!calendar || generationSeason(primaryCalendar) === generationSeason(calendar))) return;
  if (lastSeedSeen !== null) resetAltCache();
  lastSeedSeen = seed;
  lastMode = gameMode;
  lastNGPlus = ngPlus;
  primaryCalendar = calendar ?? getDateAndTime();
}

/** True if the page was opened with a `?u=<base64>` URL parameter — i.e. the
 *  noitamap in-game mod supplied a fresh unlock list from save00. The
 *  shareable shorthand tokens (`?u=all`, `?u=none`) are NOT mod-sourced. */
export function isModSourced(): boolean {
  return getUrlUnlockKind() === "mod";
}

/** Set of view descriptors the user can cycle through. */
export function availableDescriptors(): UnlockDescriptor[] {
  // Daily seeds are always all-unlocked: the lock toggle is disabled and only
  // "all" is valid. This also makes prewarmAlt a no-op on dailies (its loop is
  // "every available descriptor except the primary 'all'"), so the wasteful ~4s
  // background generation that was throttling the baked-DZI load never runs.
  if (getCurrentIsDaily()) return ["all"];
  return isModSourced() ? ["mod", "all", "none"] : ["all", "none"];
}

// The primary descriptor is *locked* to whatever URL state was present on
// first call (i.e. the descriptor used to GENERATE the initial map). User
// toggles never change this — they only flip the *active* view, which may
// pull alt-cached variants. A fresh mod payload explicitly resets this too.
let _primary: UnlockDescriptor | null = null;

/** An in-page mod handoff can replace both spell and pillar inputs for the
 * same seed. Retire variants computed from the preceding payload. */
export function resetUnlocksForNavigation(): void {
  resetAltCache();
  _primary = null;
}

/** Which variant is used to *generate* the visible map / primary POI list. */
export function primaryDescriptor(): UnlockDescriptor {
  if (_primary !== null) return _primary;
  const kind = getUrlUnlockKind();
  if (kind === "mod") _primary = "mod";
  else if (kind === "none") _primary = "none";
  else _primary = "all";
  return _primary;
}

/** Reset persisted view only when the URL just took on a fresh mod payload
 *  (base64 list). The `all`/`none` shorthand tokens are user-initiated view
 *  changes — never reset on those. */
function resetViewIfModChanged(): void {
  try {
    const params = new URLSearchParams(window.location.search);
    const cur = params.get("u") || "";
    const sun = params.get("sun") || "";
    const last = localStorage.getItem(URL_KEY_STORAGE) || "";
    const lastSun = localStorage.getItem(SUN_URL_STORAGE) || "";
    if (cur === last && sun === lastSun) return;
    localStorage.setItem(URL_KEY_STORAGE, cur);
    localStorage.setItem(SUN_URL_STORAGE, sun);
    const curIsMod = cur !== "" && cur !== "all" && cur !== "none";
    if (curIsMod) {
      localStorage.setItem(VIEW_STORAGE, "mod");
    }
  } catch { /* private mode etc. */ }
}

export function getActiveDescriptor(): UnlockDescriptor {
  // Daily: force all-unlocked regardless of any view persisted from a prior
  // non-daily session, so the map/orbs/chests/cards never try to show a
  // restricted variant that is never generated for dailies.
  if (getCurrentIsDaily()) return "all";
  resetViewIfModChanged();
  let stored: string | null = null;
  try { stored = localStorage.getItem(VIEW_STORAGE); } catch { /* noop */ }
  const allowed = availableDescriptors();
  if (stored && (allowed as string[]).includes(stored)) return stored as UnlockDescriptor;
  return primaryDescriptor();
}

export function getActiveSunUnlocks() {
  const mask = new URLSearchParams(window.location.search).get("sun");
  // Daily terrain always uses the complete spell pool. A companion link can
  // still specify the two independent altar flags from the player's save.
  const hasDailyFlags = getCurrentIsDaily() && mask !== null && getUrlUnlockKind() === "mod";
  return getSunUnlocks(hasDailyFlags ? "mod" : getActiveDescriptor(), mask);
}

export function setActiveDescriptor(desc: UnlockDescriptor): void {
  try { localStorage.setItem(VIEW_STORAGE, desc); } catch { /* noop */ }
  for (const cb of viewListeners) cb(desc);
}

export function onActiveDescriptorChange(cb: (v: UnlockDescriptor) => void): () => void {
  viewListeners.push(cb);
  return () => { viewListeners = viewListeners.filter((c) => c !== cb); };
}

/** Cycle to the next allowed descriptor in the configured order. */
export function cycleDescriptor(): UnlockDescriptor {
  const all = availableDescriptors();
  const idx = all.indexOf(getActiveDescriptor());
  const next = all[(idx + 1) % all.length];
  setActiveDescriptor(next);
  return next;
}

/** Bitmap icon class for each descriptor (per user spec: controller for mod). */
export function descriptorIcon(desc: UnlockDescriptor): string {
  if (desc === "mod") return "bi-controller";
  return desc === "none" ? "bi-lock-fill" : "bi-unlock-fill";
}

/** Translates a descriptor to the raw unlocks list passed into telescope. */
function descriptorToUnlocks(desc: UnlockDescriptor): string[] | null {
  if (desc === "all") return null;
  if (desc === "none") return [];
  // "mod" — reuse the URL/localStorage value.
  return getUnlocksFromURL();
}

/** True when this descriptor's POI data is available (either it's the
 *  primary — which is always live — or the alt cache has it). */
export function isVariantReady(desc: UnlockDescriptor, seed?: number): boolean {
  if (desc === primaryDescriptor()) return true;
  const s = seed ?? lastSeedSeen;
  if (s == null) return false;
  return altCache.has(`${s}|${desc}`);
}

/** Look up the POI's variant by primary id. Returns null if the variant
 *  isn't cached (caller should fall back to primary or show indexing). */
export function getPoiVariant(desc: UnlockDescriptor, primaryId: string | undefined): any | null {
  if (!primaryId) return null;
  if (desc === primaryDescriptor()) return null; // caller already has primary
  const s = lastSeedSeen;
  if (s == null) return null;
  const idx = altIndexes.get(`${s}|${desc}`);
  return idx?.get(primaryId) ?? null;
}

export function getAltResult(desc: UnlockDescriptor, seed?: number): GenerationResult | null {
  if (desc === primaryDescriptor()) return null;
  const s = seed ?? lastSeedSeen;
  if (s == null) return null;
  return altCache.get(`${s}|${desc}`) ?? null;
}

export function onAltReady(cb: AltReadyListener, persistent = false): () => void {
  if (persistent) {
    persistentReadyListeners.push(cb);
    return () => {
      const idx = persistentReadyListeners.indexOf(cb);
      if (idx !== -1) persistentReadyListeners.splice(idx, 1);
    };
  } else {
    readyListeners.push(cb);
    return () => { readyListeners = readyListeners.filter((c) => c !== cb); };
  }
}

/** Walk a flat POI tree and index every node by id. */
function indexPois(result: GenerationResult): Map<string, any> {
  const map = new Map<string, any>();
  const walk = (arr: any[]) => {
    for (const p of arr) {
      if (p?.id) map.set(p.id, p);
      if (Array.isArray(p?.items)) walk(p.items);
    }
  };
  for (const pois of Object.values(result.poisByPW)) walk(pois as any[]);
  return map;
}

/** Generate one alt variant for the given seed + descriptor. Idempotent;
 *  silently swallows races (seed-change cancellation, multiple callers
 *  for the same key, etc.). Resolves after the variant is in cache (or
 *  failed). */
function ensureVariant(seed: number, isDaily: boolean, desc: UnlockDescriptor): Promise<void> {
  const cacheKey = `${seed}|${desc}`;
  if (seed !== lastSeedSeen || altCache.has(cacheKey) || desc === primaryDescriptor()) return Promise.resolve();
  const existing = pendingDescriptors.get(cacheKey);
  if (existing) return existing;
  const lifetime = altLifetime;
  const input = {
    workerLayout: typeof Worker !== "undefined",
    seed,
    ngPlus: lastNGPlus,
    gameMode: lastMode,
    dailySeed: isDaily,
    calendar: primaryCalendar,
    unlocks: descriptorToUnlocks(desc),
    // Pillars track real achievements, independent of the spell-unlock toggle.
    pillarFlags: getPillarFlagsFromURL(),
    parallelWorlds: isLightMode() ? [0] : undefined,
    signal: lifetime.signal,
  };
  const pending = Promise.resolve().then(async () => {
    lifetime.signal.throwIfAborted();
    const result = await generateDynamicMap(input);
    lifetime.signal.throwIfAborted();
    await assignPoiIds(result.poisByPW, lifetime.signal);
    lifetime.signal.throwIfAborted();
    if (isLightMode()) limitMainWorldPOIs(result);
    altCache.set(cacheKey, result);
    altIndexes.set(cacheKey, indexPois(result));
    const listeners = [...readyListeners, ...persistentReadyListeners];
    for (const cb of listeners) {
      if (lifetime.signal.aborted) break;
      try { cb(desc, seed); } catch { /* swallow */ }
    }
  }).catch(e => {
    if (!lifetime.signal.aborted) console.warn(`[unlocks-toggle] variant ${desc} pre-warm failed:`, e);
  }).finally(() => {
    // A reset can start a new request for the same key before this settles.
    if (pendingDescriptors.get(cacheKey) === pending) pendingDescriptors.delete(cacheKey);
  });
  pendingDescriptors.set(cacheKey, pending);
  return pending;
}

/** Background pre-warm of every non-primary variant. Called after the
 *  primary render completes; fires the generations sequentially so we
 *  don't thrash telescope's PRNG / cache. */
export async function prewarmAlt(seed: number, isDaily: boolean, generate = true, gameMode: DynamicGameMode = "normal", ngPlus = 0): Promise<void> {
  beginAltSeed(seed, gameMode, ngPlus);
  if (isDaily) return;
  if (!generate) {
    // A saved non-primary view is a real request, including after a reload.
    const selected = getActiveDescriptor();
    if (selected !== primaryDescriptor()) await ensureVariant(seed, false, selected);
    return;
  }
  const lifetime = altLifetime;
  const primary = primaryDescriptor();
  for (const desc of availableDescriptors()) {
    if (lifetime.signal.aborted) return;
    if (desc === primary) continue;
    // Sequential — telescope generation isn't cheap and we don't want to
    // contend with the user's next interaction.
    await ensureVariant(seed, isDaily, desc);
  }
}

/** Request a specific variant on demand (e.g. user clicks the lock toggle
 *  before the background pre-warm got to that descriptor). Resolves once
 *  the variant is ready, or rejects if generation fails. */
export async function requestVariant(desc: UnlockDescriptor): Promise<void> {
  const s = lastSeedSeen;
  if (s == null) return;
  if (isVariantReady(desc, s)) return;
  // We need isDaily to regenerate; not stored here. Pass false — daily
  // worlds always pre-warm with all-unlocked anyway, and the alt for the
  // mod case isn't a daily.
  await ensureVariant(s, /* isDaily */ false, desc);
}

/** Reset cache when seed changes. */
export function resetAltCache(): void {
  altLifetime.abort();
  altLifetime = new AbortController();
  altCache.clear();
  altIndexes.clear();
  pendingDescriptors.clear();
  readyListeners = [];
  lastSeedSeen = null;
  primaryCalendar = undefined;
}

// Debug
if (typeof window !== "undefined") {
  (window as any).__unlocksState = () => ({
    modSourced: isModSourced(),
    primary: primaryDescriptor(),
    active: getActiveDescriptor(),
    available: availableDescriptors(),
    seed: lastSeedSeen,
    cached: Array.from(altCache.keys()),
    pending: Array.from(pendingDescriptors.keys()),
  });
}
