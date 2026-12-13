import type { EntranceInput } from './mines-entrance';
import type { PixelScene } from './telescope-adapter';
import type { compositeSceneBitmap, pixelSceneConfig } from './scene-art';

type Artwork = NonNullable<Awaited<ReturnType<typeof compositeSceneBitmap>>>;
type Settings = Pick<typeof pixelSceneConfig, 'layers' | 'layerOverrides'>;
export type ArtRequest = Settings & {
  id: number;
  seed: number;
  entrance?: { id: number; parts: PixelScene[]; input?: EntranceInput };
  scene: Pick<PixelScene, 'key' | 'name' | 'width' | 'height' | 'x' | 'y' | 'variantKey'>;
};
type Job = {
  current: () => boolean;
  request: ArtRequest;
  done: (art?: Artwork) => void;
  timer?: ReturnType<typeof setTimeout>;
};
interface Slot {
  worker: Worker;
  pending: Map<number, Job>;
  layout?: number;
}

/** The existing bounded bitmap preparation loop is the only producer.
 * Missing/failed jobs use the identical local painter. Obsolete jobs only
 * close their returned bitmap, even if their replacement has the same key. */
export class SceneArtPool {
  private jobs: Job[] = [];
  private slots: Slot[] = [];
  private id = 0;
  private closed = false;

  constructor(size: number, create: () => Worker) {
    if (!Number.isInteger(size) || size < 1 || size > 2) throw new Error('Expected one or two scene painters');
    try {
      for (let i = 0; i < size; ++i) {
        const slot: Slot = { worker: create(), pending: new Map() };
        slot.worker.onmessage = ({ data }) => {
          const job = slot.pending.get(data.id);
          if (this.closed || !job || data.error) {
            data.result?.bitmap?.close();
            if (!this.closed) this.fail(data.error ?? 'Unexpected scene worker reply');
            return;
          }
          clearTimeout(job.timer);
          slot.pending.delete(data.id);
          if (job.current()) job.done(data.result ?? undefined);
          else { data.result?.bitmap?.close(); job.done(); }
          this.pump();
        };
        slot.worker.onerror = event => { event.preventDefault(); this.fail(event.message); };
        slot.worker.onmessageerror = () => this.fail('Invalid scene worker message');
        this.slots.push(slot);
      }
    } catch (error) { this.fail(error); }
  }

  paint(scene: PixelScene, seed: number, settings: Settings, current: () => boolean, input?: EntranceInput): Promise<Artwork | undefined> {
    if (this.closed || !current() || (!!scene.entranceParts !== !!input)) return Promise.resolve(undefined);
    const { key, name, x, y, width, height, variantKey } = scene;
    return new Promise(done => {
      this.jobs.push({ current, done, request: { id: ++this.id, seed, scene: { key, name, x, y, width, height, variantKey },
        ...(input && { entrance: { id: input.id, parts: scene.entranceParts!, input } }),
        layers: settings.layers, layerOverrides: settings.layerOverrides } });
      this.pump();
    });
  }

  private pump() {
    // Let a painter decode another bitmap while its previous PNG encodes.
    // Bound outstanding artwork independently of the number of scene keys.
    while (this.jobs.length && !this.closed) {
      const slot = this.slots.reduce((a, b) => a.pending.size <= b.pending.size ? a : b);
      if (slot.pending.size >= 4) break;
      const job = this.jobs.shift()!;
      if (!job.current()) { job.done(); continue; }
      slot.pending.set(job.request.id, job);
      job.timer = setTimeout(() => this.fail('Scene worker timeout'), 10000);
      try {
        const { entrance } = job.request;
        // Send this small layout once to each worker that paints a tile.
        // A generation token distinguishes identical seeds with new inputs.
        if (entrance && slot.layout === entrance.id) delete entrance.input;
        slot.worker.postMessage(job.request);
        if (entrance) slot.layout = entrance.id;
      }
      catch (error) { this.fail(error); }
    }
  }

  private fail(error: unknown) {
    if (this.closed) return;
    console.warn('[Scene art] Returning to the local painter:', error);
    this.dispose();
  }

  dispose() {
    this.closed = true;
    for (const job of this.jobs.splice(0)) job.done();
    for (const slot of this.slots.splice(0)) {
      for (const job of slot.pending.values()) {
        clearTimeout(job.timer);
        job.done();
      }
      slot.pending.clear();
      slot.worker.terminate();
    }
  }
}

let pool: SceneArtPool | undefined;
export function sceneArtists() {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function'
    || typeof document === 'undefined' || !document.defaultView) return;
  const { hardwareConcurrency: cores, deviceMemory: memory } = navigator as Navigator & { deviceMemory?: number };
  if (!cores || cores < 6 || (memory !== undefined && memory < 8) || navigator.maxTouchPoints > 0) return;
  return pool ??= new SceneArtPool(2, () => new Worker(new URL('./scene-art-worker.ts', import.meta.url), { type: 'module' }));
}

export function releaseSceneArtists() {
  pool?.dispose();
  pool = undefined;
}
