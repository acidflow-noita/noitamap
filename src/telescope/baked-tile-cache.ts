import { MapImageCache } from './map-image-cache';
import { bakedTileLayout, hexDigest, tileDigest } from './baked-tile-index';

export interface BakedTileIndex { sha256: string; url: string; width: number; height: number; tileSize: number }
export const bakedImages = new MapImageCache<null>('noitamap-baked-tiles-v1', 128 * 1024 * 1024, true);
const contentHash = async (blob: Blob) => hexDigest(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())));

export async function downloadBakedIndex(index: BakedTileIndex, count: number, owner?: string, background = false) {
  const r = await fetch(index.url, { cache: 'force-cache', priority: background ? 'low' : 'auto',
    signal: AbortSignal.timeout(background ? 15000 : 3000) });
  if (!r.ok) return;
  const blob = await r.blob();
  if (blob.size !== count * 32 || await contentHash(blob) !== index.sha256) return;
  void bakedImages.put('index/' + index.sha256, blob, null, undefined, owner);
  return new Uint8Array(await blob.arrayBuffer());
}

async function fetchTile(url: string, cacheMode: RequestCache, signal: AbortSignal): Promise<Blob> {
  const r = await fetch(url, { cache: cacheMode, signal });
  if (!r.ok) throw Error('Tile HTTP ' + r.status);
  const blob = await r.blob();
  if (!blob.size || blob.type.includes('text/html')) throw Error('Invalid baked tile');
  return blob;
}

/** Daily and Yesterday serve the same archive on different hostnames.
 * A legacy archive identifies its pixels by publication/world/coordinate.
 * New archives can also identify identical tile bytes across different seeds.
 */
export function bakedTileReader(publication: string, index?: BakedTileIndex, owner?: string) {
  const layout = index && bakedTileLayout(index.width, index.height, index.tileSize);
  let loading: Promise<Uint8Array | undefined> | undefined;
  let fromDisk: Promise<Uint8Array | undefined> | undefined;
  let loaded: Uint8Array | undefined;
  async function readIndex(): Promise<Uint8Array | undefined> {
    if (!index || !layout) return;
    const key = 'index/' + index.sha256;
    fromDisk = bakedImages.get(key, owner).then(async entry => entry && entry.blob.size === layout.count * 32
      ? new Uint8Array(await entry.blob.arrayBuffer()) : undefined);
    const stored = await fromDisk;
    if (stored) return stored;
    return downloadBakedIndex(index, layout.count, owner);
  }
  return async (src: string, cacheMode: RequestCache, signal: AbortSignal): Promise<Blob> => {
    const tile = /\/(\d+)\/(\d+)_(\d+)\.webp(?:\?|$)/.exec(src);
    if (!tile || cacheMode === 'default') return fetchTile(src, cacheMode, signal);
    const revisionKey = [publication, tile[1], tile[2], tile[3]].join('/');
    // Start the index while OSD requests the first visible tile. Previously
    // released archives keep their fast path and incur no index requests.
    if (index) loading ??= readIndex().then(bytes => loaded = bytes).catch(() => undefined);
    // A slow first index download must never block a visible tile. The tiny
    // disk lookup completes before a promoted archive needs its first image.
    const getDigest = (data?: Uint8Array) => data && layout && tileDigest(data, layout.levels, +tile[1], +tile[2], +tile[3]);
    const digest = getDigest(loaded ?? await fromDisk);
    const key = digest ? 'webp/' + digest : revisionKey;
    if (cacheMode === 'force-cache') {
      const saved = await bakedImages.get(key, owner);
      signal.throwIfAborted();
      if (saved) return saved.blob;
    }
    const blob = await fetchTile(src, cacheMode, signal);
    if (digest && await contentHash(blob) !== digest) throw Error('Tile does not match the published bake');
    // Never retain HTML, truncated downloads or a different image format.
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (head.length !== 12 || String.fromCharCode(...head.slice(0, 4)) !== 'RIFF' ||
      String.fromCharCode(...head.slice(8, 12)) !== 'WEBP') throw Error('Invalid baked WebP');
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
