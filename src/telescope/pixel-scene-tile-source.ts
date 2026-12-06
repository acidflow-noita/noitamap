import Flatbush from "flatbush";
import { copyTerrainContext, InstantTerrainCache } from "./instant-terrain-cache";
import { drawViewportArt } from './viewport-art';
import type { WorldEdgeDetail } from './world-edge-detail';

declare const OpenSeadragon: any;

export interface SceneTileItem {
  osdX: number;
  osdY: number;
  w: number;
  h: number;
  sceneKey: string;
  loadBitmap?: () => Promise<ImageBitmap | undefined>;
}

/** A live tile/frame owns its artwork before it can be published. */
export interface TerrainArtwork {
  paint(context: CanvasRenderingContext2D, view: { x: number; y: number; scale: number }, signal: AbortSignal): Promise<void>;
  destroy(): void;
}

/** The caller supplies decoded scene artwork. This separate, bounded cache
 * avoids compositing every room again when OSD revisits a zoom level.
 * OSD receives its own canvas, since its eviction destroys that canvas. */
export function createPixelSceneTileSource(options: {
  items: SceneTileItem[];
  bitmapByKey: Map<string, ImageBitmap>;
  generationId: number;
  maxCacheBytes?: number;
  /** Shared decoded artwork is released by its layer's lease owner. */
  releaseBitmaps?: () => void;
  edges?: WorldEdgeDetail;
}) {
  const { items, bitmapByKey, generationId, edges } = options;
  if (!items.length && !edges) throw new Error("Cannot tile an empty scene layer");
  let minX = edges?.bounds.left ?? Infinity, minY = edges?.bounds.top ?? Infinity;
  let maxX = edges?.bounds.right ?? -Infinity, maxY = edges?.bounds.bottom ?? -Infinity;
  for (const item of items) {
    minX = Math.min(minX, item.osdX);
    minY = Math.min(minY, item.osdY);
    maxX = Math.max(maxX, item.osdX + item.w);
    maxY = Math.max(maxY, item.osdY + item.h);
  }
  const originX = minX - 50, originY = minY - 50;
  const width = maxX - minX + 100, height = maxY - minY + 100;
  const index = items.length ? new Flatbush(items.length) : null;
  for (const item of items)
    index!.add(item.osdX - originX, item.osdY - originY,
      item.osdX + item.w - originX, item.osdY + item.h - originY);
  index?.finish();

  const tileSize = 512;
  const maxLevel = Math.max(0, Math.ceil(Math.log2(Math.max(width, height))));
  const source = new OpenSeadragon.TileSource({ width, height, tileSize, minLevel: 0, maxLevel });
  const cache = new InstantTerrainCache(options.maxCacheBytes ?? 16 * 1024 * 1024);
  const cutoff = source.getClosestLevel();
  const baseEnd = Math.min(maxLevel, cutoff + 1);
  let destroyed = false, rendered = 0, renderMs = 0, chunks = 0, maxChunkMs = 0;
  type Work = { aborted: boolean; subscribers: number; promise: Promise<CanvasRenderingContext2D> };
  const inflight = new Map<string, Work>();
  const pending = new Set<(fail?: boolean) => void>();
  // Explicit opt-in to the existing HD coverage scheduler, without pretending
  // this transparent artwork layer is GPU terrain (or applying its smoothing).
  source.__instantCoverage = true;
  source.instantCoverageExtraLevels = 1;
  source.instantCoverageTileBytes = () => tileSize * tileSize * 4;
  source.__pixelScenes = true;
  Object.defineProperty(source, "sceneTileStats", { get: () => ({ ...cache.stats, rendered, renderMs, chunks, maxChunkMs }) });
  source.getTileUrl = (level: number, x: number, y: number) =>
    `pixel-scene-tile://${generationId}/${level}/${x}/${y}`;
  source.hasCachedTile = (tile: { level: number; x: number; y: number }) =>
    cache.has(source.getTileUrl(tile.level, tile.x, tile.y));
  source.hasTransparency = () => true;
  // Backgrounds and other fully decoded sprites can draw directly. Artwork
  // that still needs materials uses the awaited compositor for the whole tile.
  if (!edges && items.every(item => !item.loadBitmap)) {
    source.__drawViewport = (context: CanvasRenderingContext2D, item: any, viewport: any) => {
      if (destroyed) return true;
      return drawViewportArt(context, item, viewport, width, height, bounds => {
        const hits = index?.search(bounds.left, bounds.top, bounds.right, bounds.bottom).sort((a, b) => a - b) ?? [];
        for (const id of hits) {
          const scene = items[id], bitmap = bitmapByKey.get(scene.sceneKey);
          if (bitmap) context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height,
            scene.osdX - originX, scene.osdY - originY, scene.w, scene.h);
        }
      });
    };
  }

  function query(level: number, x: number, y: number) {
    const span = tileSize * 2 ** (maxLevel - level);
    const bx = x * span, by = y * span;
    // Exact scene rectangles are sufficient: artwork is clipped by the tile
    // canvas, never enlarged to manufacture overlap at the edges.
    const right = Math.min(width, bx + span), bottom = Math.min(height, by + span);
    const area = { left: originX + bx, top: originY + by, right: originX + right, bottom: originY + bottom };
    return { bx, by, span, area, hits: index?.search(bx, by, right, bottom) ?? [] };
  }
  const withinBounds = source.tileExists.bind(source);
  const validTile = (level: number, x: number, y: number) =>
    [level, x, y].every(Number.isInteger) && withinBounds(level, x, y);
  source.tileExists = (level: number, x: number, y: number) => {
    if (destroyed || !validTile(level, x, y)) return false;
    if (edges && level >= maxLevel - 1) return true;
    const { area, hits } = query(level, x, y);
    return hits.length > 0 || !!edges?.borders.contains(area);
  };

  async function paint(context: CanvasRenderingContext2D, area: { left: number; top: number; right: number; bottom: number },
    worldStep: number, hits: number[], wanted: () => boolean) {
    const cancelled = () => {
      if (!wanted()) throw new DOMException("Scene painting cancelled", "AbortError");
    };
    // Match direct artwork drawing, including overlapping transparent scenes.
    hits.sort((a, b) => a - b);
    // Several coarse OSD jobs may begin in one frame. Start their long draws
    // in separate tasks too, avoiding a burst of many 4ms microtask batches.
    if (hits.length > 128) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      cancelled();
    }
    let start = performance.now(), count = 0;
    const finishChunk = () => {
      const elapsed = performance.now() - start;
      renderMs += elapsed;
      maxChunkMs = Math.max(maxChunkMs, elapsed);
      chunks++;
    };
    if (edges) await edges.borders.tile(context, area, originX, originY, wanted);
    for (let n = 0; n < hits.length; n++) {
      const item = items[hits[n]];
      let bitmap = bitmapByKey.get(item.sceneKey);
      if (!bitmap && item.loadBitmap) {
        bitmap = await item.loadBitmap();
        cancelled();
        if (!bitmap) throw new DOMException("Scene placement retired", "AbortError");
      }
      if (bitmap) {
        context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height,
          item.osdX - originX, item.osdY - originY, item.w, item.h);
      }
      // A whole-map tile can touch ten thousand scenes. Yield actual tasks,
      // rather than microtasks, so pointer/zoom/paint work can run between
      // bounded compositor batches. Ordinary detail tiles need no timer.
      if (++count >= 128 || performance.now() - start >= 4) {
        finishChunk();
        if (n + 1 < hits.length) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          cancelled();
        }
        start = performance.now();
        count = 0;
      }
    }
    if (count) finishChunk();
    if (edges) await edges.tile(context, area, originX, originY, wanted, worldStep);
    cancelled();
  }

  const artwork: TerrainArtwork = {
    async paint(context, view, signal) {
      const { x, y, scale } = view;
      const area = { left: x, top: y, right: x + context.canvas.width * scale, bottom: y + context.canvas.height * scale };
      const hits = index?.search(x - originX, y - originY, area.right - originX, area.bottom - originY) ?? [];
      context.save();
      try {
        context.setTransform(1 / scale, 0, 0, 1 / scale, (originX - x) / scale, (originY - y) / scale);
        context.imageSmoothingEnabled = false;
        await paint(context, area, scale, hits, () => !signal.aborted && !destroyed);
      } finally { context.restore(); }
    },
    destroy() { source.destroy(); },
  };

  function render(key: string, level: number, x: number, y: number): Work {
    const work: Work = { aborted: false, subscribers: 0, promise: null! };
    const cancelled = () => {
      if (work.aborted || destroyed) throw new DOMException("Scene tile cancelled", "AbortError");
    };
    work.promise = Promise.resolve().then(async () => {
      cancelled();
      if (!validTile(level, x, y)) throw new Error('Invalid scene tile coordinates');
      const { bx, by, span, area, hits } = query(level, x, y);
      const canvas = document.createElement("canvas");
      const bounds = source.getTileBounds(level, x, y, true);
      canvas.width = Math.ceil(bounds.width);
      canvas.height = Math.ceil(bounds.height);
      const context = canvas.getContext("2d")!;
      if (!context) throw new Error("Cannot composite scene tile");
      context.imageSmoothingEnabled = false;
      const scale = tileSize / span;
      context.setTransform(scale, 0, 0, scale, -bx * scale, -by * scale);
      try {
        await paint(context, area, 1 / scale, hits, () => !work.aborted && !destroyed);
        cache.set(key, context, level >= cutoff && level <= baseEnd);
        rendered++;
        return context;
      } catch (error) {
        canvas.width = canvas.height = 0;
        throw error;
      }
    }).finally(() => {
      if (inflight.get(key) === work) inflight.delete(key);
    });
    inflight.set(key, work);
    return work;
  }
  source.downloadTileStart = (context: any) => {
    const previous = context.userData;
    previous?.abort?.();
    const loaderCallback = previous?.loaderCallback ?? context.callback;
    let settled = false, release = () => {};
    const cleanup = () => {
      settled = true;
      pending.delete(cancel);
      release();
    };
    const cancel = (fail = false) => {
      if (settled) return;
      cleanup();
      if (fail) context.fail("Scene layer removed");
    };
    context.userData = { abort: () => cancel(), loaderCallback };
    if (typeof loaderCallback === "function") {
      let delivered = false;
      context.callback = (...args: any[]) => {
        if (delivered) return;
        delivered = true;
        // OSD timeouts bypass downloadTileAbort. Retire this subscriber before
        // its late compositor result can finish the already failed ImageJob.
        cleanup();
        loaderCallback.apply(context, args);
      };
    }
    pending.add(cancel);
    if (destroyed) { cancel(true); return; }
    const { level, x, y } = context.tile;
    const key = source.getTileUrl(level, x, y);
    let result: Promise<CanvasRenderingContext2D | undefined>;
    try {
      const hit = cache.get(key);
      if (hit) result = Promise.resolve(hit);
      else {
        const work = inflight.get(key) ?? render(key, level, x, y);
        work.subscribers++;
        let released = false;
        release = () => {
          if (released) return;
          released = true;
          if (--work.subscribers === 0 && inflight.get(key) === work) {
            work.aborted = true;
            inflight.delete(key);
          }
        };
        result = work.promise.then(ctx => settled ? undefined : copyTerrainContext(ctx));
      }
    } catch (error) {
      cleanup();
      context.fail(String(error));
      return;
    }
    void result.then(ctx => {
      if (settled) {
        if (ctx) ctx.canvas.width = ctx.canvas.height = 0;
        return;
      }
      cleanup();
      context.finish(ctx, null, "context2d");
    }, error => {
      if (settled) return;
      cleanup();
      context.fail(String(error));
    });
  };
  // ImageJob.abort() performs fail() itself. Cancel only this consumer's copy.
  source.downloadTileAbort = (context: any) => context.userData?.abort?.();
  source.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    for (const cancel of pending) cancel(true);
    for (const work of inflight.values()) work.aborted = true;
    inflight.clear();
    cache.clear();
    edges?.dispose();
    if (options.releaseBitmaps) options.releaseBitmaps();
    else for (const bitmap of new Set(bitmapByKey.values())) bitmap.close?.();
    bitmapByKey.clear();
  };
  return { source, originX, originY, width, height, artwork };
}
