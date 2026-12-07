import { prepareAssetJobs } from './background-idle';
import { SceneBitmapCache } from './scene-bitmap-cache';
import { getCachedSceneBitmapsBulk } from './tile-cache';

export const liveSceneBitmaps = new SceneBitmapCache();
const recent = 'noitamap-last-scene-bitmaps';

/** The last seed's draw list lets PNG decoding overlap the generation-cache
 * lookup on reload. The renderer still resolves and validates its own keys. */
export function restoreRecentSceneBitmaps(generation: string, current: () => boolean) {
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
    if (restored && current()) console.info(`[OSD Bridge] Restored ${restored} scene bitmaps during startup in ${((performance.now() - started) / 1000).toFixed(2)}s`);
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
