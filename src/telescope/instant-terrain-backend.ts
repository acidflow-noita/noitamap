import { shareWorldKernel } from './world-kernel';
import { queryLiquidMaterials } from './liquid-material-query';
import { TerrainPageUploads, terrainSpill } from './terrain-spill';
import { loadOnce } from './load-once';
import { canRestoreOpeningTerrain } from './opening-camera';
import { getDataZip } from '../data-archive';
import { loadWorldArt } from '../worldgen/art';
import { openingWorker, previousTerrain } from '../opening-workers';
import { pipelineBudget, useParallelPipeline } from './parallel-pipeline';
import { desktopInput } from './desktop-input';
import type { IndexedMaterialGrid } from './terrain-upload-cache';
import { packClipInputs } from './clipping-transfer';
import { mayUseDirectTerrain, probeDirectTerrainContext } from "./direct-terrain-capability";
import type {
  GLTerrainDeps,
  GLTerrainGeneration,
} from "./gl-terrain-tile-source";
import type { VerticalPlane } from "./terrain-metadata";
import { worldBounds } from './viewport-clipping-key';
import { prepareTerrainPlane } from "./terrain-planes";
import { serializeTileLayer } from "./tile-layer-cache";
import { scheduleTerrainWork } from "./terrain-work-queue";
import { createGenerationCheckpoint } from './generation-task';
import type { TerrainViewportInputs, TerrainViewportPlan } from './terrain-viewport-compositor';

const viewportCompositor = loadOnce(() => import('./gpu-viewport-compositor'));

// A matching reload may need clipping during the camera decode. Importing
// the module alone neither creates a context nor starts a render.
export function preloadOpeningClip() {
  void viewportCompositor().catch(() => {});
}
const sharedTerrain = loadOnce(() => import('./shared-instant-terrain'));
const liquidSurfaces = loadOnce(() => import('./liquid-surfaces'));
const gpuReady = loadOnce(() => import('./terrain-gpu-ready'));

type Pending = {
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
  progress: (data: { token?: number; lattice?: IndexedMaterialGrid }) => void;
  cleanup: () => void;
  cancelled: boolean;
};

export const INSTANT_RENDER_TIMEOUT_MS = 10_000;


/** The worker owns its context across seeds. It transfers only finished tiles,
 * leaving 50+ MB lattices, uploads, compilation and GPU waits off the UI thread. */
export class InstantTerrainWorkerClient {
  private worker: Worker;
  private pending = new Map<number, Pending>();
  private id = 0;
  failed: unknown = null;
  modulesRequested = false;
  constructor(
    worker = shareWorldKernel(openingWorker('terrain')),
    private timeoutMs = 30_000,
    private renderTimeoutMs = Math.min(timeoutMs, INSTANT_RENDER_TIMEOUT_MS),
  ) {
    this.worker = worker;
    worker.onmessage = ({ data }) => {
      const entry = this.pending.get(data.id);
      if (!entry) {
        data.bitmap?.close();
        return;
      }
      if (data.progress === true) {
        if (!entry.cancelled) entry.progress(data);
        return;
      }
      this.pending.delete(data.id);
      entry.cleanup();
      if (entry.cancelled) data.bitmap?.close();
      else if (data.error)
        entry.reject(
          data.errorName === "AbortError"
            ? new DOMException(data.error, "AbortError")
            : new Error(data.error),
        );
      else entry.resolve(data);
    };
    worker.onerror = (event) =>
      this.dispose(new Error(event.message || "Terrain worker failed"));
    worker.onmessageerror = () =>
      this.dispose(new Error("Terrain worker response could not be read"));
  }
  request(
    type: string,
    payload: any = {},
    signal?: AbortSignal,
    transfer: Transferable[] = [],
    onGrid?: (lattice: IndexedMaterialGrid) => void,
  ): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const abort = () => {
        const entry = this.pending.get(id);
        if (!entry || entry.cancelled) return;
        entry.cancelled = true;
        signal?.removeEventListener("abort", abort);
        reject(signal?.reason ?? new Error("Terrain request cancelled"));
        // Cancelling the caller cannot cancel a synchronous GPU draw already
        // running in the worker. Keep its watchdog until the worker responds:
        // otherwise repeated camera/OSD aborts hide a hung context forever.
        try {
          this.worker.postMessage({ type: "cancel", id });
        } catch (error) {
          this.dispose(error);
        }
      };
      const startTimeout = () => setTimeout(
        () => this.dispose(new Error(`Terrain worker ${type} timed out`)),
        type === "render" || type === "frame" ? this.renderTimeoutMs : this.timeoutMs,
      );
      let timeout = startTimeout();
      const progress: Pending['progress'] = data => {
        clearTimeout(timeout); timeout = startTimeout();
        if (data.lattice && data.token === payload.token) onGrid?.(data.lattice);
      };
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      };
      this.pending.set(id, { resolve, reject, progress, cleanup, cancelled: false });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.worker.postMessage({ id, type, ...payload }, transfer);
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }
  clipData(token: number, inputs: TerrainViewportInputs, bounds: ReturnType<typeof viewportBounds>, signal?: AbortSignal) {
    if (this.failed || signal?.aborted) return Promise.reject(this.failed ?? signal?.reason);
    const packet = packClipInputs(inputs);
    return this.request('clip-data', { token, inputs: packet.inputs, bounds }, signal, packet.transfer);
  }

  dispose(error: unknown = new Error("Terrain worker stopped")) {
    if (this.failed) return;
    this.failed = error;
    this.worker.terminate();
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
  }
}

interface Slot {
  viewportProgram?: import('./gpu-viewport-compositor').ViewportProgram;
  materialGrid?: Promise<import("./world-material-sampler").SampledLattice | undefined>;
  earlyGrid?: Promise<IndexedMaterialGrid>;
  released?: boolean;
  direct?: boolean;
  probe?: ReturnType<typeof probeDirectTerrainContext>;
  // Stable on a single live context. Read before link, outside the driver queue.
  linkingLimit?: number;
  openingLimit?: Promise<number | undefined>;
  bareMain?: boolean;
  worker?: InstantTerrainWorkerClient;
  main?: any;
  resources?: any;
  warm?: Promise<void>;
  workerWarm?: Promise<boolean>;
  token: number;
  layers?: any[];
  biomes?: object;
  seed?: number;
  key?: string;
  prepared?: Promise<any>;
  materialsReady?: boolean;
  clippingToken?: number;
  restore?: {
    world: string; seed: number; limit: number; token: number;
    worker: InstantTerrainWorkerClient;
    result: Promise<any>;
    claim?(signal: AbortSignal): void;
    detach(): void;
    cancel(): void;
  };
  preparing?: Set<{ signal?: AbortSignal; workerOnly: boolean }>;
  handles: Map<VerticalPlane, Promise<any>>;
}
let sharedSlot: Slot | undefined;
let nextToken = 0;
const fallbackSignal = new AbortController().signal;

function viewportBounds(gen: GLTerrainGeneration, deps: GLTerrainDeps) {
  const worlds = gen.parallelWorlds ?? [0, -1, 1];
  return worldBounds(deps.getWorldSize(gen.isNGP, gen.gameMode), worlds);
}

// The CPU worker can pack the placement masks during the GPU texture upload.
// Bind the reply to the actual inputs and the worker's active generation token.
const clippingJobs = new WeakMap<TerrainViewportInputs, {
  token: number;
  job: Promise<{ packed: Awaited<ReturnType<typeof import('./gpu-viewport-compositor').packViewportClipping>> } | undefined>;
}>();
const savedClips = new WeakMap<GLTerrainGeneration, {
  world: string; variant: string;
  read: ReturnType<typeof import('./gpu-viewport-compositor').readViewportClipping>;
}>();

/** Start reading the exact packed mask while the ordinary scene list is
 * being restored. The latter remains available to CPU and liquid queries. */
export function primeSavedClip(gen: GLTerrainGeneration, deps: GLTerrainDeps, variant: string) {
  if (!gen.worldCacheKey || !sharedSlot?.direct || sharedSlot.released) return;
  const world = gen.worldCacheKey, bounds = viewportBounds(gen, deps);
  const read = viewportCompositor().then(api => api.readViewportClipping(world, bounds, variant))
    .catch(() => undefined);
  savedClips.set(gen, { world, variant, read });
}

export function primeViewportClipping(gen: GLTerrainGeneration, deps: GLTerrainDeps,
  inputs: TerrainViewportInputs, signal: AbortSignal) {
  const slot = sharedSlot;
  if (!slot?.direct || slot.released ||
      slot.layers !== gen.tileLayers || slot.biomes !== gen.biomeData || slot.seed !== gen.seed || signal.aborted) return;
  const token = slot.token;
  const saved = savedClips.get(gen);
  savedClips.delete(gen);
  if (saved && saved.world === inputs.worldCacheKey && saved.variant === inputs.clippingVariant) {
    const job = saved.read.then(packed => packed && !signal.aborted ? { packed } : undefined);
    clippingJobs.set(inputs, { token, job });
    return;
  }
  if (!slot.worker || slot.token !== slot.clippingToken) return;
  const bounds = viewportBounds(gen, deps);
  const spare = slot.earlyGrid && deps.tryWorldClip?.(inputs, bounds, signal);
  const job = (spare ?? slot.worker.clipData(token, inputs, bounds, signal))
    .catch(() => undefined); // The owning renderer can still prepare the masks normally.
  clippingJobs.set(inputs, { token, job });
}

function selectDirectContext(slot: Slot) {
  if (slot.direct === undefined) {
    slot.probe = probeDirectTerrainContext();
    slot.direct = !!slot.probe;
  }
  return slot.probe;
}

/** Only a live matching preparation may replace the bridge's upload barrier.
 * If the worker cannot index this lattice, the same call joins the full upload. */
export function hasEarlyMaterialGrid(gen: GLTerrainGeneration) {
  const slot = sharedSlot;
  return !!slot?.earlyGrid && !!slot.prepared && !slot.released && slot.seed === gen.seed &&
    slot.layers === gen.tileLayers && slot.biomes === gen.biomeData;
}

export async function getWorldMaterialGrid(gen: GLTerrainGeneration, waitForUpload = true) {
  const slot = sharedSlot;
  if (!slot?.prepared || slot.layers !== gen.tileLayers || slot.biomes !== gen.biomeData) return;
  if (slot.earlyGrid && slot.seed !== gen.seed) return;
  if (!waitForUpload && !slot.materialsReady) return;
  if (slot.materialGrid) return slot.materialGrid;
  const token = slot.token;
  const normal = slot.prepared.then(async base => {
    if (slot.token !== token || slot.released) return;
    if (!base.worker) return base.resources?.materialLattice;
    const { lattice } = await base.worker.request("material-grid", { token });
    return lattice;
  });
  return slot.materialGrid = slot.earlyGrid ? Promise.race([slot.earlyGrid, normal]) : normal;
}

export async function getInstantLiquidClipping(seed: number): Promise<import('./terrain-viewport-compositor').TerrainViewportInputs | null> {
  const slot = sharedSlot;
  if (!slot?.prepared || slot.seed !== seed || slot.released) return null;
  const token = slot.token, base = await slot.prepared;
  return !slot.released && slot.token === token ? base.liquidClipInputs ?? null : null;
}

/** Only the direct renderer with a linked material override can display
 * edits. Keep tile, worker and unpatched shader fallbacks on masks alone. */
export function canSettleMaterials(seed: number) {
  const slot = sharedSlot;
  return !!(slot?.direct && !slot.released && slot.seed === seed &&
    slot.main?.engineReady && slot.main.uniforms?.u_previewBounds);
}

/** Commit a complete, current viewport in one turn. The next terrain pass
 * binds its own program and every sampler. The original ID grid is immutable. */
export async function updateMaterialPreview(seed: number, bounds: import('../liquids/mask-index').MaskBounds,
  data: Uint16Array, signal: AbortSignal) {
  const slot = sharedSlot;
  if (!slot?.prepared || !slot.direct || slot.seed !== seed || slot.released) return false;
  const token = slot.token, base = await slot.prepared;
  signal.throwIfAborted();
  const renderer = base.renderer;
  if (slot !== sharedSlot || slot.token !== token || slot.released || !renderer?.engineReady) return false;
  const gl = renderer.gl as WebGL2RenderingContext;
  const { u_previewBounds: uniform, u_previewRow } = renderer.uniforms;
  const texture = renderer.textures?.matMeta;
  if (!uniform || !u_previewRow || !texture || gl.isContextLost()) return false;
  gl.useProgram(renderer.program);
  if (base.previewUploads?.texture !== texture) base.previewUploads = new TerrainPageUploads(texture);
  const row: number = data.length ? base.previewUploads.upload(gl, data) : 0;
  if (row) {
    gl.uniform1i(u_previewRow, row);
    gl.uniform4i(uniform, bounds.x, bounds.y, bounds.width, bounds.height);
  } else gl.uniform4i(uniform, 0, 0, 0, 0);
  // The initial solve and viewport setup can finish in either order.
  // Both shader passes must use the same checked texture range.
  base.spill = row ? terrainSpill(bounds, data, row) : undefined;
  base.gpuPresentation?.invalidateMaterials(base.spill);
  return !!row || !data.length;
}

/** Optional visual effect: never creates or warms a terrain backend itself. */
export async function resolveInstantLiquidMaterials(seed: number,
  rects: readonly import('./liquid-material-query').LiquidMaterialRect[], plane: VerticalPlane,
  signal: AbortSignal): Promise<Uint8Array[] | null> {
  const slot = sharedSlot;
  if (!slot?.prepared || slot.seed !== seed || slot.released) return null;
  const token = slot.token, base = await slot.prepared;
  const current = () => {
    signal.throwIfAborted();
    if (slot.released || slot.token !== token) throw new DOMException('Obsolete liquid mask', 'AbortError');
  };
  current();
  if (base.resources?.materialSource) {
    const { querySeedCells } = await import('./seed-material-query');
    current();
    return querySeedCells(base.resources.materialSource, rects, current);
  }
  const result = await scheduleTerrainWork(() => {
    current();
    return base.worker
      ? base.worker.request('liquid-materials', { token, rects, plane }, signal).then((data: any) => data.tiles)
      : queryLiquidMaterials(base.renderer, base.resources, rects, plane);
  }, signal, () => 10000, { background: true, nativeDetail: true });
  current(); return result;
}

function getSlot(): Slot {
  return (sharedSlot ??= { token: 0, handles: new Map() });
}

/** A confirmed miss needs these modules after layout. Load them alongside
 * the generator without starting a GL context, world or render job. The
 * presentation initializer has already installed the archive interceptors. */
export function preloadTerrainModules(seed?: number): void {
  const slot = getSlot();
  if (slot.released || slot.direct === false) return;
  // Fetch the link and atlas entry points while the worker establishes its grid.
  if (slot.direct === undefined && mayUseDirectTerrain())
    void Promise.allSettled([import('./terrain-shader-prewarm'), import('../worldgen/terrain-assets')]);
  void Promise.allSettled([sharedTerrain(), viewportCompositor(), gpuReady(),
    liquidSurfaces(), import('./world-material-sampler')]);
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return;
  try {
    const worker = slot.worker ??= new InstantTerrainWorkerClient();
    if (!worker.modulesRequested) {
      worker.modulesRequested = true;
      void worker.request('modules').catch(() => { worker.modulesRequested = false; });
    }
    // Modifier grids depend on the seed alone. Compute them on the idle
    // terrain thread while the generation worker chooses the Wang tiles.
    if (seed !== undefined) void worker.request('seed-grids', { seed, helpers: pipelineBudget().helpers }).catch(() => {});
  } catch { /* Normal preparation handles unavailable workers. */ }
}

/** This path never imports renderer assets or falls back to a UI-thread GL context. */
function warmWorker(slot: Slot): Promise<boolean> {
  if (slot.main || typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined")
    return Promise.resolve(false);
  return slot.workerWarm ??= (async () => {
    if (slot.worker?.failed) slot.worker = undefined;
    slot.worker ??= new InstantTerrainWorkerClient();
    await slot.worker.request("prewarm");
    if (slot.released) throw new DOMException("Terrain backend released", "AbortError");
    return true;
  })().catch(error => {
    slot.worker?.dispose(error);
    slot.worker = undefined;
    slot.workerWarm = undefined;
    throw error;
  });
}

type LinkCoordinator = (start: () => Promise<void>) => Promise<void>;

async function warmSlot(slot: Slot, deps?: GLTerrainDeps, coordinate?: LinkCoordinator): Promise<void> {
  if (slot.warm) return slot.warm;
  return (slot.warm = (async () => {
    let probe = selectDirectContext(slot);
    if (probe) {
      let publishLimit!: (limit?: number) => void;
      slot.openingLimit = new Promise(resolve => { publishLimit = resolve; });
      try {
        void import('../worldgen/terrain-assets').then(module => module.prefetchMaterialAtlas()).catch(() => {});
        const { prewarmTerrainShader } = await import('./terrain-shader-prewarm');
        if (slot.released) throw new DOMException('Terrain backend released', 'AbortError');
        // On a cold launch the browser can lose its first context before
        // the shader module arrives. No program or texture has been bound
        // yet. Try one fresh display context, then keep the worker fallback.
        if (probe.gl.isContextLost()) {
          const replacement = probeDirectTerrainContext();
          if (!replacement || replacement.gl.isContextLost()) throw new Error('Lost startup WebGL context');
          probe = slot.probe = replacement;
        }
        probe.directTerrain = true;
        slot.linkingLimit = probe.gl.getParameter(probe.gl.MAX_TEXTURE_SIZE);
        probe.terrainTextureLimit = slot.linkingLimit;
        publishLimit(slot.linkingLimit);
        if (coordinate && !probe.gl.getExtension?.('KHR_parallel_shader_compile')) {
          // Firefox can use the blank display while the saved camera decodes.
          // The long terrain link must still wait for the preview to present.
          const restore = slot.restore;
          let waiting = true;
          if (restore && canRestoreOpeningTerrain()) {
            void viewportCompositor().then(api => {
              if (waiting && !slot.released && slot.restore === restore && slot.probe === probe && !probe.gl.isContextLost())
                api.prewarmViewportProgram(probe.gl, slot.viewportProgram ??= {}, slot.warm);
            }).catch(() => {}); // The normal warmup below can retry.
          }
          await coordinate(() => {
            waiting = false;
            if (slot.released) throw new DOMException('Terrain backend released', 'AbortError');
            return prewarmTerrainShader(probe);
          });
        } else await prewarmTerrainShader(probe);
        if (slot.released) throw new DOMException('Terrain backend released', 'AbortError');
        slot.main = probe; slot.bareMain = true;
        // A slow download can leave the world pending after the first
        // link. Submit clipping while the display is still blank, too.
        // Waiting for placement can leave a link-only fence idle in Firefox.
        void viewportCompositor().then(api => {
          if (!slot.released && slot.bareMain && slot.main === probe && !probe.gl.isContextLost())
            api.prewarmViewportProgram(probe.gl, slot.viewportProgram ??= {});
        }).catch(() => {});
        probe.canvas.addEventListener('webglcontextlost', () => {
          if (slot.released) return;
          if (slot.viewportProgram) slot.viewportProgram.released = true;
          slot.viewportProgram = undefined;
          slot.main.contextLost = true; slot.main.program = null; slot.main.textures = null;
          slot.resources?.invalidate();
          slot.warm = undefined; slot.prepared = undefined;
        });
        probe.canvas.addEventListener('webglcontextrestored', () => {
          if (slot.released) return;
          slot.main.contextLost = false; slot.main.sourceKey = null;
        });
        return;
      } catch (error) {
        // An early clipping program belongs to this context only.
        if (slot.viewportProgram) slot.viewportProgram.released = true;
        slot.viewportProgram = undefined;
        slot.direct = false;
        slot.restore?.cancel();
        if (slot.released) throw new DOMException('Terrain backend released', 'AbortError');
        if (!probe.gl.isContextLost()) probe.gl.getExtension('WEBGL_lose_context')?.loseContext();
      } finally {
        publishLimit(); // An unavailable context must release early CPU callers too.
        slot.probe = undefined;
        slot.openingLimit = undefined;
        slot.linkingLimit = undefined;
      }
    }
    try {
      if (await warmWorker(slot)) return;
    } catch (error) {
      if (slot.released) throw new DOMException("Terrain backend released", "AbortError");
      console.warn("[Instant terrain] Worker unavailable; using the main WebGL context:", error);
    }
    if (!deps) {
      if (slot.released)
        throw new DOMException("Terrain backend released", "AbortError");
      if (!(await getDataZip('render')))
        throw new Error("Terrain assets unavailable for main-context prewarm");
    }
    const [
      { GLTerrainRenderer },
      { initMaterialAtlas },
      { prewarmTerrainShader },
    ] = await Promise.all([
      deps
        ? Promise.resolve(deps)
        : import("./terrain-renderer"),
      deps
        ? Promise.resolve(deps)
        : import("./terrain-material-atlas"),
      import("./terrain-shader-prewarm"),
    ]);
    if (slot.released)
      throw new DOMException("Terrain backend released", "AbortError");
    slot.main ??= new GLTerrainRenderer();
    await Promise.all([initMaterialAtlas(), prewarmTerrainShader(slot.main)]);
  })().catch((error) => {
    slot.warm = undefined;
    throw error;
  }));
}

/** Start the live shader on a cache miss while generation and artwork load. */
export function prewarmInstantTerrain(options: { workerOnly?: boolean; coordinateLink?: LinkCoordinator } = {}): Promise<boolean> {
  if (options.workerOnly) return warmWorker(getSlot()).catch(() => false);
  return warmSlot(getSlot(), undefined, options.coordinateLink).then(() => true).catch((error) => {
    if (error?.name !== "AbortError")
      console.warn("[Instant terrain] Prewarm unavailable:", error);
    return false;
  });
}

/** A tab may start decoding matching camera planes alongside the header
 * lookup. This checks the hint without starting any renderer or worker. */
export function previousTerrainHint(key: string, revision: string) {
  try {
    const raw = sessionStorage.getItem(previousTerrain);
    if (!raw || raw.length > 8192) return;
    const [world, limit] = JSON.parse(raw);
    if (typeof world !== 'string' || !Number.isSafeInteger(limit) || limit < 1 || limit > 65536) return;
    const [owner, version, started] = JSON.parse(world);
    if (owner !== key || version !== revision || !Number.isSafeInteger(started) ||
        world !== JSON.stringify([key, revision, started])) return;
    return { world, limit: limit as number };
  } catch { return; }
}

/** On F5 the last upload can be decompressed in parallel with the first
 * generation read, before creating a display context. The session hint
 * cannot publish anything. The actual header and GPU limit still have to
 * match before the renderer adopts the result. */
export function preloadPreviousTerrain(seed: number, key: string, revision: string) {
  if (sharedSlot?.worker || sharedSlot?.main || sharedSlot?.released) return;
  const hint = previousTerrainHint(key, revision);
  if (!hint) return;
  const { world, limit } = hint;
  try {
    requestRestore(getSlot(), world, seed, limit);
    if (mayUseDirectTerrain()) void import('./terrain-shader-prewarm').catch(() => {});
    // The caller already installed the asset interceptors. Start the actual
    // atlas decode as well as the read, independently of the shader link.
    void Promise.allSettled([sharedTerrain(), viewportCompositor(), gpuReady(),
      import('../worldgen/terrain-assets').then(api => api.prefetchMaterialAtlas()),
      loadWorldArt(true).then(art => art.initMaterialAtlas?.())]);
    return world;
  } catch { /* A private tab or blocked worker can use normal restoration. */ }
}

/** Read one candidate upload while the rest of a generation is still in IDB.
 * This never starts a renderer. Only a complete matching generation can use
 * the upload, with its original worker token for later clipping requests. */
export function primeTerrainRestore(world: string, seed: number, signal: AbortSignal) {
  const slot = sharedSlot;
  if (!slot?.direct || slot.released || slot.preparing?.size || signal.aborted) return;
  const gl = (slot.probe ?? slot.main)?.gl;
  if (!gl || gl.isContextLost?.()) return;
  const limit = slot.linkingLimit ?? gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (!limit) return;
  const pending = slot.restore;
  if (pending?.claim && pending.worker === slot.worker && pending.world === world &&
      pending.limit === limit && pending.seed === seed) {
    pending.claim(signal);
    performance.mark?.('noitamap.terrain.early-read');
    return pending.cancel;
  }
  pending?.cancel();
  return requestRestore(slot, world, seed, limit, signal);
}

function requestRestore(slot: Slot, world: string, seed: number, limit: number, signal?: AbortSignal) {
  const token = ++nextToken, controller = new AbortController();
  const worker = slot.worker ??= new InstantTerrainWorkerClient();
  const result = worker.request('restore-upload', { token, limit, world, seed }, controller.signal)
    .catch(() => undefined); // Failed speculation retries the regular restore path.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const detach = () => {
    clearTimeout(timeout);
    if (slot.restore?.token === token) slot.restore = undefined;
    signal?.removeEventListener('abort', cancel);
  };
  const cancel = () => {
    if (slot.restore?.token !== token) return;
    detach();
    controller.abort();
  };
  const claim = (owner: AbortSignal) => {
    clearTimeout(timeout);
    signal = owner;
    signal.addEventListener('abort', cancel, { once: true });
    if (slot.restore?.token === token) slot.restore.claim = undefined;
  };
  slot.restore = { world, seed, limit, token, worker, result, detach, cancel, claim };
  if (signal) claim(signal);
  else timeout = setTimeout(cancel, 5000);
  return cancel;
}

/** Release persistent worker contexts when leaving dynamic maps, including a
 * prewarm which started before any seed finished. Normal reseeds keep them. */
export function releaseInstantTerrainBackend(): void {
  const slot = sharedSlot;
  if (slot) {
    slot.released = true;
    slot.restore?.cancel();
    slot.token = ++nextToken;
    slot.worker?.dispose(
      new DOMException("Terrain backend released", "AbortError"),
    );
    if (slot.resources) slot.resources.invalidate();
    else slot.main?.invalidate?.(); // A shader-only context has no resource owner yet.
    if (slot.viewportProgram) {
      slot.viewportProgram.released = true;
      if (slot.viewportProgram.program) slot.main?.gl.deleteProgram(slot.viewportProgram.program);
    }
    if (slot.main?.program) slot.main.gl.deleteProgram(slot.main.program);
    slot.main?.gl?.getExtension?.("WEBGL_lose_context")?.loseContext();
    slot.probe?.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  sharedSlot = undefined;
}

/** Early preparation and every plane share one source build. Facades retain
 * their own selected plane; render RPCs carry that value before any await. */
export async function prepareInstantTerrain(
  gen: GLTerrainGeneration,
  deps: GLTerrainDeps,
  plane: VerticalPlane = 0,
  signal?: AbortSignal,
  { workerOnly = false, freshLayout = false, daily = false } = {},
): Promise<any> {
  signal?.throwIfAborted();
  if (plane !== -1 && plane !== 0 && plane !== 1)
    throw new Error("Invalid terrain plane");
  const slot = getSlot();
  // The optional Daily draw can reuse its warmed worker. It must never
  // open a graphics context on the thread handling the published map.
  if (workerOnly && (!slot.worker || !slot.workerWarm || slot.main || slot.direct))
    throw new Error("Background terrain worker unavailable");
  const key = `${gen.isNGP}:${gen.gameMode ?? "normal"}`;
  if (
    slot.layers !== gen.tileLayers ||
    slot.biomes !== gen.biomeData ||
    slot.seed !== gen.seed ||
    slot.key !== key ||
    !slot.prepared
  ) {
    const pending = slot.restore;
    const restore = pending && slot.direct && pending.world === gen.worldCacheKey &&
      pending.seed === gen.seed && pending.worker === slot.worker ? pending : undefined;
    // Shared callers now own the request. Its original signal must not be
    // able to abort another plane that is still waiting for the same data.
    if (restore) restore.detach();
    else pending?.cancel();
    const token = restore?.token ?? ++nextToken;
    // The worker processes uploads and clipping serially. Queue masks behind
    // a matching restore as soon as they exist, even while its IDB read is
    // outstanding. An unsuccessful restore cannot satisfy the worker's token
    // check, and configureViewport will retry after normal preparation.
    slot.clippingToken = restore ? token : undefined;
    slot.materialsReady = false;
    slot.materialGrid = undefined;
    let deliverGrid: ((grid: IndexedMaterialGrid) => void) | undefined;
    const restoring = !!restore && gen.parallelWorlds?.length === 3 && !('dailySeed' in gen && gen.dailySeed);
    const earlyGrid = (freshLayout || restoring) && !daily && !!gen.worldCacheKey && !gen.isNGP && (gen.gameMode ?? 'normal') === 'normal' &&
      (gen.parallelWorlds?.length ?? 0) > 1 && useParallelPipeline();
    const streamGrid = freshLayout && earlyGrid;
    slot.earlyGrid = earlyGrid ? new Promise(resolve => { deliverGrid = resolve; }) : undefined;
    slot.token = token;
    slot.layers = gen.tileLayers;
    slot.biomes = gen.biomeData;
    slot.seed = gen.seed;
    slot.key = key;
    slot.handles.clear();
    const preparing = (slot.preparing = new Set<{ signal?: AbortSignal; workerOnly: boolean }>());
    const current = () => {
      if (slot.released || slot.token !== token)
        throw new DOMException("Obsolete terrain generation", "AbortError");
      // Preparation is shared, but its callers have independent lifetimes.
      // A cancelled map must not upload after an asset wait; one cancelled
      // caller must also not stop a sibling or signal-less early preparation.
      if (![...preparing].some((caller) => !caller.signal?.aborted))
        throw new DOMException("Terrain preparation cancelled", "AbortError");
    };
    slot.prepared = (async () => {
      const source = prepareTerrainPlane(gen, 0);
      const warming = workerOnly ? slot.workerWarm : warmSlot(slot, deps);
      // Linking the cold desktop shader can take several seconds on ANGLE.
      // Once a live context has supplied its texture limit, the worker can
      // build the exact CPU packet and serve rooms without waiting for GL.
      const prepareUpload = async () => {
        const prepared = await source;
        // The layout can arrive before the shader module. Wait for its
        // context check and any replacement adapter, not the entire link.
        const linking = await slot.openingLimit;
        if (!linking) await warming;
        current();
        if (!slot.direct) return;
        const limit = linking || slot.main.gl.getParameter(slot.main.gl.MAX_TEXTURE_SIZE);
        let upload: any;
        const early = restore?.limit === limit && restore?.worker === slot.worker
          ? await restore?.result : undefined;
        current();
        if (!slot.direct) return;
        if (slot.worker?.failed) slot.worker = undefined;
        slot.worker ??= new InstantTerrainWorkerClient();
        if (gen.worldCacheKey && (!freshLayout || early)) {
          const hit = early ?? await slot.worker.request("restore-upload", { token, limit, world: gen.worldCacheKey, seed: gen.seed });
          current();
          upload = hit.upload;
          if (upload) {
            // The restore worker has already validated these immutable samples.
            // Rooms can bind the same grid while the GPU receives its textures.
            // Dense or missing grids still join the completed renderer.
            const grid = upload.engine?.lattice;
            if (restoring && grid?.pairs) deliverGrid?.(grid);
            performance.mark?.("noitamap.world.restore.terrain");
          }
        }
        if (!upload) {
          // Generation already opened the main-thread game archive. Share its
          // small physics classification instead of reopening that archive in
          // the CPU preparation worker just to identify liquids.
          const { loadLiquidMaterialIds } = await liquidSurfaces();
          const liquidMaterialIds = [...await loadLiquidMaterialIds()];
          current();
          if (!slot.direct) return; // A late link failure switched to worker rendering.
          // Keep the fill chunk packet from the layout worker through this
          // second hop. The page keeps its independent, fully expanded world.
          const packedFills = streamGrid && prepared.packedFills?.entries.byteLength ? prepared.packedFills : undefined;
          const source = packedFills ? prepared.tileLayers.filter(layer => !layer.isFill) : prepared.tileLayers;
          const layers = source.map(serializeTileLayer);
          const transfer = layers.map(layer => layer.buffer).filter((value): value is ArrayBuffer => value !== null);
          if (packedFills) transfer.push(packedFills.entries.buffer as ArrayBuffer);
          slot.clippingToken = token;
          let received: IndexedMaterialGrid | undefined;
          const data = await slot.worker.request('prepare', { token, limit, generation: {
            seed: gen.seed, worldCacheKey: gen.worldCacheKey, isNGP: gen.isNGP, gameMode: gen.gameMode, tileLayers: layers,
            biomeData: prepared.biomeData, liquidMaterialIds, streamGrid, ...(packedFills && { packedFills }),
            parallelPlants: streamGrid ? pipelineBudget().helpers : (gen.parallelWorlds?.length ?? 0) > 1 &&
              typeof navigator !== 'undefined' && desktopInput(navigator) && navigator.hardwareConcurrency >= 8,
          } }, undefined, transfer, streamGrid ? lattice => {
            if (received || slot.token !== token || slot.released || !slot.prepared) return;
            // A new caller may join this exact preparation even after its
            // original caller aborts. Keep the transfer for the final upload.
            received = lattice;
            if (![...preparing].some(caller => !caller.signal?.aborted)) return;
            deliverGrid?.(lattice);
            performance.mark?.('noitamap.world.materials.ready');
          } : undefined);
          current();
          if (!data.upload) throw new Error('GPU terrain preparation returned no resource data');
          upload = data.upload;
          if (received) {
            upload.engine.lattice = received;
            upload.pairs = received.pairs;
          }
        }
        return upload;
      };
      const [prepared, packet] = await Promise.all([source, prepareUpload(), warming]);
      current();
      // A failed link may have selected the worker or a fallback context.
      // Only the original direct path can adopt the prepared packet.
      const upload = slot.direct ? packet : undefined;
      if (slot.direct) {
        slot.clippingToken = token;
        if (slot.bareMain) { slot.main = Object.assign(new deps.GLTerrainRenderer(), slot.main); slot.bareMain = false; }
      } else if (slot.worker) {
        const worker = slot.worker;
        const layers = prepared.tileLayers.map(serializeTileLayer);
        const transfer = layers
          .map((layer) => layer.buffer)
          .filter((buffer): buffer is ArrayBuffer => buffer !== null);
        try {
          const stats = await worker.request(
            "init",
            {
              token,
              generation: {
                seed: gen.seed,
                worldCacheKey: gen.worldCacheKey,
                isNGP: gen.isNGP,
                gameMode: gen.gameMode,
                tileLayers: layers,
                biomeData: prepared.biomeData,
              },
            },
            undefined,
            transfer,
          );
          current();
          return { backend: "worker", worker, ...stats };
        } catch (error) {
          // A superseded init must never retire the shared worker now preparing
          // a newer seed, nor create a main context after navigation disposed it.
          current();
          worker.dispose(error);
          slot.worker = undefined;
          slot.workerWarm = undefined;
          slot.warm = undefined;
          if (![...preparing].some(caller => !caller.workerOnly && !caller.signal?.aborted)) throw error;
          const [{ prewarmTerrainShader }] = await Promise.all([
            import("./terrain-shader-prewarm"),
            deps.initMaterialAtlas(),
          ]);
          current();
          slot.main ??= new deps.GLTerrainRenderer();
          await prewarmTerrainShader(slot.main);
          current();
          slot.warm = Promise.resolve();
          console.warn(
            "[Instant terrain] Worker initialization failed; using the main WebGL context:",
            error,
          );
        }
      }
      current();
      // Load only after archives/module inputs are available. Shader prewarm
      // intentionally does not import the archive-dependent resource builders.
      const { SharedInstantTerrainResources } =
        await sharedTerrain();
      current();
      slot.resources ??= new SharedInstantTerrainResources(slot.main);
      return scheduleTerrainWork(
        async () => {
          current();
          const started = performance.now();
          const ok = await slot.resources.ensureResources(
            prepared.tileLayers,
            prepared.biomeData,
            {
              isNGP: gen.isNGP,
              gameMode: gen.gameMode ?? "normal",
              seed: gen.seed,
              lut: { recolorMaterials: true, clearSpawnPixels: true },
              engineTerrain: true,
              generatorConfig: deps.GENERATOR_CONFIG,
              worldCacheKey: gen.worldCacheKey,
              upload,
              checkCurrent: current,
              uploadCheckpoint: (restore || freshLayout) && useParallelPipeline() ? createGenerationCheckpoint() : undefined,
            },
          );
          current();
          if (!ok || !slot.main.engineReady || slot.main.gl?.getError?.())
            throw new Error(
              slot.main.failed || "WebGL2 terrain resources unavailable",
            );
          if (slot.direct && plane === 0 && gen.worldCacheKey && !daily && !gen.isNGP &&
              gen.gameMode === 'normal' && gen.parallelWorlds?.length === 3 && useParallelPipeline()) {
            try {
              const gl = slot.main.gl;
              sessionStorage.setItem(previousTerrain, JSON.stringify([gen.worldCacheKey, gl.getParameter(gl.MAX_TEXTURE_SIZE), gen.seed]));
            } catch { /* Restore hints are optional. */ }
          }
          return {
            backend: slot.direct ? "main-gpu" : "main",
            direct: slot.direct,
            cpuWorker: slot.direct ? slot.worker : undefined,
            resources: slot.resources,
            renderer: slot.main,
            resourceMs: performance.now() - started,
            shaderWarmupMs: slot.main.shaderWarmupMs,
          };
        },
        fallbackSignal,
        () => 0,
      );
    })().catch((error) => {
      if (slot.token === token) {
        slot.prepared = undefined;
        slot.earlyGrid = slot.materialGrid = undefined;
        slot.handles.clear();
      }
      throw error;
    });
  }
  const preparing = slot.preparing!;
  const caller = { signal, workerOnly };
  preparing.add(caller);
  const token = slot.token;
  const current = () => {
    if (slot.released || slot.token !== token)
      throw new DOMException("Obsolete terrain generation", "AbortError");
  };
  let handle = slot.handles.get(plane);
  if (!handle) {
    handle = slot.prepared!.then((base) => {
      current();
      slot.materialsReady = true;
      let selectedPlane = plane;
      return {
        backend: base.backend,
        // All small plane tables are included in the one shared source build.
        resourceMs: plane === 0 ? base.resourceMs : 0,
        shaderWarmupMs: base.shaderWarmupMs,
        gl: base.renderer?.gl,
        get program() { return base.renderer?.program; },
        setPlane(value: VerticalPlane) {
          if (value !== -1 && value !== 0 && value !== 1)
            throw new Error("Invalid terrain plane");
          selectedPlane = value;
        },
        registerLiquidClipping(inputs: import('./terrain-viewport-compositor').TerrainViewportInputs) {
          current();
          base.liquidClipInputs = { ...inputs, owners: inputs.owners.map(({ width, owners }) => ({ width, owners })) };
        },
        render(view: any, renderSignal?: AbortSignal) {
          const drawPlane = selectedPlane;
          if (base.worker)
            return (async () => {
              current();
              renderSignal?.throwIfAborted();
              const result = await base.worker.request(
                "render",
                { token, plane: drawPlane, view },
                renderSignal,
              );
              if (slot.token !== token || slot.released) {
                result.bitmap.close();
                current();
              }
              return result.bitmap;
            })();
          current();
          renderSignal?.throwIfAborted();
          base.resources.setPlane(drawPlane);
          return base.resources.render(view);
        },
        async configureViewport(inputs: import('./terrain-viewport-compositor').TerrainViewportInputs) {
          current();
          const primed = clippingJobs.get(inputs);
          clippingJobs.delete(inputs);
          // TerrainOwnership also exposes an at() helper. Only its compact
          // typed arrays cross the worker boundary, never executable methods.
          inputs = { ...inputs, owners: inputs.owners.map(({ width, owners }) => ({ width, owners })) };
          base.liquidClipInputs = inputs;
          const bounds = viewportBounds(gen, deps);
          if (base.worker) {
            await base.worker.request('presentation', { token, inputs, bounds });
          } else {
            const { createTerrainViewportCompositor } = base.direct
              ? await viewportCompositor() : await import('./terrain-viewport-compositor');
            current();
            base.presentation?.dispose();
            base.presentation = createTerrainViewportCompositor(inputs);
          }
          if (base.direct) {
            const { createGPUViewportCompositor } = await viewportCompositor();
            current();
            const ready = primed?.token === token ? await primed.job : undefined;
            current();
            const { packed } = ready ?? await base.cpuWorker.clipData(token, inputs, bounds);
            current();
            const next = await createGPUViewportCompositor(base.renderer, inputs, bounds, fallbackSignal, packed,
              slot.viewportProgram ??= {});
            try { current(); } catch (error) { next.dispose(); throw error; }
            if (base.spill) next.invalidateMaterials(base.spill);
            base.gpuPresentation?.dispose(); base.gpuPresentation = next;
          }
          current();
        },
        async waitForViewport(signal: AbortSignal) {
          if (!base.direct) return;
          const { waitForTerrainGPU } = await gpuReady();
          current(); await waitForTerrainGPU(base.renderer.gl, signal); current();
        },
        get renderViewportSync() {
          return base.direct && base.gpuPresentation ? (plan: import('./terrain-viewport-compositor').TerrainViewportPlan) => {
            current(); return base.gpuPresentation.render(base.resources, plan);
          } : undefined;
        },
        get displayCache() {
          return base.direct && !base.renderer.contextLost ? base.gpuPresentation?.views : undefined;
        },
        cachedDisplayView(area: TerrainViewportPlan, maxScale: number) {
          current(); return base.gpuPresentation?.covering(area, maxScale);
        },
        presentViewport(plan: TerrainViewportPlan) {
          current(); return base.gpuPresentation.present(base.resources, plan);
        },
        readViewportBitmap(plan: TerrainViewportPlan, display?: TerrainViewportPlan) {
          current();
          // The shared shader's default canvas can be on screen. Sample the
          // weather query into the independent 2D compositor and restore the
          // displayed GPU texture in this task, before the browser presents.
          try { return createImageBitmap(base.presentation.render(base.resources, plan)); }
          finally { if (display) base.gpuPresentation.present(base.resources, display); }
        },
        async renderViewport(plan: TerrainViewportPlan, renderSignal?: AbortSignal) {
          current();
          renderSignal?.throwIfAborted();
          if (base.worker) {
            const { bitmap } = await base.worker.request('frame', { token, plan }, renderSignal);
            try { current(); renderSignal?.throwIfAborted(); return bitmap; }
            catch (error) { bitmap.close(); throw error; }
          }
          if (!base.presentation) throw new Error('Viewport masks are not ready');
          return base.presentation.render(base.resources, plan);
        },
        invalidate() {
          base.presentation?.dispose();
          base.gpuPresentation?.dispose();
          if (slot.token !== token) return;
          slot.token = ++nextToken;
          slot.prepared = undefined;
          slot.layers = slot.biomes = slot.materialGrid = slot.earlyGrid = undefined;
          slot.handles.clear();
          if (base.worker)
            void base.worker.request("invalidate", { token }).catch(() => {});
          else base.resources.invalidate(!!base.direct);
        },
      };
    });
    slot.handles.set(plane, handle);
  }
  try {
    const result = await handle;
    signal?.throwIfAborted();
    current();
    return result;
  } finally {
    preparing.delete(caller);
  }
}
