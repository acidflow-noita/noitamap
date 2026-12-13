import type { SkyMode } from './modes';

export const skyArt = new URL('./sky-art.bin', import.meta.url);
export const skyCaptures = {
  regular: new URL('./regular-sky-overview.bin', import.meta.url),
  'ng-plus': new URL('./ng-plus-sky-overview.bin', import.meta.url),
  nightmare: new URL('./nightmare-sky-overview.bin', import.meta.url),
};

export type SkyFiles = { art?: ArrayBuffer; capture?: ArrayBuffer };

/** Put the two small opening files in the same network queue as the map.
 * On a busy connection a worker's first fetch can otherwise start only
 * after the entire tile pyramid in the current view has downloaded. */
export function startSkyFiles(worker: Worker, mode: SkyMode, detail: boolean) {
  if (typeof document === 'undefined' || !/^https?:$/.test(globalThis.location?.protocol)) {
    worker.postMessage({ type: 'prime', mode });
    return;
  }
  worker.postMessage({ type: 'prime', mode, receiving: true, detail });
  const lifetime = new AbortController();
  const timer = setTimeout(() => lifetime.abort(), 12000);
  let closed = false;
  const read = async (url: URL) => {
    try {
      const r = await fetch(url, { priority: 'high', signal: lifetime.signal });
      if (r.ok && !r.headers.get('content-type')?.includes('text/html')) return await r.arrayBuffer();
    } catch { /* The worker can retry a missing input independently. */ }
  };
  void Promise.all([read(skyArt), read(skyCaptures[mode])]).then(([art, capture]) => {
    clearTimeout(timer);
    if (closed) return;
    const buffers = [art, capture].filter((data): data is ArrayBuffer => !!data);
    try { worker.postMessage({ type: 'files', art, capture }, buffers); }
    catch { worker.postMessage({ type: 'files' }); }
  });
  return () => { closed = true; clearTimeout(timer); lifetime.abort(); };
}
