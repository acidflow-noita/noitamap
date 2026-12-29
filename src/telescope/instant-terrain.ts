import { waitForGenerationWork } from './generation-task';
import { materialPreview } from '../liquids/simulation/mode';
import { activeLabFloors, type LabFloor } from '../liquids/lab-floor';
import { canRestoreOpeningTerrain, openingKey, openingTerrain, recoverOpeningTerrain } from './opening-camera';
import { readTerrainView, saveTerrainView, takeSavedTerrainRegion } from './generated-view-cache';
import { visibleWorldSpan } from "./world-coverage";
import { createInstantClip } from "./instant-terrain-clip";
import { createInstantTerrainViewport } from "./instant-terrain-viewport";
export { createInstantClip } from "./instant-terrain-clip";
import type {
  GLTerrainDeps,
  GLTerrainGeneration,
} from "./gl-terrain-tile-source";
import {
  createPlaneOwnership,
  WORLD_HEIGHT,
  WORLD_TOP,
  type VerticalPlane,
} from "./terrain-policy";
import type { StaticTerrainMask } from "./static-terrain-mask";
import { scheduleTerrainWork, wakeTerrainWorkQueue } from "./terrain-work-queue";
import { setTerrainPlane } from "./instant-terrain-plane";
import { canSettleMaterials, prepareInstantTerrain, primeViewportClipping } from "./instant-terrain-backend";
import { smoothInstantTile } from "../osd-pixel-rendering";
import { InstantTerrainCache, copyTerrainContext } from "./instant-terrain-cache";
import { createInstantCoverage, INSTANT_COVERAGE_EXTRA_LEVELS } from "./instant-terrain-coverage";
import { RetainedTerrain, retainedTerrainIdentityAsync, type RetainedTerrainRegion, type RetainedTile } from './retained-terrain';
import { releaseTerrainImage, copyTerrainFrame } from './terrain-frame';
import { createInstantTerrainCooker } from './instant-terrain-cooker';
export { smoothInstantTile } from "../osd-pixel-rendering";

declare const OpenSeadragon: any;
export const INSTANT_TILE_SIZE = 256;
export const INSTANT_MAX_RENDER_SIZE = 512;
let nextId = 0;

// The live cache, viewport and coverage counters have getters that capture
// the renderer and generation. Console history must only keep their values.
function logFirstDraw(message: string, stats: object, firstFrameSource?: string): void {
  try {
    console.info?.(message, structuredClone(firstFrameSource ? { ...stats, firstFrameSource } : stats));
  } catch {
    // Unavailable diagnostics or a non-cloneable counter must not delay paint.
  }
}

export interface InstantRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  pw: number;
}
export interface InstantTile {
  level: number;
  x: number;
  y: number;
}

/** A coarse tile is shaded at its own display resolution. It never requests
 * full-resolution descendants, which made the old overview cost billions of pixels. */
export function instantTileView(
  region: InstantRegion,
  tile: InstantTile,
  center: number,
  mapWidth: number,
) {
  const maxLevel = Math.ceil(Math.log2(Math.max(region.width, region.height)));
  if (
    ![tile.level, tile.x, tile.y].every(Number.isInteger) ||
    tile.level < 0 ||
    tile.level > maxLevel ||
    tile.x < 0 ||
    tile.y < 0
  )
    return null;
  const scale = 2 ** (maxLevel - tile.level);
  const width = Math.min(
    INSTANT_TILE_SIZE,
    Math.ceil(region.width / scale) - tile.x * INSTANT_TILE_SIZE,
  );
  const height = Math.min(
    INSTANT_TILE_SIZE,
    Math.ceil(region.height / scale) - tile.y * INSTANT_TILE_SIZE,
  );
  if (width <= 0 || height <= 0) return null;
  const x = region.x + tile.x * INSTANT_TILE_SIZE * scale;
  const y = region.y + tile.y * INSTANT_TILE_SIZE * scale;
  return {
    x,
    y,
    scale,
    width,
    height,
    camX: x + (width * scale) / 2 + center * 512 - region.pw * mapWidth * 512,
    camY: y + (height * scale) / 2 + 14 * 512,
    camZ: 1 / scale,
    pw: region.pw,
    pwVertical: 0,
    edgeNoise: true,
    materialTextures: true,
    engineTerrain: true,
  };
}

/** A reduced map pixel represents an area, not one arbitrary world pixel.
 * Bound sampling to one 512px draw; never recurse to native-resolution tiles. */
export function instantSampleView(view: NonNullable<ReturnType<typeof instantTileView>>) {
  const factor = Math.min(view.scale, 4,
    2 ** Math.floor(Math.log2(INSTANT_MAX_RENDER_SIZE / Math.max(view.width, view.height))));
  return { ...view, width: view.width * factor, height: view.height * factor,
    scale: view.scale / factor, camZ: view.camZ * factor, sampleFactor: factor };
}

/** Repeated exact 2:1 reductions integrate all samples instead of selecting
 * four texels from a larger reduction. Canvas performs the premultiplied-alpha
 * filtering, preserving thin terrain and partially covered cave boundaries. */
export function reduceInstantTile(image: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D {
  let source = image;
  while (source.width > width || source.height > height) {
    const reduced = document.createElement('canvas');
    reduced.width = Math.max(width, source.width / 2);
    reduced.height = Math.max(height, source.height / 2);
    const context = reduced.getContext('2d')!;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'low';
    context.drawImage(source, 0, 0, source.width, source.height, 0, 0, reduced.width, reduced.height);
    source.width = source.height = 0;
    source = reduced;
  }
  return source.getContext('2d')!;
}

export function createInstantTileSource(options: {
  region: InstantRegion;
  deps: GLTerrainDeps;
  gen: GLTerrainGeneration;
  renderer?: any;
  getRenderer?: () => Promise<any>;
  /** The direct viewport has already installed ownership/scene masks in the worker. */
  workerClipping?: boolean;
  plane?: VerticalPlane;
  clip: Omit<ReturnType<typeof createInstantClip>, 'hasTerrain'> & Partial<Pick<ReturnType<typeof createInstantClip>, 'hasTerrain'>>;
  signal: AbortSignal;
  onFailure: (error: unknown) => void;
  focus?: () => { x: number; y: number };
  priority?: (view: NonNullable<ReturnType<typeof instantTileView>>) => number;
  cache?: InstantTerrainCache;
  retention?: RetainedTerrainRegion;
  onRetainedTiles?: (tiles: RetainedTile[]) => void;
  onTile?: (pixels: number, milliseconds: number) => void;
}) {
  const { region, signal } = options;
  const id = ++nextId;
  // Standalone callers have no scene-mask identity. Keep their retention local
  // rather than persisting a session counter that collides after a page reload.
  const ownedRetention = options.retention ? undefined : new RetainedTerrain({
    read: async () => undefined,
    write: async () => { throw new Error('Session-only terrain retention'); },
  });
  const retention = options.retention ?? ownedRetention!.region(`session-${id}`, region.width, region.height);
  const source = new OpenSeadragon.TileSource({
    width: region.width,
    height: region.height,
    tileSize: INSTANT_TILE_SIZE,
    minLevel: retention.minLevel,
    maxLevel: Math.ceil(Math.log2(Math.max(region.width, region.height))),
  });
  const cache = options.cache ?? new InstantTerrainCache();
  const overviewLevel = typeof source.getClosestLevel === 'function'
    ? source.getClosestLevel() : Math.min(source.maxLevel, Math.log2(INSTANT_TILE_SIZE));
  const coverageMaxLevel = Math.min(source.maxLevel, overviewLevel + INSTANT_COVERAGE_EXTRA_LEVELS);
  type TileWork = {
    controller: AbortController;
    subscribers: number;
    foregroundSubscribers: number;
    completed: boolean;
    background: boolean;
    context?: CanvasRenderingContext2D;
    promise: Promise<CanvasRenderingContext2D>;
  };
  const pending = new Map<string, TileWork>();
  const preparedNativeTiles = new Set<string>();
  const unsubscribe = retention.subscribe(tiles => options.onRetainedTiles?.(tiles));
  signal.addEventListener('abort', () => {
    for (const work of pending.values()) work.controller.abort();
    pending.clear();
    preparedNativeTiles.clear();
    if (!options.cache) cache.clear();
    unsubscribe();
    ownedRetention?.dispose();
  }, { once: true });
  source.__instantTerrain = true;
  Object.defineProperty(source, 'isDisposed', { get: () => signal.aborted });
  source.instantRegion = region;
  source.applyRetainedTerrain = (tile: InstantTile, context: CanvasRenderingContext2D) => retention.apply(tile, context);
  Object.defineProperty(source, 'retainedRevision', { get: () => retention.revision });
  Object.defineProperty(source, 'retainedTerrainStats', { get: () => retention.owner.stats });
  Object.defineProperty(source, 'instantCacheStats', { get: () => cache.stats });
  source.getTileUrl = (level: number, x: number, y: number) =>
    `instant-terrain://${id}/${level}/${x}/${y}`;
  source.hasCachedTile = (tile: InstantTile) =>
    cache.has(source.getTileUrl(tile.level, tile.x, tile.y)) || retention.hasComplete(tile);
  source.hasTransparency = () => true;
  const subscribeWork = (work: TileWork, foreground = false) => {
    work.subscribers++;
    if (foreground) work.foregroundSubscribers++;
    wakeTerrainWorkQueue();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (foreground) work.foregroundSubscribers--;
      wakeTerrainWorkQueue();
      if (--work.subscribers !== 0) return;
      if (!work.completed) work.controller.abort();
      else if (work.context) work.context.canvas.width = work.context.canvas.height = 0;
    };
  };
  const render = (tile: InstantTile, view: NonNullable<ReturnType<typeof instantTileView>>, key: string, background = false) => {
    const controller = new AbortController();
    const work: TileWork = { controller, subscribers: 0, foregroundSubscribers: 0, completed: false, background, promise: null! };
    const isBackground = () => work.foregroundSubscribers === 0;
    const sampled = instantSampleView(view);
    const priority = () => {
      if (options.priority) return options.priority(view);
      const focus = options.focus?.();
      return focus ? Math.hypot(
        view.x + (view.width * view.scale) / 2 - focus.x,
        view.y + (view.height * view.scale) / 2 - focus.y,
      ) : 0;
    };
    work.promise = Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted();
        // Disk batches can be interrupted between a native leaf and its
        // ancestors. Replay saved native pixels to repair the whole pyramid;
        // a saved parent alone is not proof its native children survived.
        // A cold miss needs no temporary 512px canvas or PNG decode.
        const hasNative = background && await retention.contains({ level: source.maxLevel,
          x: (sampled.x - region.x) / INSTANT_TILE_SIZE,
          y: (sampled.y - region.y) / INSTANT_TILE_SIZE });
        const native = hasNative
          ? await retention.native(sampled.x - region.x, sampled.y - region.y, sampled.width, sampled.height)
          : undefined;
        const retained = !background ? await retention.complete(tile) : undefined;
        controller.signal.throwIfAborted();
        if (native) return { native };
        if (retained) return { retained };
        // Static-map ownership is an exact empty terrain result. A background
        // sweep need not shade pixels that clipping would remove completely.
        if (work.background && options.clip.hasTerrain?.(sampled) === false) return { empty: true };
        return { renderer: await (options.getRenderer?.() ?? options.renderer) };
      })
      .then(async ({ renderer, retained, native, empty }) => {
        if (retained) {
          if (!isBackground())
            cache.set(key, retained, tile.level >= overviewLevel && tile.level <= coverageMaxLevel);
          return retained;
        }
        // Persistence pressure applies only to new native samples. An overview
        // needs no retained allocation and must remain drawable while those
        // samples are being saved. Storage waits never occupy a GPU queue slot.
        if (sampled.scale === 1) await retention.owner.capacity();
        controller.signal.throwIfAborted();
        const started = performance.now();
        if (empty) {
          await retention.captureEmpty(sampled.x - region.x, sampled.y - region.y, sampled.width, sampled.height);
          controller.signal.throwIfAborted();
          // A foreground subscriber can join this background job. Give it an
          // ordinary display-sized blank tile without allocating a native raster.
          const canvas = document.createElement("canvas");
          canvas.width = view.width;
          canvas.height = view.height;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Terrain tile canvas unavailable");
          if (!isBackground()) cache.set(key, context, tile.level >= overviewLevel && tile.level <= coverageMaxLevel);
          return context;
        }
        const captured = native ?? await scheduleTerrainWork(() => {
          if (options.plane !== undefined) setTerrainPlane(renderer, options.plane);
          const workerClipping = options.workerClipping && renderer.backend === 'worker'
            && typeof renderer.renderViewport === 'function';
          const capture = (rendered: any) => {
            try {
              controller.signal.throwIfAborted();
              if (!rendered) throw new Error(renderer.failed || "GPU terrain context lost");
              const error = renderer.gl?.getError?.();
              if (error) throw new Error(`GPU terrain draw failed: 0x${error.toString(16)}`);
              const canvas = document.createElement("canvas");
              canvas.width = sampled.width; canvas.height = sampled.height;
              const ctx = canvas.getContext("2d");
              if (!ctx) throw new Error("Terrain tile canvas unavailable");
              // Copy the main-context canvas before another draw can resize it.
              // Worker bitmaps can be released as soon as this copy is owned.
              if (workerClipping) ctx.drawImage(rendered, 0, 0);
              else options.clip.draw(ctx, rendered, sampled);
              return ctx;
            } finally { rendered?.close?.(); }
          };
          // Native cooking uses the same worker-owned masks as the foreground.
          // Expanding an entire scene mask again on the UI thread can turn a
          // small background tile into a long, blocking CPU task.
          const rendered = workerClipping
            ? renderer.renderViewport({ x: sampled.x, y: sampled.y,
                width: sampled.width * sampled.scale, height: sampled.height * sampled.scale,
                scale: sampled.scale, pixelWidth: sampled.width, pixelHeight: sampled.height }, controller.signal)
            : renderer.render(sampled, controller.signal);
          return typeof rendered?.then === 'function' ? rendered.then(capture) : capture(rendered);
        }, controller.signal, priority, {
          background: isBackground,
          nativeDetail: tile.level === source.maxLevel && !isBackground(),
        });
        try {
          if (sampled.scale === 1)
            await retention.capture(sampled.x - region.x, sampled.y - region.y, captured);
          controller.signal.throwIfAborted();
          if (!native) options.onTile?.(sampled.width * sampled.height, performance.now() - started);
          const result = reduceInstantTile(captured.canvas, view.width, view.height);
          // The cache owns a separate copy: OSD destroys its canvas on eviction.
          // Background work publishes through retention, preserving the active
          // display cache. Its result still has the ordinary tile dimensions
          // in case a foreground subscriber joins during completion.
          if (!isBackground())
            cache.set(key, result, tile.level >= overviewLevel && tile.level <= coverageMaxLevel);
          return result;
        } catch (error) {
          captured.canvas.width = captured.canvas.height = 0;
          throw error;
        }
      })
      .then(context => {
        work.context = context;
        return context;
      }).finally(() => {
        work.completed = true;
        if (pending.get(key) === work) pending.delete(key);
        if (!work.subscribers && work.context)
          work.context.canvas.width = work.context.canvas.height = 0;
      });
    pending.set(key, work);
    return work;
  };
  source.prepareNativeTile = async (x: number, y: number): Promise<void> => {
    signal.throwIfAborted();
    // One 512px native draw also supplies its exact 256px parent, which can
    // share pending work with an ordinary OSD request at the same level.
    const tile = { level: Math.max(0, source.maxLevel - 1), x, y };
    const view = instantTileView(region, tile,
      options.deps.getWorldCenter(options.gen.isNGP, options.gen.gameMode),
      options.deps.getWorldSize(options.gen.isNGP, options.gen.gameMode));
    if (!view) throw new Error('Invalid background terrain tile');
    const resident = () => {
      if (!retention.hasComplete(tile)) return false;
      const sampled = instantSampleView(view);
      for (let dy = 0; dy < sampled.height; dy += INSTANT_TILE_SIZE)
        for (let dx = 0; dx < sampled.width; dx += INSTANT_TILE_SIZE)
          if (!retention.hasComplete({ level: source.maxLevel,
            x: (sampled.x - region.x + dx) / INSTANT_TILE_SIZE,
            y: (sampled.y - region.y + dy) / INSTANT_TILE_SIZE })) return false;
      return true;
    };
    // Resident captures have already published all ancestor reductions. Disk
    // replay below also repairs missing ancestors after an interrupted write.
    const key = source.getTileUrl(tile.level, x, y);
    if (preparedNativeTiles.has(key) && resident()) return;
    const sampled = instantSampleView(view);
    if (await retention.containsPyramid(sampled.x - region.x, sampled.y - region.y,
      sampled.width, sampled.height, signal)) {
      preparedNativeTiles.add(key);
      return;
    }
    signal.throwIfAborted();
    // A foreground request may have started while the coverage read was pending.
    let existing = pending.get(key);
    while (existing && !existing.background && !existing.controller.signal.aborted) {
      const release = subscribeWork(existing);
      try { await existing.promise; }
      finally { release(); }
      signal.throwIfAborted();
      if (preparedNativeTiles.has(key) && resident()) return;
      existing = pending.get(key);
    }
    const work = existing && !existing.controller.signal.aborted
      ? existing : render(tile, view, key, true);
    const release = subscribeWork(work);
    try {
      await work.promise;
      signal.throwIfAborted();
      preparedNativeTiles.add(key);
    }
    finally { release(); }
  };
  source.downloadTileStart = (context: any) => {
    // OSD may retry the same ImageJob after a timeout. Retire its earlier
    // subscriber and retain the original loader callback, not an older wrapper.
    const previous = context.userData;
    previous?.abort?.();
    const loaderCallback = previous?.loaderCallback ?? context.callback;
    let settled = false;
    let release = () => {};
    const cleanupAbort = () => {
      settled = true;
      release();
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (settled) return;
      cleanupAbort();
      context.fail("Terrain request cancelled");
    };
    // ImageJob.abort() invokes downloadTileAbort and then fails its own job.
    // Only seed-lifetime cancellation must settle the loader here.
    context.userData = { abort: cleanupAbort, loaderCallback };
    if (typeof loaderCallback === 'function') {
      let delivered = false;
      context.callback = (...args: any[]) => {
        if (delivered) return;
        delivered = true;
        // Timeouts originate inside ImageJob, bypassing downloadTileAbort.
        // Release their work immediately and ignore late render completion.
        cleanupAbort();
        loaderCallback.apply(context, args);
      };
    }
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
    const view = instantTileView(
      region,
      context.tile,
      options.deps.getWorldCenter(options.gen.isNGP, options.gen.gameMode),
      options.deps.getWorldSize(options.gen.isNGP, options.gen.gameMode),
    );
    if (!view) {
      cancel();
      return;
    }
    const key = source.getTileUrl(context.tile.level, context.tile.x, context.tile.y);
    let hit: CanvasRenderingContext2D | undefined;
    try { hit = cache.get(key); }
    catch (error) {
      settled = true;
      signal.removeEventListener('abort', cancel);
      context.fail(String(error));
      options.onFailure(error);
      return;
    }
    let result: Promise<CanvasRenderingContext2D>;
    if (hit) result = Promise.resolve(hit);
    else {
      const existing = pending.get(key);
      const work = existing && !existing.controller.signal.aborted
        ? existing : render(context.tile, view, key);
      release = subscribeWork(work, true);
      // Every consumer gets independently owned pixels, including simultaneous
      // overview/detail requests. Cancelling one does not cancel the others.
      result = work.promise.then(ctx => settled ? ctx : copyTerrainContext(ctx));
    }
    void result
      .then(async (ctx) => {
        if (settled) return;
        const revision = await retention.apply(context.tile, ctx);
        if (settled) return;
        context.tile.__retainedInitialRevision = revision;
        settled = true;
        context.finish(ctx, null, "context2d");
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        context.fail(String(error));
        // Early preparation can replace the GPU resources while the previous
        // seed's cached tiles are still visible. Supersession is cancellation,
        // not a GPU failure that should rebuild the old seed approximately.
        if (!signal.aborted && error?.name !== 'AbortError')
          options.onFailure(error);
      })
      .finally(() => {
        release();
        signal.removeEventListener("abort", cancel);
      });
  };
  source.downloadTileAbort = (context: any) => context.userData?.abort();
  return source;
}

let active: (() => void) | null = null;
export function clearInstantTerrain() {
  active?.();
  active = null;
}

/** OSD copies and atomically swaps the working cache for this awaited event.
 * Never mutate a drawer-owned context or make a pixel-generation request here. */
export async function applyRetainedTerrainEvent(event: any): Promise<void> {
  const source = event.tiledImage?.source;
  if (!source?.__instantTerrain || !source.applyRetainedTerrain || event.outdated?.()) return;
  const initial = event.tile.__retainedInitialRevision;
  delete event.tile.__retainedInitialRevision;
  if (initial !== undefined && initial === source.retainedRevision) return;
  const context = await event.getData('context2d');
  if (event.outdated?.()) return;
  await source.applyRetainedTerrain(event.tile, context);
}

let retainedInvalidationStamp = 0;
const retainedRefreshes = new WeakMap<object, {
  keys: Set<string>;
  running: boolean;
  timer?: ReturnType<typeof setTimeout>;
}>();
export function refreshRetainedTerrain(viewer: any, item: any, changed: RetainedTile[]) {
  if (item.source?.isDisposed) return;
  let state = retainedRefreshes.get(item);
  if (!state) {
    state = { keys: new Set(), running: false };
    retainedRefreshes.set(item, state);
  }
  for (const tile of changed) state.keys.add(`${tile.level}/${tile.x}/${tile.y}`);
  if (!state.keys.size || state.running || state.timer !== undefined) return;
  const pending = state;
  pending.timer = setTimeout(async () => {
    pending.timer = undefined;
    const keys = new Set(pending.keys);
    pending.keys.clear();
    if (item.source?.isDisposed) return;
    pending.running = true;
    try {
      // Wake admission at rest as well: a sibling capture or disk merge can
      // turn a queued cold request into a retained RAM hit.
      viewer.raiseEvent?.('terrain-cache-ready');
      const tiles = (viewer.tileCache?.getLoadedTilesFor(item) ?? []).filter((t: any) =>
        t.loaded && keys.has(`${t.level}/${t.x}/${t.y}`));
      if (tiles.length) {
        retainedInvalidationStamp = Math.max(Date.now(), retainedInvalidationStamp + 1);
        await viewer.world.requestTileInvalidateEvent(tiles, retainedInvalidationStamp, false);
        if (!item.source?.isDisposed) viewer.forceRedraw?.();
      }
    } catch (error) {
      if (!item.source?.isDisposed) console.warn('[Terrain] Retained tile refresh failed', error);
    } finally {
      pending.running = false;
      // Keep notifications that arrived while OSD copied/swapped the previous
      // cache. In particular, another update of the same tile must run again.
      refreshRetainedTerrain(viewer, item, []);
    }
  }, 16);
}

/** Rank work against the latest camera destination each time a queue slot
 * opens. Old detail requests remain cheap queued metadata, not worker backlog. */
export function instantTilePriority(
  view: NonNullable<ReturnType<typeof instantTileView>>,
  region: InstantRegion,
  viewport: any,
): number {
  return priorityAtCamera(view, region, priorityCamera(viewport));
}

function priorityCamera(viewport: any) {
  const density = (typeof OpenSeadragon !== 'undefined' && OpenSeadragon.pixelDensityRatio)
    || globalThis.devicePixelRatio || 1;
  return { bounds: viewport.getBounds?.(false), center: viewport.getCenter(false),
    screenPixels: (viewport.getContainerSize?.().x ?? 1024) * density };
}

function priorityAtCamera(view: NonNullable<ReturnType<typeof instantTileView>>,
  region: InstantRegion, { bounds, center, screenPixels }: ReturnType<typeof priorityCamera>): number {
  const width = view.width * view.scale, height = view.height * view.scale;
  const distance = Math.hypot(view.x + width / 2 - center.x, view.y + height / 2 - center.y);
  if (!bounds || !Number.isFinite(bounds.width) || bounds.width <= 0) return distance;
  const visible = view.x < bounds.x + bounds.width && view.x + width > bounds.x
    && view.y < bounds.y + bounds.height && view.y + height > bounds.y;
  const overview = width >= region.width && height >= region.height;
  if (overview) return (visible ? -1e9 : 1e9) + distance;
  const ratio = view.scale * screenPixels / bounds.width;
  const levelDistance = Number.isFinite(ratio) && ratio > 0 ? Math.abs(Math.log2(ratio)) : 0;
  return (visible ? 0 : 2e9) + levelDistance * 1e6 + distance;
}

/** Build the three ownership tables and send the cutouts as soon as the
 * placements are known. Attaching OSD layers does not affect these inputs. */
export function prepareViewportInputs(gen: GLTerrainGeneration, deps: GLTerrainDeps, masks: StaticTerrainMask[],
  clippingVariant: string | undefined, signal?: AbortSignal) {
  const width = deps.getWorldSize(gen.isNGP, gen.gameMode);
  const owners = ([-1, 0, 1] as const).map(plane => {
    const pixels = plane < 0 ? gen.biomeData.heavenPixels : plane > 0 ? gen.biomeData.hellPixels : gen.biomeData.pixels;
    const { owners } = createPlaneOwnership(gen.tileLayers, gen.biomeData.pixels, pixels ?? gen.biomeData.pixels,
      deps.GENERATOR_CONFIG, width, gen.biomeData.ngPlusWallCells, plane);
    return { width, owners };
  });
  const inputs: import('./terrain-viewport-compositor').TerrainViewportInputs = {
    owners, masks, worldCacheKey: clippingVariant ? gen.worldCacheKey : undefined, clippingVariant,
    center: deps.getWorldCenter(gen.isNGP, gen.gameMode) };
  if (signal && gen.worldCacheKey) primeViewportClipping(gen, deps, inputs, signal);
  return inputs;
}

/** OSD retains camera transforms, layer ordering, tile caching and screenshots.
 * The viewport renderer reuses completed world pixels as the camera moves. */
export async function addInstantTerrain(
  viewer: any,
  gen: GLTerrainGeneration & { parallelWorlds?: number[] },
  deps: GLTerrainDeps,
  sceneMasks: StaticTerrainMask[] | (() => Promise<StaticTerrainMask[]>),
  isCurrent: () => boolean,
  onItem: (item: any) => void,
  firstPaint: () => void,
  fallback: (error: unknown) => void,
  generationStartedAt = performance.now(),
  presentationReady: Promise<void> = Promise.resolve(),
  onDispose?: () => void,
  restoreTerrain = false,
  generationKey?: string,
  clippingVariant?: string,
  earlyInputs?: Promise<ReturnType<typeof prepareViewportInputs> | undefined>,
  prepareMaterials?: (available: Promise<boolean>, signal: AbortSignal) => Promise<unknown>,
  labFloors?: readonly LabFloor[],
): Promise<boolean> {
  clearInstantTerrain();
  // Comparison frames must never replace a player's saved camera image.
  if (materialPreview) generationKey = undefined;
  const lifetime = new AbortController();
  const cache = new InstantTerrainCache();
  const retained = new RetainedTerrain();
  const items: any[] = [];
  const sources = new Set<any>();
  const regions: InstantRegion[] = [];
  let viewport: ReturnType<typeof createInstantTerrainViewport> | undefined;
  let clip: ReturnType<typeof createInstantClip> | null = null;
  let failed = false,
    painted = false;
  const stats = {
    liveRendererReady: false,
    backend: "pending",
    shaderWarmupMs: null as number | null,
    resourceMs: 0,
    planes: 0,
    tiles: 0,
    shadedPixels: 0,
    tileMs: 0,
    firstDrawMs: 0,
  };
  const planeResources = new Map<VerticalPlane, Promise<any>>();
  const ownedRenderers = new Set<any>();
  const start = performance.now();
  const osd = viewer.viewer || viewer;
  const coverage = createInstantCoverage(osd, lifetime.signal);
  let cookCamera: ReturnType<typeof priorityCamera>;
  const cooker = createInstantTerrainCooker({
    startedAt: generationStartedAt,
    seed: gen.seed,
    signal: lifetime.signal,
    persistent: () => retained.stats.persistent,
    flush: () => retained.flush(),
    foregroundBusy: () => !!viewport && (viewport.isBusy() || !!osd.isAnimating?.()),
    viewKey: () => {
      cookCamera = priorityCamera(osd.viewport);
      const { bounds: b, center: c } = cookCamera;
      // Avoid sorting the entire remaining map for sub-chunk camera changes.
      return [c.x, c.y, b?.width ?? 0, b?.height ?? 0].map(n => Math.floor(n / 512)).join('/');
    },
    priority: (source: any, x, y) => {
      const view = instantTileView(source.instantRegion,
        { level: Math.max(0, source.maxLevel - 1), x, y }, 0, width);
      return view ? priorityAtCamera(view, source.instantRegion, cookCamera) : Infinity;
    },
    // A background failure must not remove already usable terrain layers.
    onFailure: error => console.warn('[Instant terrain] Background detail unavailable:', error),
  });
  Object.defineProperty(stats, 'cache', { enumerable: true, get: () => cache.stats });
  Object.assign(stats, { coverage: coverage.stats, cooking: cooker.stats });
  const width = deps.getWorldSize(gen.isNGP, gen.gameMode);
  const onDraw = (event: any) => {
    if (painted || !sources.has(event.tiledImage?.source) || !isCurrent())
      return;
    painted = true;
    stats.firstDrawMs = performance.now() - start;
    osd.removeHandler("tile-drawn", onDraw);
    firstPaint();
    coverage.start();
    cooker.start();
    logFirstDraw("[Instant terrain] First tile drawn", stats);
  };
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    onDispose?.();
    cache.clear();
    retained.dispose();
    clip?.dispose();
    osd.removeHandler("tile-drawn", onDraw);
    osd.removeHandler("tile-drawing", smoothInstantTile);
    osd.removeHandler('tile-invalidated', applyRetainedTerrainEvent);
    osd.removeHandler('before-destroy', dispose);
    for (const renderer of ownedRenderers) renderer.invalidate();
  };
  active = dispose;
  osd.addHandler('before-destroy', dispose);
  const fail = (error: unknown) => {
    if (failed || lifetime.signal.aborted || !isCurrent()) return;
    failed = true;
    dispose();
    for (const item of items) osd.world.removeItem(item);
    fallback(error);
  };
  const getRenderer = (plane: VerticalPlane): Promise<any> => {
    const existing = planeResources.get(plane);
    if (existing) return existing;
    const pending = (async () => {
      const renderer = await prepareInstantTerrain(gen, deps, plane, lifetime.signal);
      if (lifetime.signal.aborted || !isCurrent()) {
        renderer.invalidate();
        throw new DOMException("Obsolete terrain generation", "AbortError");
      }
      ownedRenderers.add(renderer);
      lifetime.signal.throwIfAborted();
      stats.resourceMs += renderer.resourceMs ?? 0;
      stats.backend = renderer.backend ?? "main";
      stats.shaderWarmupMs = Math.max(stats.shaderWarmupMs ?? 0, renderer.shaderWarmupMs ?? 0);
      stats.planes++;
      return renderer;
    })().catch(error => {
      // Lazy plane preparation belongs to the generation, not an individual
      // ImageJob: every waiting tile may already have timed out or cancelled.
      // Main-plane failure still uses the initial false-return fallback below.
      if (plane !== 0 && error?.name !== 'AbortError') fail(error);
      throw error;
    });
    planeResources.set(plane, pending);
    return pending;
  };
  try {
    const canvasViewport = osd.drawer?.getType?.() === 'canvas' && typeof osd.drawer._drawTiles === 'function';
    // A saved camera has already been shaded and clipped. Its original terrain
    // layer needs neither the driver's shader nor the world's cutout masks.
    const restoreViewport = canvasViewport && restoreTerrain && !!generationKey;
    const workerViewport = canvasViewport && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
    let retentionIdentity: string | undefined;
    if (!canvasViewport) {
      if (typeof sceneMasks === 'function') sceneMasks = await sceneMasks();
      retentionIdentity = await retainedTerrainIdentityAsync(gen, sceneMasks, lifetime.signal);
      lifetime.signal.throwIfAborted();
    }
    async function loadInputs() {
      const prepared = earlyInputs && await earlyInputs;
      const masks = prepared?.masks ?? (typeof sceneMasks === 'function' ? await sceneMasks() : sceneMasks);
      lifetime.signal.throwIfAborted();
      if (!isCurrent()) throw new DOMException("Obsolete terrain generation", "AbortError");
      const inputs = prepared ?? prepareViewportInputs(gen, deps, masks, clippingVariant, workerViewport ? lifetime.signal : undefined);
      clip = createInstantClip(inputs.owners, masks);
      return inputs;
    }
    let inputsReady: ReturnType<typeof loadInputs> | undefined;
    const getInputs = () => inputsReady ??= loadInputs();
    let mainRenderer = restoreViewport || workerViewport ? undefined : (await Promise.all([getRenderer(0), getInputs()]))[0];
    lifetime.signal.throwIfAborted();
    const direct = restoreViewport || workerViewport || (canvasViewport && typeof mainRenderer.configureViewport === 'function');
    if (!direct && retentionIdentity === undefined)
      retentionIdentity = await retainedTerrainIdentityAsync(gen, (await getInputs()).masks, lifetime.signal);
    let configuring: Promise<any> | undefined;
    const upload = () => Promise.all([getRenderer(0), getInputs()]).then(([renderer, inputs]) => {
      lifetime.signal.throwIfAborted();
      // The cached ownership grid is also used without settling. Pass the
      // extra strips separately to the live compositor and its ID reader.
      if (labFloors?.length && prepareMaterials && canSettleMaterials(gen.seed))
        inputs.labFloors = activeLabFloors(labFloors, inputs.owners[1].owners, inputs.masks);
      renderer.registerLiquidClipping?.(inputs);
      return { renderer, inputs };
    });
    // Query once the native grid and cutouts exist. CPU work and GPU clipping
    // can overlap, but a live display may only submit the settled first view.
    const early = workerViewport && prepareMaterials ? upload() : undefined;
    const opening = early && prepareMaterials?.(early.then(() => canSettleMaterials(gen.seed), () => false), lifetime.signal);
    const readyRenderer = () => configuring ??= (early ?? upload()).then(async ({ renderer, inputs }) => {
      if (direct) await Promise.all([renderer.configureViewport(inputs), opening]);
      lifetime.signal.throwIfAborted();
      mainRenderer = renderer;
      stats.liveRendererReady = true;
      if (restoreViewport) {
        performance.mark?.('noitamap.terrain.live-ready');
        osd.forceRedraw?.();
        if (painted) console.info('[Instant terrain] Live renderer ready', {
          backend: stats.backend, shaderWarmupMs: stats.shaderWarmupMs, sinceRequestMs: Math.round(performance.now() - generationStartedAt),
        });
      }
      return renderer;
    });
    // Install the camera layer immediately. Scene installation can proceed
    // while the worker uploads the seed and configures its clipping masks.
    // renderFrame still awaits the complete renderer and authored artwork.
    if (workerViewport) void readyRenderer().catch(fail);
    else if (!restoreViewport) await readyRenderer();
    if (!isCurrent() || lifetime.signal.aborted)
      throw new DOMException('Obsolete terrain generation', 'AbortError');
    osd.addHandler("tile-drawn", onDraw);
    osd.addHandler("tile-drawing", smoothInstantTile);
    osd.addHandler('tile-invalidated', applyRetainedTerrainEvent);
    for (const plane of [0, -1, 1] as VerticalPlane[])
      for (const pw of [...(gen.parallelWorlds ?? [0, -1, 1])].sort(
        (a, b) => Math.abs(a) - Math.abs(b),
      )) {
        const span = visibleWorldSpan(pw, width * 512, gen.gameMode, gen.isNGP);
        if (!span.width) continue;
        const region = {
          x: span.minX,
          y: WORLD_TOP + plane * WORLD_HEIGHT,
          width: span.width,
          height: WORLD_HEIGHT,
          pw,
        };
        regions.push(region);
        if (direct) continue;
        let regionItem: any;
        const retention = retained.region(`${retentionIdentity}/${plane}/${pw}/${region.x},${region.y},${region.width},${region.height}`,
          region.width, region.height);
        const source = createInstantTileSource({
          region,
          deps,
          gen,
          getRenderer: () => getRenderer(plane),
          plane,
          clip: clip!,
          cache,
          retention,
          onRetainedTiles: tiles => {
            if (regionItem && !lifetime.signal.aborted) refreshRetainedTerrain(osd, regionItem, tiles);
          },
          signal: lifetime.signal,
          onFailure: fail,
          focus: () => osd.viewport.getCenter(true),
          priority: view => instantTilePriority(view, region, osd.viewport),
          onTile(pixels, ms) {
            stats.tiles++;
            stats.shadedPixels += pixels;
            stats.tileMs += ms;
          },
        });
        source.instantStats = stats;
        sources.add(source);
        cooker.add(source);
        viewer.addTiledImage({
          tileSource: source,
          x: region.x,
          y: region.y,
          width: region.width,
          blendTime: 0,
          success({ item }: any) {
            if (!isCurrent() || lifetime.signal.aborted) {
              osd.world.removeItem(item);
              return;
            }
            regionItem = item;
            items.push(item);
            coverage.add(item);
            onItem(item);
          },
          error: fail,
        });
      }
    if (direct) {
      const minX = Math.min(...regions.map(region => region.x));
      const maxX = Math.max(...regions.map(region => region.x + region.width));
      const bounds = { x: minX, y: WORLD_TOP - WORLD_HEIGHT, width: maxX - minX, height: 3 * WORLD_HEIGHT };

      let emptyViewReported = false, checkingEmptyView = false;
      let savedFrame: CanvasImageSource | undefined;
      const openingWorld = restoreViewport && workerViewport && canRestoreOpeningTerrain() ? gen.worldCacheKey : undefined;
      viewport = createInstantTerrainViewport({
        saveRestingFrame: generationKey ? (plan, image) => saveTerrainView(generationKey, plan, image) : undefined,
        isSavedFrame: image => image === savedFrame,
        openingFrame: openingWorld ? async () => {
          await waitForGenerationWork(presentationReady, lifetime.signal);
          if (!isCurrent() || lifetime.signal.aborted) return;
          const key = openingKey(openingWorld);
          const restored = openingTerrain(osd, key) ?? (!mainRenderer?.renderViewportSync
            ? await recoverOpeningTerrain(osd, key, lifetime.signal) : undefined);
          if (!isCurrent() || lifetime.signal.aborted || key !== openingKey(openingWorld)) return;
          if (restored) savedFrame = restored.image;
          return restored;
        } : undefined,
        restoreFrame: restoreViewport && generationKey ? async () => {
          const region = await takeSavedTerrainRegion(generationKey).catch(() => undefined);
          if (!region) return;
          try {
            await waitForGenerationWork(presentationReady, lifetime.signal);
            lifetime.signal.throwIfAborted();
            savedFrame = region.image;
            return region;
          } catch (error) { releaseTerrainImage(region.image); throw error; }
        } : undefined,
        viewer: osd, bounds, signal: lifetime.signal,
        preloadZoom: true,
        emptyView() {
          if (emptyViewReported || checkingEmptyView) return;
          checkingEmptyView = true;
          void presentationReady.then(() => {
            checkingEmptyView = false;
            if (emptyViewReported || painted || !isCurrent() || lifetime.signal.aborted || viewport?.hasVisibleTerrain()) return;
            emptyViewReported = true;
            // A camera outside all generated worlds needs no terrain frame.
            // Still wait for artwork before releasing the bridge's POI work.
            firstPaint();
          }).catch(fail);
        },
        liveReady: () => !!mainRenderer?.renderViewportSync,
        openLive: workerViewport ? async submit => {
          const renderer = await readyRenderer();
          if (!renderer.renderViewportSync || !renderer.presentViewport) return false;
          lifetime.signal.throwIfAborted();
          const submitted = submit();
          await Promise.all([submitted && renderer.waitForViewport(lifetime.signal),
            waitForGenerationWork(presentationReady, lifetime.signal)]);
          lifetime.signal.throwIfAborted();
          return true;
        } : undefined,
        cachedLiveFrame: (area, maxScale) => mainRenderer?.cachedDisplayView?.(area, maxScale),
        liveCache: () => mainRenderer?.displayCache,
        waitForLiveFrame: signal => mainRenderer.waitForViewport(signal),
        liveFrame(plan) {
          if (!mainRenderer?.renderViewportSync || lifetime.signal.aborted) return;
          return mainRenderer.presentViewport(plan);
        },
        padNavigation: true,
        cacheWideWorld: !!generationKey,
        async renderFrame(plan, signal) {
          const waitForArtwork = () => waitForGenerationWork(presentationReady, signal);
          signal.throwIfAborted();
          const coversWorld = generationKey && plan.x <= bounds.x && plan.y <= bounds.y && plan.x + plan.width >= bounds.x + bounds.width
            && plan.y + plan.height >= bounds.y + bounds.height;
          const cacheKey = coversWorld ? generationKey + '|terrain-level/' + plan.scale : undefined;
          if (cacheKey && restoreViewport) {
            const saved = await readTerrainView(cacheKey, plan);
            if (saved) {
              try { await waitForArtwork(); signal.throwIfAborted(); return saved; }
              catch (error) { saved.close(); throw error; }
            }
          }
          const renderer = mainRenderer ?? await readyRenderer();
          signal.throwIfAborted();
          if (renderer.renderViewportSync) {
            // Submit the real frame before artwork is ready. Keep the wait and
            // the copy out of the viewer's input and drawing callbacks.
            renderer.renderViewportSync(plan);
            await Promise.all([renderer.waitForViewport(signal), waitForArtwork()]);
            signal.throwIfAborted();
            // Republish from retained GPU textures after the wait: WebGL may
            // discard its default drawing buffer between animation frames.
            const image = renderer.renderViewportSync(plan);
            const owned = typeof createImageBitmap === 'function' ? await createImageBitmap(image)
              : copyTerrainFrame(image, plan.pixelWidth, plan.pixelHeight);
            if (cacheKey && !signal.aborted) saveTerrainView(cacheKey, plan, owned);
            return owned;
          }
          if (!clip!.hasTerrain({ x: plan.x, y: plan.y, scale: plan.scale, width: plan.pixelWidth, height: plan.pixelHeight })) {
            await waitForArtwork();
            signal.throwIfAborted();
            const empty = document.createElement('canvas');
            empty.width = plan.pixelWidth; empty.height = plan.pixelHeight;
            return empty.getContext('2d')!.canvas;
          }
          const image = await renderer.renderViewport(plan, signal);
          const owned = image instanceof HTMLCanvasElement ? copyTerrainFrame(image, plan.pixelWidth, plan.pixelHeight) : image;
          try {
            await waitForArtwork(); signal.throwIfAborted();
            if (cacheKey) saveTerrainView(cacheKey, plan, owned);
            return owned;
          }
          catch (error) { releaseTerrainImage(owned); throw error; }
        },
        firstPaint(image) {
          if (painted || !isCurrent() || lifetime.signal.aborted) return;
          painted = true;
          stats.firstDrawMs = performance.now() - start;
          const firstFrameSource = image === savedFrame ? 'saved-viewport' : 'renderer';
          savedFrame = undefined;
          if (!emptyViewReported) firstPaint();
          logFirstDraw('[Instant terrain] First complete viewport drawn', stats, firstFrameSource);
          if (restoreViewport && !configuring) setTimeout(() => {
            if (!lifetime.signal.aborted && isCurrent()) void readyRenderer().catch(fail);
          }, 0);
        },
        onFailure: fail,
      });
      Object.assign(stats, { presentation: restoreViewport || mainRenderer?.renderViewportSync ? 'gpu-viewport' : 'viewport',
        viewport: viewport.stats, cooking: { state: 'not-needed', total: 0, complete: 0 } });
      viewport.source.instantStats = stats;
      const source = viewport.source;
      // The direct drawer has no OSD tiles. Reuse its ready, clipped terrain
      // for the weather worker's small roof query, behind navigation work.
      source.readWeatherTerrain = (rect: import('../sky/matte').MatteRect, signal: AbortSignal) => {
        const { x, y, width, height, step } = rect;
        if (!clip?.hasTerrain({ x, y, width, height, scale: step })) return;
        const plan = { x, y, width: width * step, height: height * step, scale: step,
          pixelWidth: width, pixelHeight: height };
        return scheduleTerrainWork(async () => {
          lifetime.signal.throwIfAborted();
          const renderer = mainRenderer ?? await readyRenderer();
          signal.throwIfAborted();
          if (renderer.renderViewportSync) return renderer.readViewportBitmap(plan, viewport?.getLivePlan());
          const image = await renderer.renderViewport(plan, signal);
          return image instanceof ImageBitmap ? image : createImageBitmap(image);
        }, signal, () => 10000, { background: true });
      };
      viewer.addTiledImage({
        tileSource: source, x: bounds.x, y: bounds.y, width: bounds.width, blendTime: 0,
        success({ item }: any) {
          if (!isCurrent() || lifetime.signal.aborted) { osd.world.removeItem(item); return; }
          items.push(item); onItem(item); viewport?.refresh();
        },
        error(error: unknown) { source.destroy(); fail(error); },
      });
    }
    window.dispatchEvent(
      new CustomEvent("biomeGenerationProgress", {
        detail: { percentage: 100 },
      }),
    );
    return true;
  } catch (error) {
    dispose();
    // False means unsupported GPU and asks the bridge to build approximate
    // terrain. A superseded seed must instead leave the presentation pipeline.
    if (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError") throw error;
    if (isCurrent())
      console.warn("[Instant terrain] Using approximate terrain:", error);
    return false;
  }
}
