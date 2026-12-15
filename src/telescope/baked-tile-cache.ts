import { MapImageCache } from './map-image-cache';
import { bakedTileLayout, hexDigest, overviewHashCount, tileDigest, type BakedIndexExtras } from './baked-tile-index';

export interface BakedTileIndex extends BakedIndexExtras { sha256: string; url: string; width: number; height: number; tileSize: number }
export const bakedImages = new MapImageCache<null>('noitamap-baked-tiles-v1', 128 * 1024 * 1024, true);
const bufferHash = async (bytes: ArrayBuffer) => hexDigest(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const contentHash = async (blob: Blob) => bufferHash(await blob.arrayBuffer());

async function verifiedIndex(blob: Blob, count: number, expected: string) {
  if (blob.size !== count * 32) return;
  const bytes = await blob.arrayBuffer();
  if (await bufferHash(bytes) === expected) return new Uint8Array(bytes);
}

export async function downloadBakedIndex(index: BakedTileIndex, count: number, owner?: string, background = false) {
  const signal = AbortSignal.timeout(background ? 15000 : 3000);
  async function load(gzip: boolean) {
    const r = await fetch(index.url + (gzip ? '.gz' : ''), {
      cache: 'force-cache', priority: background ? 'low' : 'auto', signal });
    if (!r.ok) return;
    let blob = await r.blob();
    if (gzip && blob.size !== count * 32)
      blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
    const bytes = await verifiedIndex(blob, count, index.sha256);
    if (!bytes) return;
    void bakedImages.put('index/' + index.sha256, blob, null, undefined, owner);
    return bytes;
  }
  if (index.gzip && typeof DecompressionStream === 'function') {
    const packed = await load(true).catch(() => undefined);
    if (packed || signal.aborted) return packed;
  }
  return load(false);
}

async function overviewIndex({ data, sha256 }: NonNullable<BakedTileIndex['overview']>) {
  if (typeof data !== 'string' || data.length !== 4 * Math.ceil(overviewHashCount * 32 / 3) ||
      !/^[a-f0-9]{64}$/.test(sha256)) return;
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  if (bytes.length === overviewHashCount * 32 && await bufferHash(bytes.buffer) === sha256) return bytes;
}

export async function fetchBakedTile(url: string, cacheMode: RequestCache, signal: AbortSignal, headers?: () => void): Promise<Blob> {
  const r = await fetch(url, { cache: cacheMode, signal });
  headers?.();
  if (!r.ok) throw Error('Tile HTTP ' + r.status);
  const blob = await r.blob();
  if (!blob.size || blob.type.includes('text/html')) throw Error('Invalid baked tile');
  return blob;
}

async function hasWebpHeader(blob: Blob) {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  return head.length === 12 && String.fromCharCode(...head.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...head.slice(8, 12)) === 'WEBP';
}

type TileStart = {
  x: number; y: number; level: number; started: number;
  signal: AbortSignal; controller: AbortController; waiting: boolean;
  canRetry: () => boolean; timer?: ReturnType<typeof setTimeout>;
};

export function isConstrainedConnection() {
  const connection = (globalThis.navigator as (Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }) | undefined)?.connection;
  return connection?.saveData || connection?.effectiveType?.includes('2g');
}

/** A single detail request can wait on a dead connection while its neighbor
 * finishes normally. Recover only when the same publication has a verified
 * checksum for the stalled tile. As soon as headers arrive, leave the
 * response alone, however long the body takes on a shared connection. */
function watchHeaders(active: Set<TileStart>, tile: RegExpExecArray, outer: AbortSignal, canRetry: () => boolean) {
  if (typeof AbortSignal.any !== 'function' || isConstrainedConnection()) return;
  const controller = new AbortController(), signal = AbortSignal.any([outer, controller.signal]);
  const entry: TileStart = { x: +tile[2], y: +tile[3], level: +tile[1],
    started: performance.now(), signal, controller, canRetry, waiting: true };
  active.add(entry);
  return {
    signal,
    headers: () => { entry.waiting = false; clearTimeout(entry.timer); },
    finish(ok: boolean) {
      clearTimeout(entry.timer);
      active.delete(entry);
      const ms = performance.now() - entry.started;
      // An HTTP cache hit or a slow batch is not evidence of an isolated stall.
      if (!ok || signal.aborted || ms < 50 || ms > 1000 || active.size !== 1) return;
      const last = active.values().next().value!;
      if (!last.waiting || last.timer !== undefined || last.level !== entry.level ||
          Math.abs(last.started - entry.started) > 500 ||
          Math.abs(last.x - entry.x) + Math.abs(last.y - entry.y) !== 1) return;
      const deadline = last.started + Math.max(3500, 6 * ms);
      last.timer = setTimeout(() => {
        if (last.signal.aborted || !last.waiting || !active.has(last) || active.size !== 1 ||
            globalThis.navigator?.onLine === false || globalThis.document?.hidden || isConstrainedConnection() ||
            performance.now() - deadline > 1000 || !last.canRetry()) return;
        // readVersionedTile already permits one reload on a failed cached read.
        // Abort this fetch, never the OSD job or any other tile.
        last.controller.abort(new DOMException('Baked tile did not respond', 'TimeoutError'));
      }, deadline - performance.now());
    },
  };
}

/** Daily and Yesterday serve the same archive on different hostnames.
 * A legacy archive identifies its pixels by publication/world/coordinate.
 * New archives can also identify identical tile bytes across different seeds.
 */
export function bakedTileReader(publication: string, index?: BakedTileIndex, owner?: string,
  visible?: (level: number, x: number, y: number) => boolean) {
  const active = new Set<TileStart>();
  const layout = index && bakedTileLayout(index.width, index.height, index.tileSize);
  const overview = index?.overview && overviewIndex(index.overview).catch(() => undefined);
  let loading: Promise<Uint8Array | undefined> | undefined;
  let fromDisk: Promise<Uint8Array | undefined> | undefined;
  let loaded: Uint8Array | undefined;
  async function readIndex(): Promise<Uint8Array | undefined> {
    if (!index || !layout) return;
    const key = 'index/' + index.sha256;
    // An unreadable or damaged IndexedDB blob must not reject every tile in its world.
    return bakedImages.get(key, owner)
      .then(entry => entry && verifiedIndex(entry.blob, layout.count, index.sha256))
      .catch(() => undefined);
  }
  return async (src: string, cacheMode: RequestCache, signal: AbortSignal): Promise<Blob> => {
    const tile = /\/(\d+)\/(\d+)_(\d+)\.webp(?:\?|$)/.exec(src);
    if (!tile || cacheMode === 'default') return fetchBakedTile(src, cacheMode, signal);
    const revisionKey = [publication, tile[1], tile[2], tile[3]].join('/');
    const getDigest = (data?: Uint8Array) => data && layout && tileDigest(data, layout.levels, +tile[1], +tile[2], +tile[3]);
    // Only a tile outside the manifest's verified prefix needs the full table.
    const early = overview && getDigest(await overview);
    if (!early && index) fromDisk ??= readIndex();
    // A slow first index download must never block a visible tile. The tiny
    // disk lookup completes before a promoted archive needs its first image.
    const table = early ? undefined : loaded ?? await fromDisk;
    const digest = early ?? getDigest(table);
    const key = digest ? 'webp/' + digest : revisionKey;
    if (cacheMode === 'force-cache') {
      const saved = await bakedImages.get(key, owner);
      signal.throwIfAborted();
      if (saved) {
        try {
          if (await hasWebpHeader(saved.blob)) return saved.blob;
        } catch { /* Firefox can return a Blob whose backing file is missing. */ }
      }
    }
    // The exact publication may already be cached after an earlier index
    // timeout. Start the optional download only when a tile actually misses.
    if (!digest && !table && index && layout)
      loading ??= downloadBakedIndex(index, layout.count, owner).then(bytes => loaded = bytes).catch(() => undefined);
    const watch = cacheMode === 'force-cache' && index && +tile[1] > 13
      ? watchHeaders(active, tile, signal, () => !!(digest ?? getDigest(loaded)) &&
          (!visible || visible(+tile[1], +tile[2], +tile[3]))) : undefined;
    let blob: Blob;
    let ok = false;
    try {
      blob = await fetchBakedTile(src, cacheMode, watch?.signal ?? signal, watch?.headers);
      if (digest && await contentHash(blob) !== digest) throw Error('Tile does not match the published bake');
      // Never retain HTML, truncated downloads or a different image format.
      if (!await hasWebpHeader(blob)) throw Error('Invalid baked WebP');
      ok = blob.size >= 4096;
    } finally { watch?.finish(ok); }
    if (!digest && loading) {
      // If the tile wins the race against a new index, seed the same content
      // key for later visits as soon as its checksum becomes available.
      void loading.then(async data => {
        const expected = getDigest(data);
        if (!expected) await bakedImages.put(revisionKey, blob, null, undefined, owner);
        else if (await contentHash(blob) === expected) await bakedImages.put('webp/' + expected, blob, null, undefined, owner);
      }).catch(() => {});
    } else void bakedImages.put(key, blob, null, undefined, owner);
    return blob;
  };
}
