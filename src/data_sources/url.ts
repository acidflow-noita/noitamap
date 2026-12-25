import type { AppState } from '../app';
import { mapSettingKeys, normalizeMapSettings } from '../map-settings';
import { applyClassicLock } from '../start-map';

import { asMapName, NG_PLUS_MAP, ngPlusForMap, type MapName } from './tile_data';
import type { OverlayKey } from './overlays';
import {
  overlayToShort,
  shortToOverlay,
  mapToShort,
  shortToMap,
  sidebarToShort,
  shortToSidebar,
} from './param-mappings';

// URL parsing must not initialize the overlay renderer. The complete canonical
// mapping is checked against OverlayKey by TypeScript.
const isValidOverlayKey = (name: string | undefined): name is OverlayKey =>
  typeof name === 'string' && shortToOverlay(name) === name;

/**
 * Extended app state with overlays and sidebar
 */
export interface URLState extends Partial<AppState> {
  overlays?: OverlayKey[];
  sidebarOpen?: boolean;
  /** Seed Report sidebar open state — `?sr=1`. */
  seedReportOpen?: boolean;
  canvas?: 'map' | 'black' | 'white';
  /** Seed number for dynamic map */
  seed?: number;
  /** Daily generation mode. Without an explicit seed, resolve today's daily. */
  dailySeed?: boolean;
  ngPlus?: number;
  /** Search query string */
  query?: string;
  filters?: string[];
  /** Target POI ID to automatically open popup for */
  targetPoiId?: string;
  spawnCreatureId?: string;
}

/**
 * Desired URL param order: x, y, z (zoom), m (map), se (seed), ds (daily seed), o (overlays), s (sidebar), c (canvas), poi (targetPoiId), q (search), f (filters), sr (seed report), u (unlocks descriptor / mod payload)
 * Short params used for encoding, decoder accepts both short and long names
 */
export const PARAM_ORDER = ['x', 'y', 'z', 'm', 'se', 'ds', 'ng', 'o', 's', 'c', 'poi', 'spawn', 'q', 'f', 'sr', 'u', 'p', 'sun', ...mapSettingKeys];

/** Only local creature IDs belong in this parameter, never paths or URLs. */
export function normalizeSpawnCreatureId(value: string | null | undefined): string | undefined {
  return value && /^[A-Za-z0-9_.-]{1,256}$/.test(value) && value !== '.' && value !== '..'
    ? value
    : undefined;
}


/**
 * Reorder URL search params to maintain consistent order
 * Also cleans up old long param names, replacing them with short versions
 */
export function reorderParams(url: URL): void {
  normalizeMapSettings(url.searchParams);
  const params: [string, string][] = [];

  // Map old param names to new short names for cleanup
  const OLD_TO_NEW: Record<string, string> = {
    zoom: 'z',
    map: 'm',
    overlays: 'o',
    sidebar: 's',
    canvas: 'c',
  };

  // Collect all params in desired order
  for (const key of PARAM_ORDER) {
    const value = url.searchParams.get(key);
    if (value !== null) {
      params.push([key, value]);
    }
  }

  // Clear short params and old long params
  for (const key of PARAM_ORDER) {
    url.searchParams.delete(key);
  }
  for (const oldKey of Object.keys(OLD_TO_NEW)) {
    url.searchParams.delete(oldKey);
  }

  // Re-add in order
  for (const [key, value] of params) {
    url.searchParams.set(key, value);
  }
}

/**
 * Given a value from the query string, return a number if it's a valid integer
 * or null if it's invalid
 */
export const intQueryValue = (value: string | null): number | null => {
  if (value === null) return null;

  const num = parseInt(value, 10);
  if (Number.isNaN(num)) return null;
  return num;
};

/**
 * Get param value, checking both short and long names
 */
function getParam(url: URL, shortName: string, longName: string): string | null {
  return url.searchParams.get(shortName) ?? url.searchParams.get(longName);
}

/**
 * Convert a URL `z` (logZoom) int into OSD viewport zoom.
 * Inverse of `logZoomFromZoom`. Larger logZoom = more zoomed out.
 */
export const zoomFromLogZoom = (logZoom: number): number => Math.pow(2, logZoom / -100);

/**
 * Convert an OSD viewport zoom into the URL `z` (logZoom) int.
 */
export const logZoomFromZoom = (zoom: number): number => Math.log2(zoom) * -100;

/**
 * Take the window's URL and return partial application state
 * Accepts both short (z, m, o, s) and long (zoom, map, overlays, sidebar) param names
 */
export function parseURL(href = window.location.toString()): URLState {
  const url = new URL(href);

  const x = intQueryValue(url.searchParams.get('x'));
  const y = intQueryValue(url.searchParams.get('y'));

  const logZoom = intQueryValue(getParam(url, 'z', 'zoom'));
  const zoom = logZoom !== null ? zoomFromLogZoom(logZoom) : null;

  // Accept both short and long map names
  const mapParam = getParam(url, 'm', 'map');
  const map = mapParam ? (shortToMap(mapParam) ?? asMapName(mapParam)) : undefined;

  let pos = undefined;
  if (x !== null && y !== null && zoom !== null) {
    pos = { x, y, zoom };
  }

  // Parse overlays - accept both short (o) and long (overlays) param names
  // and both short (st, bo, etc.) and long (structures, bosses, etc.) values
  const overlaysParam = getParam(url, 'o', 'overlays');
  const overlays: OverlayKey[] = [];
  if (overlaysParam) {
    for (const key of overlaysParam.split(',')) {
      const overlay = shortToOverlay(key);
      if (overlay) {
        overlays.push(overlay);
      } else if (isValidOverlayKey(key)) {
        // Fallback for any valid overlay key not in mapping
        overlays.push(key);
      }
    }
  }

  // Get sidebar open state - accept both short and long param names and values
  const sidebarParam = getParam(url, 's', 'sidebar');
  const sidebarOpen = shortToSidebar(sidebarParam);

  // Get canvas background - accept both short and long param names
  const canvasParam = getParam(url, 'c', 'canvas');
  let canvas: 'map' | 'black' | 'white' | undefined = undefined;
  if (canvasParam === 'b' || canvasParam === 'black') {
    canvas = 'black';
  } else if (canvasParam === 'w' || canvasParam === 'white') {
    canvas = 'white';
  } else if (canvasParam === 'm' || canvasParam === 'map') {
    canvas = 'map';
  }

  // Parse seed params for dynamic map
  const seedParam = url.searchParams.get('se');
  const seed = seedParam !== null ? intQueryValue(seedParam) ?? undefined : undefined;
  const dsParam = url.searchParams.get('ds');
  const dailySeed = dsParam === '1' || dsParam === 'true' || undefined;

  // Decode search
  const queryParam = getParam(url, 'q', 'search');
  const query = queryParam || undefined;

  const fParam = getParam(url, 'f', 'filters');
  let filters: string[] | undefined = undefined;
  if (fParam) {
    try {
      filters = fParam.split(',');
    } catch {
      filters = undefined;
    }
  }

  // Get targeted POI ID
  const poiParam = getParam(url, 'poi', 'targetPoiId') || getParam(url, 'pid', 'targetPoiId');
  const targetPoiId = poiParam || undefined;
  const spawnCreatureId = normalizeSpawnCreatureId(url.searchParams.get('spawn'));

  // Seed report open state — accept `sr` (short) or `seedReport` (long).
  const seedReportParam = getParam(url, 'sr', 'seedReport');
  const seedReportOpen = seedReportParam === '1' || seedReportParam === 'true';

  const ngPlus = map === NG_PLUS_MAP ? ngPlusForMap(map, url.searchParams.get('ng')) : undefined;
  return { pos, map, overlays, sidebarOpen, canvas, seed, dailySeed, ngPlus, query, filters, targetPoiId, spawnCreatureId, seedReportOpen };
}

/** Public links use integer coordinates and logarithmic zoom. Only a reload
 * of this history entry may restore the exact camera that produced them.
 * Reading a link, a mod handoff or a different run always uses its own URL. */
export function openingURL(): URLState {
  const url = new URL(window.location.href);
  const entry = { ...window.history.state };
  normalizeMapSettings(url.searchParams);
  applyClassicLock(url, entry);
  if (url.href !== window.location.href) window.history.replaceState(entry, '', url);
  const route = parseURL(url.href);
  try {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const saved = window.history.state?.mapCamera;
    if (navigation?.type !== 'reload' || !saved || !route.pos || route.targetPoiId) return route;
    const { x, y, zoom } = saved;
    const params = new URLSearchParams(window.location.search);
    if (route.map === saved.map && ['se', 'ds', 'ng'].every(key => params.get(key) === saved[key]) &&
        [x, y, zoom].every(Number.isFinite) && zoom > 0 && x.toFixed(0) === params.get('x') &&
        y.toFixed(0) === params.get('y') && logZoomFromZoom(zoom).toFixed(0) === params.get('z'))
      route.pos = { x, y, zoom };
  } catch { /* History and navigation timing are optional. */ }
  return route;
}

/** Set or clear a requested creature spawn overlay without changing other state. */
export function updateURLWithCreatureSpawn(id?: string): void {
  const url = new URL(window.location.toString());
  const creatureId = normalizeSpawnCreatureId(id);
  if (creatureId) {
    url.searchParams.set('spawn', creatureId);
  } else {
    url.searchParams.delete('spawn');
  }
  reorderParams(url);
  window.history.replaceState(null, '', url.toString());
}


/**
 * Clear the target POI ID from the window URL without a full AppState rewrite
 */
export function clearTargetPoiId() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('poi') && !url.searchParams.has('pid')) {
      return;
    }
    url.searchParams.delete('poi');
    url.searchParams.delete('pid');
    
    const cleanUrl = url.pathname + url.search + url.hash;
    window.history.replaceState({}, '', cleanUrl);
  } catch (error) {
    console.error("[Noitamap] Error clearing POI from URL:", error);
  }
}

/**
 * Take complete application state and write it to the window's URL
 * Uses short param names for compact URLs
 */
export function updateURL(data: AppState) {
  const url = new URL(window.location.toString());

  url.searchParams.set('x', data.pos.x.toFixed(0));
  url.searchParams.set('y', data.pos.y.toFixed(0));
  url.searchParams.set('z', logZoomFromZoom(data.pos.zoom).toFixed(0));
  url.searchParams.set('m', mapToShort(data.map as MapName));
  if (data.map !== NG_PLUS_MAP) url.searchParams.delete('ng');
  // Note: we don't dynamically update the URL with the search query character by character
  // If we wanted to, we would set 'q' param here. Let's just leave it out from AppState updates.
  reorderParams(url);
  const { x, y, zoom } = data.pos;
  const mapCamera = { x, y, zoom, map: data.map, se: url.searchParams.get('se'),
    ds: url.searchParams.get('ds'), ng: url.searchParams.get('ng') };
  window.history.replaceState({ ...window.history.state, mapCamera }, '', url.toString());
}

/**
 * Sync the search query and active filters to the URL
 */
export function updateURLWithSearch(query: string, filters: Set<string>) {
  const url = new URL(window.location.toString());
  if (query.trim()) {
    url.searchParams.set('q', query.trim());
  } else {
    url.searchParams.delete('q');
  }
  
  if (filters.size > 0) {
    url.searchParams.set('f', Array.from(filters).join(','));
  } else {
    url.searchParams.delete('f');
  }

  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

/**
 * Get currently enabled overlays from the DOM
 */
export function getEnabledOverlays(): OverlayKey[] {
  const overlays: OverlayKey[] = [];
  const togglers = document.querySelectorAll('.overlayToggler:checked');
  for (const toggler of togglers) {
    if (toggler instanceof HTMLInputElement) {
      const key = toggler.dataset.overlayKey;
      if (isValidOverlayKey(key)) {
        overlays.push(key);
      }
    }
  }
  return overlays;
}

/**
 * Update URL with overlays state (uses short param name and values)
 */
export function updateURLWithOverlays(overlays: OverlayKey[]) {
  const url = new URL(window.location.toString());
  if (overlays.length > 0) {
    const shortOverlays = overlays.map(overlayToShort);
    url.searchParams.set('o', shortOverlays.join(','));
  } else {
    url.searchParams.delete('o');
  }
  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

/**
 * Update URL with sidebar open state (uses short param name and value)
 */
export function updateURLWithSidebar(isOpen: boolean) {
  const url = new URL(window.location.toString());
  const shortValue = sidebarToShort(isOpen);
  if (shortValue) {
    url.searchParams.set('s', shortValue);
  } else {
    url.searchParams.delete('s');
  }
  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

/**
 * Update URL with Seed Report open state (`sr=1` when open, removed otherwise).
 */
export function updateURLWithSeedReport(isOpen: boolean) {
  const url = new URL(window.location.toString());
  if (isOpen) {
    url.searchParams.set('sr', '1');
  } else {
    url.searchParams.delete('sr');
    url.searchParams.delete('seedReport');
  }
  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

/**
 * Update URL with the active unlocks descriptor.
 *   - `all` / `none` are written as shareable shorthand tokens.
 *   - `mod` restores the cached base64 unlock payload from localStorage (the
 *     one captured the first time the in-game mod deeplinked with
 *     ?u=<base64>). If no cache exists, the param is stripped.
 *
 * Also syncs `noitamap-unlocks-url-key` so unlocks-toggle's
 * resetViewIfModChanged() doesn't treat the write as a fresh mod deeplink
 * and stomp the user's chosen view.
 */
export function updateURLWithUnlocks(desc: 'all' | 'none' | 'mod') {
  const url = new URL(window.location.toString());
  if (desc === 'all') {
    url.searchParams.set('u', 'all');
  } else if (desc === 'none') {
    url.searchParams.set('u', 'none');
  } else {
    // desc === 'mod' — restore the cached base64 payload, or strip if none.
    try {
      const cached = localStorage.getItem('noitamap-unlocks');
      if (cached) url.searchParams.set('u', cached);
      else url.searchParams.delete('u');
    } catch {
      url.searchParams.delete('u');
    }
  }
  reorderParams(url);
  window.history.replaceState(null, '', url.toString());
  // Keep the URL_KEY_STORAGE in lockstep so the unlocks-toggle module
  // doesn't interpret our own write as an external mod re-deeplink.
  try {
    const cur = url.searchParams.get('u') || '';
    localStorage.setItem('noitamap-unlocks-url-key', cur);
  } catch { /* noop */ }
}

/**
 * Update URL with canvas background state (uses short param name and short values)
 */
export function updateURLWithCanvas(canvas: 'map' | 'black' | 'white') {
  const url = new URL(window.location.toString());
  if (canvas === 'map') {
    url.searchParams.delete('c');
  } else {
    const shortVal = canvas === 'black' ? 'b' : 'w';
    url.searchParams.set('c', shortVal);
  }
  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

/**
 * Pin a dynamic seed and its generation mode. Daily-mode links retain this
 * exact seed on reload; only a ds-only URL means "load today's daily".
 */
export function updateURLWithSeed(seed: number, isDailySeed: boolean) {
  const url = new URL(window.location.toString());
  url.searchParams.set('se', seed.toString());
  if (isDailySeed) {
    url.searchParams.set('ds', '1');
  } else {
    url.searchParams.delete('ds');
  }
  reorderParams(url);
  window.history.replaceState(null, '', url.toString());
}

/** Level one is the default for Dynamic NG+. */
export function updateURLWithNGPlus(level: number): void {
  const url = new URL(window.location.href);
  if (level > 1) url.searchParams.set('ng', String(level));
  else url.searchParams.delete('ng');
  reorderParams(url);
  window.history.replaceState(window.history.state, '', url.toString());
}

export function clearSeedParams() {
  const url = new URL(window.location.toString());
  url.searchParams.delete('se');
  url.searchParams.delete('ds');
  url.searchParams.delete('ng');
  reorderParams(url);
  window.history.replaceState(null, '', url.toString());
}
