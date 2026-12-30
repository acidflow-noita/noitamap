import { isConstrainedConnection } from '../map-connection';
import identicalTiles from './identical-tiles.json';

// Each Pages deployment is a frozen copy of exactly one capture. Key by
// publication as well as host so a later update cannot mix generations.
const published = [
  ['left', 'regular-bg-v1-1798601030', '43fea3c4'],
  ['middle', 'regular-bg-v1-1798601031', 'f8118e70'],
  ['right', 'regular-bg-v1-1798601032', '16f8d243'],
].map(([side, version, deployment]) => {
  const project = 'dynamic-main-branch-' + side;
  const origin = 'https://' + project + '.acidflow.stream';
  const path = '/maps/' + project + '/' + project + '-2025-01-25-78633191_files/';
  return { primary: origin + path, mirror: 'https://' + deployment + '.' + project + '.pages.dev' + path, version };
});

export function regularPublication(tilesUrl: string) {
  const entry = published.find(entry => entry.primary === tilesUrl);
  if (!entry) return;
  // Groups list SHA-256-identical level 16/17 files in the frozen snapshots.
  // New versions and unlisted tiles use their original URLs.
  const repeats = new Map<string, string>();
  for (const { versions, tiles } of identicalTiles) {
    if (!versions.includes(entry.version)) continue;
    for (const [digest, paths] of Object.entries(tiles))
      for (const path of paths) repeats.set(entry.primary + path + '.webp?v=' + entry.version, digest);
  }
  return { ...entry, retryAt: 0, repeats, verified: new Map<string, Blob | Promise<Blob | undefined>>() };
}

type Publication = NonNullable<ReturnType<typeof regularPublication>>;

export function snapshotURL(entry: Publication, url: string) {
  if (!url.startsWith(entry.primary)) return;
  const path = url.slice(entry.primary.length);
  if (!/^(?:temples\/)?(?:[0-9]|1[0-7])\/\d+_\d+\.webp\?v=regular-bg-v1-\d+$/.test(path) ||
      !path.endsWith('?v=' + entry.version)) return;
  return entry.mirror + path;
}

// Many generated rooms use the same background. Share only verified WebP
// bytes, including the two-pixel gutter. Each position keeps its own OSD tile,
// coordinates, masks and lifetime. A stalled transfer only delays matching reads briefly.
async function verify(blob: Blob, expected: string) {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const digest = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  return digest === expected ? blob : undefined;
}

export async function readPublishedTile(entry: Publication, url: string, mirror: string, cache: RequestCache, outer: AbortSignal) {
  outer.throwIfAborted();
  const digest = cache === 'default' && entry.repeats.get(url);
  if (!digest) return download(entry, url, mirror, cache, outer);
  const known = entry.verified.get(digest);
  if (known instanceof Blob) return known;
  if (known) {
    // Each position can retry independently. A slow first transfer can
    // still win after the retry starts, without waiting for a second body.
    const blob = await new Promise<Blob>((resolve, reject) => {
      let retry: AbortController | undefined;
      const fetchOwn = () => {
        if (retry) return;
        retry = new AbortController();
        const signal = AbortSignal.any([outer, retry.signal]);
        void download(entry, url, mirror, cache, signal).then(resolve, reject);
      };
      const timer = setTimeout(fetchOwn, 165);
      void known.then(bytes => {
        clearTimeout(timer);
        if (!bytes) return fetchOwn();
        resolve(bytes);
        retry?.abort();
      });
    });
    outer.throwIfAborted();
    return blob;
  }
  const request = download(entry, url, mirror, cache, outer);
  // The first position decodes immediately. Others can reuse its immutable
  // bytes after validation, with a short wait limit for concurrent misses.
  // At most 16 compressed files of at most 64 KiB per world.
  const result = request.then(blob => blob.size && blob.size <= 65_536
    ? verify(blob, digest) : undefined).catch(() => undefined);
  if (entry.verified.size >= 16) entry.verified.delete(entry.verified.keys().next().value!);
  entry.verified.set(digest, result);
  void result.then(blob => {
    if (entry.verified.get(digest) !== result) return;
    if (blob) entry.verified.set(digest, blob);
    else entry.verified.delete(digest);
  });
  return request;
}

/** A hung origin can occupy all six OSD slots for a full timeout per level.
 * Only try the matching Pages snapshot before headers. Keep the original
 * transfer alive until one complete response succeeds, including on networks
 * where pages.dev is unavailable. Both jobs share the original deadline. */
async function download(entry: Publication, url: string, mirror: string, cache: RequestCache, outer: AbortSignal) {
  const stop = new AbortController(), signal = AbortSignal.any([outer, stop.signal]);
  const delay = isConstrainedConnection() ? 8000 : 2500;
  // While panning across a stalled world, don't pay the timeout on every
  // new row. The preference is local to this source, never persisted.
  const mirrorFirst = Date.now() < entry.retryAt;
  const read = (backup: boolean) => backup
    ? fetch(mirror, { signal, cache: 'force-cache', redirect: 'error' })
    : fetch(url, { signal, cache });
  const pending = read(mirrorFirst).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const response = await Promise.race([
    pending, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), delay); }),
  ]);
  clearTimeout(timer);
  outer.throwIfAborted();
  const valid = (r?: Response) => r?.ok && r.headers.get('content-type')?.startsWith('image/webp');
  if (response?.ok && (!mirrorFirst || valid(response))) return response.blob();
  if (globalThis.navigator?.onLine === false || !mirrorFirst && response && response.status < 500)
    throw new Error('Static tile unavailable');
  async function body(request: Promise<Response | undefined>, backup: boolean) {
    const result = await request;
    if (!result || !valid(result)) throw new Error('Invalid static tile response');
    const blob = await result.blob();
    if (!blob.size) throw new Error('Empty static tile');
    return { blob, backup };
  }
  try {
    const tile = await Promise.any([body(pending, mirrorFirst), body(read(!mirrorFirst), !mirrorFirst)]);
    entry.retryAt = tile.backup ? Date.now() + 30000 : 0;
    return tile.blob;
  } finally {
    stop.abort();
  }
}
