import { backdropCropKey, entranceBackdropBitmap, minesEntranceScenes } from './mines-entrance';
import { SceneBitmapCache } from './scene-bitmap-cache';
import type { PixelScene } from './telescope-adapter';

/** Unlike the seed-specific paintings, these PNG crops are identical across
 * worlds. Keep them out of the eviction queue for full-size rooms. */
export class EntranceBackdrops {
  private readonly cache = new SceneBitmapCache(5 * 1024 * 1024);
  private readonly pending = new Map<string, Promise<void>>();
  private generation = 0;

  constructor(private decode = entranceBackdropBitmap) {}

  clear() {
    this.generation++;
    this.pending.clear();
    this.cache.clear();
  }

  private start(key: string, scene: PixelScene) {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const generation = this.generation;
    const work = this.decode(scene).then(bitmap => {
      if (this.generation !== generation) { bitmap.close(); return; }
      this.cache.adopt(key, bitmap).release();
    }).finally(() => {
      if (this.pending.get(key) === work) this.pending.delete(key);
    });
    this.pending.set(key, work);
    return work;
  }

  prime(worldSize: number, worldCenter: number, pixels: Uint32Array) {
    // Placements differ by whole-world offsets. Only the crop determines
    // the bytes a layer will lease after the generation is validated.
    for (const scene of minesEntranceScenes({ worldSize, worldCenter,
      biomeData: { pixels }, parallelWorlds: [0] }, true)) {
      const key = backdropCropKey(scene);
      const hit = this.cache.acquire(key);
      if (hit) hit.release();
      else void this.start(key, scene).catch(() => {});
    }
  }

  async acquire(scene: PixelScene) {
    const key = backdropCropKey(scene);
    const hit = this.cache.acquire(key);
    if (hit) return hit;
    const generation = this.generation;
    const pending = this.pending.get(key);
    if (pending) await pending.catch(() => {});
    if (this.generation !== generation) return;
    const ready = this.cache.acquire(key);
    if (ready) return ready;
    await this.start(key, scene);
    if (this.generation !== generation) return;
    const entry = this.cache.acquire(key);
    if (!entry) throw new Error('Mines backdrop unavailable after decode');
    return entry;
  }
}

export const entranceBackdrops = new EntranceBackdrops();
