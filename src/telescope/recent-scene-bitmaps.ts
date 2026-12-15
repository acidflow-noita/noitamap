import { prepareAssetJobs } from './background-idle';
import { SceneBitmapCache } from './scene-bitmap-cache';
import { getCachedSceneBitmapsBulk } from './tile-cache';
import { decodeSceneBitmap } from './scene-bitmap-storage';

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
// A revisit can start decoding the old seed's evicted images before loading
// thousands of placements. Keep just draw keys here, never decoded images.
const history = new Map<string, string[]>();
const maxHintChars = 128 * 1024;

function lastKeys(generation: string): string[] | undefined {
  try {
    const text = localStorage.getItem(recent);
    if (!text || text.length > maxHintChars) return;
    const hint = JSON.parse(text);
    if (hint?.generation === generation && Array.isArray(hint.keys) && hint.keys.length <= 1024 &&
        hint.keys.every((key: unknown) => typeof key === 'string')) return hint.keys;
  } catch { /* The normal decoder works without a hint. */ }
}

/** The last seed's draw list lets PNG decoding overlap the generation-cache
 * lookup on reload. The renderer still resolves and validates its own keys. */
export function restoreRecentSceneBitmaps(generation: string, current: () => boolean, signal?: AbortSignal) {
  const active = () => !signal?.aborted && current();
  async function restore(keys: string[]) {
    if (!active()) return;
    let budget = liveSceneBitmaps.maxBytes;
    const missing = [...new Set(keys)].filter(key => {
      const hit = liveSceneBitmaps.acquire(key);
      if (!hit) return true;
      // Touch all shared artwork so that only old, unrelated keys can be
      // displaced by the incoming images, even when the cache is full.
      budget -= hit.bitmap.width * hit.bitmap.height * 4;
      hit.release();
      return false;
    });
    if (!missing.length || budget <= 0) return;
    const started = performance.now();
    const report = (count: number) => {
      if (count && current()) console.info(`[OSD Bridge] Restored ${count} scene bitmaps during startup in ${((performance.now() - started) / 1000).toFixed(2)}s`);
    };
    if (typeof Worker !== 'undefined' && typeof createImageBitmap === 'function') {
      try {
        const images = await readInWorker(missing, budget, signal);
        for (const [key, image] of images) {
          if (active()) liveSceneBitmaps.adopt(key, image).release();
          else image.close();
        }
        if (!signal?.aborted) report(images.length);
        return;
      } catch { /* Restricted workers use the regular bounded decoder. */ }
    }
    if (!active()) return;
    const entries = await getCachedSceneBitmapsBulk(missing);
    let restored = 0;
    await prepareAssetJobs([...entries.values()], async entry => {
      const size = entry.width * entry.height * 4;
      if (!active() || size > budget) return;
      budget -= size;
      try {
        const image = await decodeSceneBitmap(entry);
        if (active()) {
          liveSceneBitmaps.adopt(entry.key, image).release();
          restored++;
        } else image.close();
      } catch { /* The normal scene loader can recompose an unreadable PNG. */ }
    });
    report(restored);
  }
  const last = lastKeys(generation);
  let running = last && restore(last).catch(() => {});
  return {
    get ready() { return running ?? Promise.resolve(); },
    onGenerationHeader() {
      // Avoid starting a worker on guesses about previously visited seeds.
      const keys = history.get(generation);
      if (keys) running ??= restore(keys).catch(() => {});
    },
    remember(keys: Iterable<string>) {
      if (!active()) return;
      const list = [...keys];
      const text = JSON.stringify({ generation, keys: list });
      history.delete(generation);
      if (list.length > 1024 || text.length > maxHintChars) return;
      history.set(generation, list);
      if (history.size > 3) history.delete(history.keys().next().value!);
      try { localStorage.setItem(recent, text); }
      catch { /* Scene rendering does not require persistent storage. */ }
    },
  };
}
