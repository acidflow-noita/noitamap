import { shareWorldKernel } from './world-kernel';
import type { EntranceInput } from './mines-entrance';
import type { PixelScene } from './telescope-adapter';
import type { compositeSceneBitmap, pixelSceneConfig } from './scene-art';
import { useParallelPipeline } from './parallel-pipeline';
import { carvedRoomBiome, isWaterCaveLayout } from './terrain-metadata';

type Artwork = NonNullable<Awaited<ReturnType<typeof compositeSceneBitmap>>>;
type Settings = Pick<typeof pixelSceneConfig, 'layers' | 'layerOverrides'>;
type SaveBitmap = (blob: Blob, width: number, height: number) => Promise<void>;
export type ArtRequest = Settings & {
  id: number;
  seed: number;
  stream?: boolean;
  imageOnly?: boolean;
  entrance?: { id: number; parts: PixelScene[]; input?: EntranceInput };
  scene: Pick<PixelScene, 'key' | 'name' | 'width' | 'height' | 'x' | 'y' | 'variantKey' | 'roomGrid'>;
};
type Job = {
  priority?: boolean;
  current: () => boolean;
  request: ArtRequest;
  done: (art?: Artwork) => void;
  persist?: SaveBitmap;
  timer?: ReturnType<typeof setTimeout>;
};
interface Slot {
  worker: Worker;
  pending: Map<number, Job>;
  cancelArchive?: () => void;
  layout?: number;
  deferred?: boolean;
}

/** The existing bounded bitmap preparation loop is the only producer.
 * Missing/failed jobs use the identical local painter. Obsolete jobs only
 * close their returned bitmap, even if their replacement has the same key. */
export class SceneArtPool {
  private saving = new Map<number, Job>();
  private jobs: Job[] = [];
  private slots: Slot[] = [];
  private id = 0;
  private closed = false;

  constructor(size: number, create: () => Worker, private readonly queueSmallScenes = false) {
    if (!Number.isInteger(size) || size < 1 || size > 3) throw new Error('Expected one to three scene painters');
    try {
      for (let i = 0; i < size; ++i) {
        const slot: Slot = { worker: create(), pending: new Map() };
        slot.worker.onmessage = ({ data }) => {
          if (data?.requestScenePixels) {
            const send = (scenePixels?: Blob) => {
              if (this.closed) return;
              try { slot.worker.postMessage({ scenePixels }); }
              catch {
                try { slot.worker.postMessage({ scenePixels: undefined }); }
                catch { /* The painter also has a bounded local fallback. */ }
              }
            };
            void import('./prepared-scene-pixels').then(api => {
              if (!this.closed) slot.cancelArchive = api.requestScenePixelArchive(send);
            }, () => send());
            return;
          }
          // The worker can return the rendered pixels before PNG encoding.
          // Encoding never owns a painting slot or a published ImageBitmap.
          if (data.encoded) {
            const job = this.saving.get(data.id);
            if (!job) return;
            this.saving.delete(data.id);
            clearTimeout(job.timer);
            if (job.current() && data.blob) void job.persist?.(data.blob, data.width, data.height).catch(() => {});
            return;
          }
          const job = slot.pending.get(data.id);
          if (this.closed || !job || data.error) {
            data.result?.bitmap?.close();
            if (!this.closed) this.fail(data.error ?? 'Unexpected scene worker reply');
            return;
          }
          clearTimeout(job.timer);
          slot.pending.delete(data.id);
          if (data.deferred) slot.deferred = true;
          if (job.current()) {
            if (data.encoding && job.persist) {
              this.saving.set(data.id, job);
              job.timer = setTimeout(() => this.saving.delete(data.id), 10000);
            }
            job.done(data.result ?? undefined);
          }
          else { data.result?.bitmap?.close(); job.done(); }
          this.pump();
          if (slot.deferred && !slot.pending.size && !this.closed) {
            slot.deferred = false;
            try { slot.worker.postMessage({ encode: true }); }
            catch { /* The painter also releases on timeout. */ }
          }
        };
        slot.worker.onerror = event => { event.preventDefault(); this.fail(event.message); };
        slot.worker.onmessageerror = () => this.fail('Invalid scene worker message');
        this.slots.push(slot);
      }
    } catch (error) { this.fail(error); }
  }

  primeEntrance(prepare: 'all' | 'rooms' = 'all') {
    for (const slot of this.slots) {
      try { slot.worker.postMessage({ prepare }); }
      catch { /* Real paint requests retain the ordinary fallback. */ }
    }
  }

  paint(scene: Pick<PixelScene, keyof ArtRequest['scene'] | 'entranceParts'>, seed: number, settings: Settings,
    current: () => boolean, input?: EntranceInput, persist?: SaveBitmap, imageOnly = false): Promise<Artwork | undefined> {
    if (this.closed || !current() || (!!scene.entranceParts !== !!input)) return Promise.resolve(undefined);
    const { key, name, x, y, width, height, variantKey, roomGrid } = scene;
    return new Promise(done => {
      // A large cave can finish alongside several small shop scenes. Skip
      // only queued work. In-flight jobs keep their original worker, and
      // the normal queue and pixel limits still apply.
      const priority = this.queueSmallScenes && !!persist &&
        (isWaterCaveLayout(key) || carvedRoomBiome(key) === 'friend_1');
      const before = priority ? this.jobs.findIndex(job => !job.priority) : -1;
      this.jobs.splice(before < 0 ? this.jobs.length : before, 0, { current, done, persist, priority, request: { id: ++this.id, seed, stream: !!persist,
        ...(imageOnly && { imageOnly }),
        scene: { key, name, x, y, width, height, variantKey, ...(roomGrid && { roomGrid }) },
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
      if (slot.pending.size >= 4) {
        // Small, independently positioned shops can be ready to paint long
        // before the viewer handles the first four replies. Bound the extra
        // queue by both job count and actual output pixels per worker.
        if (!this.queueSmallScenes || slot.pending.size >= 12 || !this.jobs[0].request.stream) break;
        const pixels = ({ request: { scene } }: Job) => scene.width * scene.height;
        let size = pixels(this.jobs[0]);
        for (const job of slot.pending.values()) size += pixels(job);
        if (!(size > 0 && size <= 1024 * 1024)) break;
      }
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
    for (const job of this.saving.values()) clearTimeout(job.timer);
    this.saving.clear();
    for (const job of this.jobs.splice(0)) job.done();
    for (const slot of this.slots.splice(0)) {
      slot.cancelArchive?.();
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
export function sceneArtists(create = true) {
  if (!create) return pool;
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function'
    || typeof document === 'undefined' || !document.defaultView) return;
  const { hardwareConcurrency: cores, deviceMemory: memory } = navigator as Navigator & { deviceMemory?: number };
  const parallel = useParallelPipeline();
  if (!cores || (cores < 6 && !parallel) || (memory !== undefined && memory < 8) || (!parallel && navigator.maxTouchPoints > 0)) return;
  const painters = cores < 6 ? 1 : parallel && cores >= 16 ? 3 : 2;
  return pool ??= new SceneArtPool(painters,
    () => shareWorldKernel(new Worker(new URL('./scene-art-worker.ts', import.meta.url), { type: 'module' })), parallel);
}

export function releaseSceneArtists() {
  pool?.dispose();
  pool = undefined;
}
