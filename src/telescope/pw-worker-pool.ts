import { unpackWorkerLayout } from './worker-layout';
import { desktopInput } from './desktop-input';
import { unpackWorkerScenes } from './worker-scene-transfer';
import { unpackWorldPOIs } from './worker-results';
import type { WorkerScenes } from './worker-scenes';
import { isWorkerSpawns, type WorkerSpawns } from './worker-spawns';
import { ClipPlanes, packClipInputs } from './clipping-transfer';
import type { WorldPacket } from './world-inventory';
import { packedSnapshot } from './snapshot-storage';
import type { TerrainViewportInputs } from './terrain-viewport-compositor';
type Bounds = Parameters<typeof import('./gpu-viewport-compositor').packViewportClipping>[1];
type PackedClip = Awaited<ReturnType<typeof import('./gpu-viewport-compositor').packViewportClipping>>;

export type ParallelWorldWorker = Pick<Worker, 'onmessage' | 'onerror' | 'terminate'> & {
  postMessage(data: any, transfer?: Transferable[]): void;
};
export interface ParallelWorldRequest {
  pw: number;
  fullPixels: boolean;
  [key: string]: unknown;
}
export interface ParallelWorldResult { surfaceSceneCount: number; pw: number; pois: any[]; pixelScenes: any[] }
type Layout = { layers: import("./telescope-adapter").TileLayer[]; spawns: WorkerSpawns; snapshot?: MessagePort;
  packedFills?: import('./worker-layout').WorkerFills };
type Job = { onLayout?: (data: Layout) => void; id: number; input: ParallelWorldRequest; scenes?: () => WorkerScenes; signal?: AbortSignal;
  transfer?: Transferable[];
  cleanup?: () => void; resolve: (result: any) => void; reject: (error: Error) => void };
type Slot = { worker: ParallelWorldWorker; clipPlanes?: ClipPlanes; fork: boolean; initialized: boolean; layout?: boolean; job?: Job; timer?: ReturnType<typeof setTimeout> };

/** Size the full-pixel pool to scan west, centre and east simultaneously on
 * capable desktops. Keep the historical ceiling on small or unknown devices,
 * where retaining an additional copy of the engine tables is expensive. */
export function worldScanLimit(hardware: { hardwareConcurrency?: number; deviceMemory?: number; maxTouchPoints?: number } | undefined) {
  if ((hardware?.hardwareConcurrency ?? 0) < 8) return 2;
  const memory = hardware?.deviceMemory;
  if (memory == null ? hardware?.maxTouchPoints !== 0 && !desktopInput(hardware) : memory < 8) return 2;
  return 3;
}

/** Persistent PW workers, each with one immutable scene snapshot. Jobs on
 * a worker stay serial because Telescope's RNG/unlock/settings state is global.
 * Changing fork retires an idle slot rather than retaining both large tables. */
export class ParallelWorldWorkerPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private serial = 0;
  private disposed = false;
  private sceneSnapshots = 0;
  private completed = 0;
  private prewarming = new Map<boolean, Promise<void>>();

  constructor(private readonly createWorker: () => ParallelWorldWorker, private readonly limit = 2) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 3) throw new Error('PW worker limit must be between 1 and 3');
  }

  get stats() { return { workers: this.slots.length, busy: this.slots.filter(slot => slot.job).length,
    queued: this.queue.length, sceneSnapshots: this.sceneSnapshots, completed: this.completed }; }

  runLayout(input: ParallelWorldRequest, signal?: AbortSignal): Promise<Layout> {
    return this.enqueue({ ...input, kind: "layout" }, undefined, signal);
  }

  /** Each free scanner can start from the producer's exact signed
   * spawn rows while it serializes the layout snapshot. With two workers
   * the first to finish a scan takes the remaining channel. Every channel
   * is single-use and belongs to this request, including same-seed retries. */
  startCompiledLayout(input: ParallelWorldRequest, worlds: ParallelWorldRequest[], signal?: AbortSignal,
    connect?: () => MessagePort[] | undefined) {
    if (this.limit < 2 || !input.fullPixels || worlds.length !== 3 || typeof MessageChannel !== 'function' ||
      typeof AbortSignal === 'undefined' || typeof AbortSignal.any !== 'function' || this.disposed || signal?.aborted) return;
    let links: MessageChannel[];
    try { links = [new MessageChannel(), new MessageChannel()]; } catch { return; }
    const outputs = links.map(link => link.port1);
    const markers = connect?.();
    // A failed layout must release both consumers, including when a
    // previous job prevented a port from being delivered. A failed
    // consumer can still use the independent layout for ordinary retries.
    const failure = new AbortController();
    const active = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
    let onLayout!: (data: Layout) => void, failLayout!: (error: unknown) => void;
    const layout = new Promise<Layout>((resolve, reject) => { onLayout = resolve; failLayout = reject; });
    const follow = { ...worlds[2], kind: 'compile', prepareSnapshot: true, markerPort: markers?.[2] };
    const tail = this.enqueue<WorldPacket>(
      { ...input, kind: 'layout', outputs, follow }, undefined, signal, markers ? [...outputs, markers[2]] : outputs, onLayout);
    void tail.catch(failLayout);
    const packets = links.map(({ port2: spawnInput }, i) =>
      this.enqueue<WorldPacket>({ ...worlds[i], kind: 'compile', prepareSnapshot: true, spawnInput, markerPort: markers?.[i] },
        undefined, active, markers ? [spawnInput, markers[i]] : [spawnInput]));
    packets.push(tail);
    // Observe any early failure before the page joins the packets.
    void Promise.all([layout, ...packets]).catch(error => failure.abort(error));
    return { layout, packets };
  }

  run(input: ParallelWorldRequest, scenes?: () => WorkerScenes, signal?: AbortSignal): Promise<ParallelWorldResult> {
    return this.enqueue(input, scenes, signal);
  }

  compile(input: ParallelWorldRequest, signal?: AbortSignal): Promise<WorldPacket> {
    return this.enqueue({ ...input, kind: 'compile' }, undefined, signal);
  }

  private spare() {
    return this.slots.find(s => s.fork && !s.layout && !s.job && s.initialized);
  }

  trySave(...[entry, shared, nonce, scenes, inputs]: Parameters<typeof packedSnapshot>): Promise<void> | undefined {
    if (this.disposed || this.queue.length || (!this.spare() && !(inputs && this.clipping()))) return;
    const snapshot = packedSnapshot(entry, shared, nonce, scenes, inputs);
    const transfer: Transferable[] = snapshot.inputs ? [snapshot.inputs.layout, ...snapshot.inputs.worlds]
      : snapshot.entry.tileLayers.map(l => l.buffer).filter((v): v is ArrayBuffer => !!v);
    if (snapshot.scenes) for (const group of snapshot.scenes.values())
      for (const page of group) transfer.push(page.data.buffer as ArrayBuffer);
    return this.enqueue({ pw: 0, fullPixels: true, kind: 'snapshot', snapshot }, undefined, undefined, transfer);
  }

  private clipping() {
    return this.slots.some(slot => slot.job?.input.kind === 'clip-data');
  }

  /** Reuse a finished side scan for independent scene masks. Never queue this
   * behind a scan, start a new worker or occupy the next layout's owner. */
  tryClip(inputs: TerrainViewportInputs, bounds: Bounds, signal: AbortSignal): Promise<{ packed: PackedClip }> | undefined {
    if (signal.aborted || this.disposed || this.queue.length || !this.spare()) return;
    return this.enqueue({ pw: 0, fullPixels: true, kind: 'clip-data', inputs, bounds }, undefined, signal);
  }

  settleEntrances(job: import('../liquids/simulation/entrance-samples').EntranceJob,
    transfer: ArrayBuffer[], signal: AbortSignal) {
    return this.enqueue<{ patches: import('../liquids/simulation/entrance-gravity').EntrancePatch[] }>(
      { pw: job.pw, fullPixels: true, kind: 'entrance-gravity', job }, undefined, signal, transfer);
  }

  private enqueue<T>(input: ParallelWorldRequest, scenes?: () => WorkerScenes, signal?: AbortSignal, transfer?: Transferable[], onLayout?: (data: Layout) => void): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('PW worker pool disposed'));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const job: Job = { id: ++this.serial, input, scenes, signal, resolve, reject, transfer, onLayout };
      if (signal) {
        const abort = () => {
          const slot = this.slots.find(slot => slot.job === job);
          if (slot) this.fail(slot, signal.reason);
          else {
            const i = this.queue.indexOf(job);
            if (i >= 0) this.queue.splice(i, 1);
            reject(signal.reason);
            this.pump();
          }
        };
        signal.addEventListener('abort', abort, { once: true });
        job.cleanup = () => signal.removeEventListener('abort', abort);
      }
      // An optional save waiting for masks yields the queue to a new seed.
      if (this.queue[0]?.input.kind === 'snapshot') this.queue.unshift(job);
      else this.queue.push(job);
      this.pump();
    });
  }

  /** Start fork tables and the immutable packed scenes during main-thread asset
   * loading. Decode directly on these workers: no giant RGBA snapshot clone. */
  prewarm(fullPixels: boolean): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('PW worker pool disposed'));
    const prior = this.prewarming.get(fullPixels);
    if (prior) return prior;
    if (this.slots.length === this.limit && this.slots.every(slot => slot.fork === fullPixels && slot.initialized)) return Promise.resolve();
    const pending = Promise.all(Array.from({ length: this.limit }, () =>
      this.run({ pw: 0, fullPixels, prepareOnly: true, gameMode: 'normal' }))).then(() => undefined);
    this.prewarming.set(fullPixels, pending);
    void pending.finally(() => { if (this.prewarming.get(fullPixels) === pending) this.prewarming.delete(fullPixels); }).catch(() => {});
    return pending;
  }

  private pump(): void {
    while (this.queue.length && !this.disposed) {
      const next = this.queue[0];
      // One abort can retire a running worker before its queued siblings receive the event.
      if (next.signal?.aborted) {
        this.queue.shift(); next.cleanup?.(); next.reject(next.signal.reason);
        continue;
      }
      // Only one full-pixel worker owns the large Wang templates. The
      // fastest *scene* preparation is often on a different worker.
      const owner = next.input.fullPixels && this.slots.find(slot => slot.fork && slot.layout);
      let slot = next.input.kind === 'clip-data' || next.input.kind === 'snapshot' ? this.spare()
        : next.input.kind === 'layout' && owner
        ? owner : this.slots.find(slot => !slot.job && slot.fork === next.input.fullPixels);
      if (slot?.job) return;
      // A two-worker desktop has only one side scanner. Let its mask
      // finish before writing the sealed snapshot. Never occupy the layout
      // worker or hold up another generation for an optional cache write.
      if (!slot && next.input.kind === 'snapshot') {
        if (this.clipping()) return;
        this.queue.shift();
        next.reject(new Error('Snapshot worker unavailable'));
        continue;
      }
      if (!slot) {
        const obsolete = this.slots.find(slot => !slot.job);
        if (obsolete) this.retire(obsolete);
        else if (this.slots.length >= this.limit) return;
        try {
          slot = { worker: this.createWorker(), fork: next.input.fullPixels, initialized: false };
        } catch (error) {
          const job = this.queue.shift()!; job.cleanup?.();
          job.reject(error instanceof Error ? error : new Error(String(error)));
          continue;
        }
        const created = slot;
        slot.worker.onmessage = event => this.receive(created, event.data);
        slot.worker.onerror = event => { event.preventDefault?.(); this.fail(created, new Error(event.message || 'PW worker failed')); };
        this.slots.push(slot);
      }
      slot.job = this.queue.shift()!;
      const active = slot;
      slot.timer = setTimeout(() => this.fail(active, new Error(`PW ${active.job?.input.pw} timed out`)), 60000);
      try {
        const workerScenes = slot.initialized ? undefined : slot.job.scenes?.();
        const { input } = slot.job;
        // The selected worker and its ordered inbox own the mask history.
        // Failed sends, cancellations and errors retire both together.
        if (input.kind === 'clip-data') {
          const packet = packClipInputs(input.inputs as TerrainViewportInputs, slot.clipPlanes ??= new ClipPlanes());
          input.inputs = packet.inputs;
          slot.job.transfer = packet.transfer;
        }
        const eagerLayout = input.fullPixels && input.prepareOnly === true && !input.warmLayout && !owner;
        if (eagerLayout || input.warmLayout || input.kind === 'layout') slot.layout = true;
        slot.worker.postMessage({ ...input, compactEnemies: true, compactScenes: true,
          ...(input.kind === 'layout' && input.prepareSnapshot === true && input.fullPixels && input.ngPlus === 0 &&
            input.gameMode === 'normal' && { compactLayout: true }),
          ...(eagerLayout && { eagerLayout: true }), requestId: slot.job.id, workerScenes }, slot.job.transfer);
        if (workerScenes) this.sceneSnapshots++;
      } catch (error) {
        this.fail(slot, error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private receive(slot: Slot, data: any): void {
    const job = slot.job;
    if (!job) return;
    if (!data || data.requestId !== job.id || data.pw !== job.input.pw) {
      this.fail(slot, new Error('Mismatched PW worker response')); return;
    }
    if (!data.success) {
      const error = new Error(`PW ${job.input.pw}, ${data.phase || 'worker'}: ${data.error || 'Worker failed'}`);
      if (data.stack) error.stack += `\nWorker stack:\n${data.stack}`;
      this.fail(slot, error); return;
    }
    const valid = job.input.kind === 'snapshot' ? data.saved === true
      : job.input.kind === 'entrance-gravity' ? Array.isArray(data.patches)
      : job.input.kind === 'clip-data' ? data.packed?.data instanceof Uint32Array && data.packed.data.length > 0
      : job.input.kind === 'compile' ? Array.isArray(data.pages) && Array.isArray(data.pixelScenes)
      : job.input.kind === "layout" ? Array.isArray(data.layers) && isWorkerSpawns(data.spawns)
      : Array.isArray(data.pois) && Array.isArray(data.pixelScenes);
    if (!valid) {
      this.fail(slot, new Error('Invalid PW worker result')); return;
    }
    if (data.packedFills !== undefined) {
      const layers = job.input.kind === 'layout' && unpackWorkerLayout(data.layers, data.packedFills);
      if (!layers) { this.fail(slot, new Error('Invalid packed PW layout')); return; }
      data.layers = layers;
    }
    if (job.onLayout) {
      // Deliver the layout to terrain without freeing the slot. Its
      // second reply is the ordinary compile result for the last world.
      const send = job.onLayout;
      job.onLayout = undefined;
      job.input = job.input.follow as ParallelWorldRequest;
      this.completed++;
      clearTimeout(slot.timer);
      slot.timer = setTimeout(() => this.fail(slot, new Error(`PW ${job.input.pw} timed out`)), 60000);
      send(data);
      return;
    }
    if (data.packedScenes !== undefined) {
      const { packedScenes, ...rest } = data;
      const pixelScenes = job.input.kind !== 'layout' && packedScenes && unpackWorkerScenes(data.pixelScenes, packedScenes);
      if (!pixelScenes || !Number.isSafeInteger(data.surfaceSceneCount) ||
          data.surfaceSceneCount < 0 || data.surfaceSceneCount > pixelScenes.length) {
        this.fail(slot, new Error('Invalid packed PW scenes'));
        return;
      }
      data = { ...rest, pixelScenes };
    }
    if (data.packedEnemies !== undefined) {
      const { packedEnemies, ...rest } = data;
      const pois = job.input.kind !== "layout" && packedEnemies && unpackWorldPOIs(data.pois, packedEnemies);
      if (!pois) { this.fail(slot, new Error('Invalid packed PW enemies')); return; }
      data = { ...rest, pois };
    }
    clearTimeout(slot.timer); slot.timer = undefined; slot.job = undefined;
    // A compact entrance job does not load a scene snapshot, even on a cold worker.
    if (job.input.kind !== "layout" && job.input.kind !== 'entrance-gravity') slot.initialized = true;
    if (!job.input.prepareOnly) this.completed++;
    job.cleanup?.(); job.resolve(data); this.pump();
  }

  private retire(slot: Slot): void {
    clearTimeout(slot.timer);
    slot.worker.onmessage = null; slot.worker.onerror = null; slot.worker.terminate();
    const i = this.slots.indexOf(slot); if (i >= 0) this.slots.splice(i, 1);
  }

  private fail(slot: Slot, error: Error): void {
    const job = slot.job; slot.job = undefined;
    this.retire(slot); job?.cleanup?.(); job?.reject(error); this.pump();
  }

  dispose(): void {
    this.disposed = true;
    const error = new Error('PW worker pool disposed');
    for (const slot of [...this.slots]) { slot.job?.cleanup?.(); slot.job?.reject(error); this.retire(slot); }
    for (const job of this.queue.splice(0)) { job.cleanup?.(); job.reject(error); }
  }
}
