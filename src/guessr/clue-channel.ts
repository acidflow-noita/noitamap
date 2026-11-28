import {
  cameraKey,
  decodeCluePixels,
  openingCamera,
  sameCamera,
  unpackClueImage,
  type ClueViewRequest,
  type GrantedView,
  type ReadClueView,
} from './private-clue';
import { newClueProgress, type ClueProgress } from './rules';
import type { Camera } from './clue-camera';

/** The exact opening rides on the normal round response. Subsequent successful
 * reveals are cached for this player, independently of authoritative scoring. */
export class ClueChannel {
  private round = '';
  private progress = newClueProgress();
  private cache = new Map<string, Uint8ClampedArray<ArrayBuffer>>();
  private cacheBytes = 0;
  private pending = new Map<
    string,
    { camera: Camera; round: string; finish(view: GrantedView): void; fail(): void }
  >();
  constructor(private send: (message: ClueViewRequest) => boolean) {}
  private select(round: string) {
    if (this.round === round) return;
    this.disconnect();
    this.cache.clear();
    this.cacheBytes = 0;
    this.round = round;
    this.progress = newClueProgress();
  }
  restore(round: string, progress: ClueProgress) {
    this.select(round);
    this.progress = progress;
  }
  resume = (round: string, local: Camera): ClueProgress => {
    this.select(round);
    const camera = this.cache.has(cameraKey(local)) ? local : this.progress;
    return {...this.progress,dx:camera.dx,dy:camera.dy,level:camera.level,visited:[...this.progress.visited]};
  };
  private remember(key: string, pixels: Uint8ClampedArray<ArrayBuffer>) {
    this.cacheBytes -= this.cache.get(key)?.length ?? 0;
    this.cache.delete(key);
    this.cache.set(key, pixels);
    this.cacheBytes += pixels.length;
    while (this.cache.size > 12 || this.cacheBytes > 12 * 1024 * 1024) {
      const [old, value] = this.cache.entries().next().value!;
      this.cache.delete(old);
      this.cacheBytes -= value.length;
    }
  }
  read: ReadClueView = async (clue, camera, from) => {
    this.select(clue.roundId);
    const key = cameraKey(camera);
    let pixels = this.cache.get(key);
    if (!pixels && sameCamera(camera, openingCamera) && clue.opening) {
      pixels = await decodeCluePixels(
        camera,
        Uint8Array.from(atob(clue.opening), (v) => v.charCodeAt(0)),
      );
    }
    if (this.round !== clue.roundId) throw Error('Round closed.');
    if (pixels) {
      this.remember(key, pixels);
      return { pixels, progress: { ...this.progress, ...camera } };
    }
    const request = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const fail = () => {
        clearTimeout(timer);
        this.pending.delete(request);
        reject(Error('Clue image unavailable.'));
      };
      const timer = setTimeout(fail, 15000);
      this.pending.set(request, {
        camera,
        round: clue.roundId,
        fail,
        finish: (view) => {
          clearTimeout(timer);
          this.pending.delete(request);
          this.progress = view.progress;
          this.remember(key, view.pixels);
          resolve(view);
        },
      });
      if (
        !this.send({
          type: 'clue-view',
          request,
          roundId: clue.roundId,
          from: { dx: from.dx, dy: from.dy, level: from.level },
          camera,
        })
      )
        fail();
    });
  };
  async receive(data: ArrayBuffer) {
    const reply = unpackClueImage(data),
      pending = this.pending.get(reply.request);
    if (!pending) return;
    try {
      if (pending.round !== this.round || !sameCamera(pending.camera, reply.progress))
        throw Error('Stale clue response.');
      const pixels = await decodeCluePixels(pending.camera, reply.compressed);
      if (this.pending.get(reply.request) === pending) pending.finish({ pixels, progress: reply.progress });
    } catch {
      pending.fail();
    }
  }
  fail(request: string) {
    this.pending.get(request)?.fail();
  }
  disconnect() {
    for (const entry of this.pending.values()) entry.fail();
  }
}
