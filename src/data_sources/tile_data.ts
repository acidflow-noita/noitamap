import json from '../data/tilesources.json';
import { takeInitialDailyResponse } from './daily_seed';
import { STARTUP_REQUEST_TIMEOUT_MS } from '../startup';

export type TileData = {
  url: string;
  dziContent: string;
  /** null means the capture host returned 404 for currentVersion.txt.
   * An omitted value is unknown and still needs an independent check. */
  versionHint?: string | null;
};

export type MapName = keyof typeof tileSources;
export const NG_PLUS_MAP = 'new-game-plus-dynamic-main-branch';
export const MAX_NG_PLUS = 28;
export type DynamicMapName = 'dynamic-main-branch' | 'nightmare-dynamic-main-branch' | typeof NG_PLUS_MAP;

/** The level range matches the pinned Telescope engines' NG+ selector. */
export function ngPlusForMap(name: string | null | undefined, value: string | null): number {
  if (name !== NG_PLUS_MAP) return 0;
  const level = value && /^\d+$/.test(value) ? Number(value) : 1;
  return Number.isInteger(level) && level >= 1 && level <= MAX_NG_PLUS ? level : 1;
}
export type DynamicGameMode = 'normal' | 'nightmare';
export const NIGHTMARE_DEFAULT_SEED = 786433191;
export const dynamicGameMode = (name?: string | null): DynamicGameMode =>
  name === 'nightmare-dynamic-main-branch' ? 'nightmare' : 'normal';


export const isDynamicMap = (name: string | null | undefined): name is DynamicMapName =>
  name === 'dynamic-main-branch' || name === 'nightmare-dynamic-main-branch' || name === NG_PLUS_MAP;

type TileSourceMap = Record<string, TileData[]>;

const tileSources = json satisfies TileSourceMap;
const versionCache = new Map<string, string>();
const latestCheck = new Map<string, symbol>();
const VERSION_KEY = 'noitamap-map-version:';
const fallbackVersion = typeof document !== 'undefined'
  ? document.querySelector?.<HTMLMetaElement>('meta[name="noitamap-build"]')?.content || 'startup'
  : 'startup';

const validVersion = /^[A-Za-z0-9_.:-]{1,128}$/;
export const isRegularBackground = (version?: string | null) => !!version && /^regular-bg-v1-\d+$/.test(version);
const regularStamp = (version: string) => Number(version.slice('regular-bg-v1-'.length));

/** Used only to revalidate a provisional tile URL. Never publish this hint
 * or substitute it for a stored version or the live version check. */
export function openingTileHint(mapName: MapName, tilesUrl: string) {
  const entry = getTileData(mapName).find(tile => tile.url.replace(/\.dzi$/, '_files/') === tilesUrl);
  return typeof entry?.versionHint === 'string' && validVersion.test(entry.versionHint) ? entry.versionHint : undefined;
}

function confirmedMapVersion(origin: string): string | undefined {
  const version = versionCache.get(origin);
  if (version) return version;
  try {
    const stored = localStorage.getItem(VERSION_KEY + origin);
    if (stored && validVersion.test(stored)) return stored;
  } catch { /* Storage is optional. */ }
}

/** Open from bundled geometry and a stable cached version, without a network gate. */
export function getCachedMapVersions(mapName: MapName, unconfirmed?: Set<string>): Record<string, string> {
  return Object.fromEntries(getTileData(mapName).map(({ url, versionHint }) => {
    const origin = new URL(url).origin;
    // Unversioned captures still validate each provisional tile with the
    // server. A stamp from a previous deployment cannot make it permanent.
    let version = versionHint === null ? undefined : confirmedMapVersion(origin);
    // Skip retired captures immediately on upgrade. Never downgrade a newer
    // cached background if this viewer still has an older publication hint.
    if (mapName === 'dynamic-main-branch' && versionHint && isRegularBackground(versionHint) && version &&
        (/^\d+$/.test(version) || (isRegularBackground(version) && regularStamp(version) < regularStamp(versionHint))))
      version = undefined;
    if (!version) unconfirmed?.add(origin);
    return [origin, version ?? fallbackVersion];
  }));
}

export const isValidMapName = (name: string | undefined): name is MapName => {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(tileSources, name);
};
export const assertMapName = (name: string): MapName => {
  if (!isValidMapName(name)) {
    throw new Error(`Invalid MapName: '${name}'`);
  }
  return name;
};
export const asMapName = (name: string | undefined): MapName | undefined => (isValidMapName(name) ? name : undefined);

export function getTileData(name: MapName, mainWorldOnly = false): TileData[] {
  const entries = tileSources[name];
  return mainWorldOnly && isDynamicMap(name) ? entries.filter(({ url }) => !/-left\.|-right\./.test(url)) : entries;
}

async function fetchPublishedVersion(origin: string): Promise<string | undefined> {
  const check = Symbol();
  latestCheck.set(origin, check);
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS);
    const url = new URL('/currentVersion.txt', origin);
    const response = await (takeInitialDailyResponse(url.href) ?? fetch(url, { cache: 'no-store', signal }));
    if (response.status !== 200) throw new Error(`Fetch failed: ${response.status} ${response.statusText}`);
    const version = (await response.text()).trim();
    if (!validVersion.test(version)) throw new Error('Invalid map version response');
    // A superseded opening may finish last. Keep its publication out of the
    // next opening's synchronous warm cache.
    if (latestCheck.get(origin) === check) {
      versionCache.set(origin, version);
      try { localStorage.setItem(VERSION_KEY + origin, version); } catch { /* Storage is optional. */ }
    }
    return version;
  } catch (error) {
    if (!signal?.aborted) console.warn(`[Map tiles] Could not refresh the version for ${origin}`, error);
  } finally {
    if (latestCheck.get(origin) === check) latestCheck.delete(origin);
  }
}

/** Keep each world's validation independent. A slow neighbour must not hold
 * up the replacement of a changed publication. */
export function startMapVersionCheck(mapName: MapName) {
  const unconfirmed = new Set<string>();
  const cached = getCachedMapVersions(mapName, unconfirmed);
  const origins = new Set(getTileData(mapName).filter(tile => tile.versionHint !== null)
    .map(tile => new URL(tile.url).origin));
  const pending = new Map([...origins].map(origin => [origin, fetchPublishedVersion(origin)]));
  return { mapName, cached, unconfirmed, pending };
}

export async function fetchMapVersions(mapName: MapName): Promise<Record<string, string>> {
  const { cached, pending } = startMapVersionCheck(mapName);
  await Promise.all([...pending].map(async ([origin, request]) => {
    cached[origin] = await request ?? cached[origin];
  }));
  return cached;
}
