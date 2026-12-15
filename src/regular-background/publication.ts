import { isConstrainedConnection } from '../map-connection';

// Each Pages deployment is a frozen copy of exactly one capture. Key by
// publication as well as host so a later update cannot mix generations.
const published = [
  ['left', 'regular-bg-v1-1797317045', '9aeb45de'],
  ['middle', 'regular-bg-v1-1797316979', '2a41b983'],
  ['right', 'regular-bg-v1-1797317053', 'a3e0973c'],
].map(([side, version, deployment]) => {
  const project = 'dynamic-main-branch-' + side;
  const origin = 'https://' + project + '.acidflow.stream';
  const path = '/maps/' + project + '/' + project + '-2025-01-25-78633191_files/';
  return { primary: origin + path, mirror: 'https://' + deployment + '.' + project + '.pages.dev' + path, version };
});

export function regularPublication(tilesUrl: string) {
  const entry = published.find(entry => entry.primary === tilesUrl);
  return entry && { ...entry, retryAt: 0 };
}

type Publication = NonNullable<ReturnType<typeof regularPublication>>;

export function snapshotURL(entry: Publication, url: string) {
  if (!url.startsWith(entry.primary)) return;
  const path = url.slice(entry.primary.length);
  if (!/^(?:temples\/)?(?:[0-9]|1[0-7])\/\d+_\d+\.webp\?v=regular-bg-v1-\d+$/.test(path) ||
      !path.endsWith('?v=' + entry.version)) return;
  return entry.mirror + path;
}

/** A hung origin can occupy all six OSD slots for a full timeout per level.
 * Only try the matching Pages snapshot before headers. Keep the original
 * transfer alive until one complete response succeeds, including on networks
 * where pages.dev is unavailable. Both jobs share the original deadline. */
export async function readPublishedTile(entry: Publication, url: string, mirror: string, cache: RequestCache, outer: AbortSignal) {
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
