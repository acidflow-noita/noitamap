import { prepareAssetJobs } from './background-idle';
import { SceneBitmapCache } from './scene-bitmap-cache';
import { getCachedSceneBitmapsBulk } from './tile-cache';

function readInWorker(keys: string[], budget: number, signal?: AbortSignal): Promise<[string, ImageBitmap][]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { resolve([]); return; }
    const worker = new Worker(new URL('./recent-scene-worker.ts', import.meta.url), { type: 'module' });
    const close = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // A transferred reply may already be in the page's event queue on
      // cancellation or timeout. Nobody owns those images after this point.
      worker.onmessage = ({ data }) => {
        for (const [, image] of data.images ?? []) image.close();
      };
      worker.terminate();
    };
    const stop = () => { close(); resolve([]); };
    const fail = () => { close(); reject(new Error('Scene bitmap worker unavailable')); };
    const timer = setTimeout(fail, 15000);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      worker.onerror = worker.onmessageerror = fail;
      worker.onmessage = ({ data }) => {
        if (data.failed) { fail(); return; }
        close();
        resolve(data.images);
      };
      worker.postMessage({ keys, budget });
    } catch { fail(); }
  });
}

export const liveSceneBitmaps = new SceneBitmapCache();
const recent = 'noitamap-last-scene-bitmaps';

/** The last seed's draw list lets PNG decoding overlap the generation-cache
 * lookup on reload. The renderer still resolves and validates its own keys. */
export function restoreRecentSceneBitmaps(generation: string, current: () => boolean, signal?: AbortSignal) {
  async function restore() {
    const hint = JSON.parse(localStorage.getItem(recent) ?? 'null');
    if (hint?.generation !== generation || !Array.isArray(hint.keys) || hint.keys.length > 1024 ||
      !hint.keys.every((key: unknown) => typeof key === 'string')) return;
    const missing = (hint.keys as string[]).filter(key => {
      const hit = liveSceneBitmaps.acquire(key);
      hit?.release();
      return !hit;
    });
    if (!missing.length) return;
    const started = performance.now();
    const report = (count: number) => {
      if (count && current()) console.info(`[OSD Bridge] Restored ${count} scene bitmaps during startup in ${((performance.now() - started) / 1000).toFixed(2)}s`);
    };
    if (typeof Worker !== 'undefined' && typeof createImageBitmap === 'function') {
      try {
        const images = await readInWorker(missing, liveSceneBitmaps.maxBytes - liveSceneBitmaps.stats.bytes, signal);
        for (const [key, image] of images) {
          if (current() && !signal?.aborted) liveSceneBitmaps.adopt(key, image).release();
          else image.close();
        }
        if (!signal?.aborted) report(images.length);
        return;
      } catch { /* Restricted workers use the regular bounded decoder. */ }
    }
    if (!current()) return;
    const entries = await getCachedSceneBitmapsBulk(missing);
    let bytes = liveSceneBitmaps.stats.bytes, restored = 0;
    await prepareAssetJobs([...entries.values()], async entry => {
      const size = entry.width * entry.height * 4;
      if (!current() || bytes + size > liveSceneBitmaps.maxBytes) return;
      bytes += size;
      try {
        const image = await createImageBitmap(entry.blob);
        if (current()) {
          liveSceneBitmaps.adopt(entry.key, image).release();
          restored++;
        } else image.close();
      } catch { /* The normal scene loader can recompose an unreadable PNG. */ }
    });
    report(restored);
  }
  return {
    ready: restore().catch(() => {}),
    remember(keys: Iterable<string>) {
      if (!current()) return;
      try { localStorage.setItem(recent, JSON.stringify({ generation, keys: [...keys] })); }
      catch { /* Scene rendering does not require persistent storage. */ }
    },
  };
}
