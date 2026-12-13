import json from '../data/tilesources.json';
import { STARTUP_REQUEST_TIMEOUT_MS } from '../startup';

export type TileData = {
  url: string;
  dziContent: string;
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
const VERSION_KEY = 'noitamap-map-version:';
const fallbackVersion = typeof __BUILD_VERSION__ === 'undefined' ? 'startup' : __BUILD_VERSION__;

function confirmedMapVersion(origin: string): string | undefined {
  const version = versionCache.get(origin);
  if (version) return version;
  try {
    const stored = localStorage.getItem(VERSION_KEY + origin);
    if (stored && /^[A-Za-z0-9_.:-]{1,128}$/.test(stored)) return stored;
  } catch { /* Storage is optional. */ }
}

/** Open from bundled geometry and a stable cached version, without a network gate. */
export function getCachedMapVersions(mapName: MapName, unconfirmed?: Set<string>): Record<string, string> {
  return Object.fromEntries(tileSources[mapName].map(({ url }) => {
    const origin = new URL(url).origin;
    const version = confirmedMapVersion(origin);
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

/** Each opening owns its probes. A fast origin can supply the version for
 * queued downloads even while another world is still waiting for headers. */
export function startMapVersionCheck(mapName: MapName) {
  const unconfirmed = new Set<string>();
  const cached = getCachedMapVersions(mapName, unconfirmed);
  const published = new Map<string, string>();
  return { mapName, cached, unconfirmed, published, ready: fetchMapVersions(mapName, cached, published) };
}

export async function fetchMapVersions(mapName: MapName, cached = getCachedMapVersions(mapName),
  published = new Map<string, string>()): Promise<Record<string, string>> {
  const promises = tileSources[mapName].map(async ({ url }): Promise<[string, string]> => {
    const versionFile = new URL('/currentVersion.txt', url);

    // We don't want to fetch a cached version of the manifest!
    const signal = AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS);
    const cacheBustString = await fetch(versionFile, {
      cache: 'no-store',
      signal,
    })
      .then(async res => {
        if (res.status !== 200) throw new Error(`Fetch failed: ${res.status} ${res.statusText}`);
        const version = (await res.text()).trim();
        if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(version)) throw new Error('Invalid map version response');
        published.set(versionFile.origin, version);
        versionCache.set(versionFile.origin, version);
        try { localStorage.setItem(VERSION_KEY + versionFile.origin, version); } catch { /* Storage is optional. */ }
        return version;
      })
      .catch(err => {
        // A slow version probe uses the same revision the viewer already opened.
        if (!signal.aborted) console.warn(`[Map tiles] Could not refresh the version for ${versionFile.origin}`, err);
        return cached[versionFile.origin];
      });

    return [versionFile.origin, cacheBustString];
  });

  // Wait for all requests to have set their key, then return the object
  const entries = await Promise.all(promises);

  return Object.fromEntries(entries);
}
