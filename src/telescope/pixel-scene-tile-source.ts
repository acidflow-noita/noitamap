import { packScenes, useSpriteBatch, type SpriteRenderer } from './sprite-batch';
import { drawNavigationSprites, drawingNavigation, keepNavigationCanvas, navigationEdgePainter, navigationBorderPainter } from './navigation-sprites';
import { settledScenes } from './settled-scenes';
import { transparentScene } from './scene-opacity';
import { createPaintOrder } from './paint-order';
import Flatbush from "flatbush";
import { copyTerrainContext, InstantTerrainCache } from "./instant-terrain-cache";
import { drawViewportArt } from './viewport-art';
import type { EdgeBounds } from './edge-patch-cache';
import type { WorldEdgeDetail } from './world-edge-detail';

declare const OpenSeadragon: any;

export interface SceneTileItem {
  osdX: number;
  osdY: number;
  w: number;
  h: number;
  sceneKey: string;
  drawRoom?: import('./room-art').DrawRoom;
  loadBitmap?: () => Promise<ImageBitmap | undefined>;
  previewKey?: string;
}

/** Only mountain patches can change below an immutable scene layer. Find
 * the device pixels to replace and all artwork that can touch them. */
function borderDamage(ctx: CanvasRenderingContext2D, regions: EdgeBounds[], index: Flatbush,
  originX: number, originY: number) {
  const m = ctx.getTransform();
  if (m.b || m.c || m.a <= 0 || m.d <= 0 || regions.length > 32) return;
  const hits = new Set<number>();
  const rects: [number, number, number, number][] = [];
  for (const region of regions) {
    // Cover fractional patch edges and the one-device-pixel margin of the
    // reduced mountain painter. Include touching sprites on both sides.
    const l = Math.max(0, Math.floor((region.left - originX) * m.a + m.e) - 2);
    const t = Math.max(0, Math.floor((region.top - originY) * m.d + m.f) - 2);
    const r = Math.min(ctx.canvas.width, Math.ceil((region.right - originX) * m.a + m.e) + 2);
    const b = Math.min(ctx.canvas.height, Math.ceil((region.bottom - originY) * m.d + m.f) + 2);
    if (r <= l || b <= t) continue;
    rects.push([l, t, r - l, b - t]);
    for (const id of index.search((l - 1 - m.e) / m.a, (t - 1 - m.f) / m.d,
      (r + 1 - m.e) / m.a, (b + 1 - m.f) / m.d)) hits.add(id);
  }
  return { hits, rects };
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
  redraw?: () => void;
  canDraw?: () => boolean;
  /** Only the dedicated layer of leased Mines entrance PNG crops. */
  entranceBackdrop?: boolean;
  edges?: WorldEdgeDetail;
  renderer?: SpriteRenderer;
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
  const paintOrder = index && createPaintOrder(index);
  // The material rooms have no fixed sprite texture. Only move a room
  // below the atlas together with every earlier sprite it could cover,
  // including transitive overlaps. Their relative order remains unchanged.
  const below = new Set<number>();
  if (index && !items.some(i => i.loadBitmap)) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!item.drawRoom && !below.has(i)) continue;
      below.add(i);
      const x = item.osdX - originX, y = item.osdY - originY;
      for (const id of index.search(x, y, x + item.w, y + item.h)) if (id < i) below.add(id);
    }
  }
  const underlay = [...below].sort((a, b) => a - b);

  const tileSize = 512;
  const maxLevel = Math.max(0, Math.ceil(Math.log2(Math.max(width, height))));
  const source = new OpenSeadragon.TileSource({ width, height, tileSize, minLevel: 0, maxLevel });
  const cache = new InstantTerrainCache(options.maxCacheBytes ?? 16 * 1024 * 1024);
  const cutoff = source.getClosestLevel();
  const baseEnd = Math.min(maxLevel, cutoff + 1);
  let destroyed = false, rendered = 0, renderMs = 0, chunks = 0, maxChunkMs = 0;
  type Work = { aborted: boolean; subscribers: number; promise: Promise<CanvasRenderingContext2D> };
  const inflight = new Map<string, Work>();
  const viewportLoads = new Set<string>();
  const pending = new Set<(fail?: boolean) => void>();
  // Explicit opt-in to the existing HD coverage scheduler, without pretending
  // this transparent artwork layer is GPU terrain (or applying its smoothing).
  source.__instantCoverage = true;
  source.instantCoverageExtraLevels = 1;
  source.instantCoverageTileBytes = () => tileSize * tileSize * 4;
  source.__pixelScenes = true;
  if (edges) source.__worldEdgeDetail = edges;
  Object.defineProperty(source, "sceneTileStats", { get: () => ({ ...cache.stats, rendered, renderMs, chunks, maxChunkMs }) });
  source.getTileUrl = (level: number, x: number, y: number) =>
    `pixel-scene-tile://${generationId}/${level}/${x}/${y}`;
  source.hasCachedTile = (tile: { level: number; x: number; y: number }) =>
    cache.has(source.getTileUrl(tile.level, tile.x, tile.y));
  source.hasTransparency = () => true;
  // A layer leases these images for its lifetime. Resolve native-size art
  // once, keeping lazy floors on the live path until their textures arrive.
  const nativeArt = items.map(scene => {
    if (scene.loadBitmap) return;
    const image = bitmapByKey.get(scene.sceneKey);
    return image && image.width === scene.w && image.height === scene.h ? image : undefined;
  });
  let batch: ReturnType<typeof packScenes>;
  let attempted = false;
  // The immutable underlay has its own pan/zoom reuse path. Only the
  // foreground is batched with markers, irrespective of placement count.
  if (!options.entranceBackdrop && items.length >= 512) source.navigationBatch = () => {
    if (destroyed || attempted) return batch;
    attempted = true;
    const sprites = below.size ? items.filter((_, i) => !below.has(i)) : items;
    if (sprites.some(s => s.loadBitmap || !bitmapByKey.has(s.sceneKey))) return;
    return batch = packScenes(sprites.map(s => ({ x: s.osdX - originX, y: s.osdY - originY, width: s.w, height: s.h,
      bitmap: bitmapByKey.get(s.sceneKey)! })), 8192, 64 * 1024 * 1024);
  };
  if (options.renderer) source.navigationBatch?.();
  const steady = options.redraw && items.length >= 2048
    ? settledScenes(options.redraw, () => edges?.borders.revision ?? 0) : undefined;
  if (steady && !options.renderer && items.every(i => !i.loadBitmap && (i.drawRoom || bitmapByKey.has(i.sceneKey)))) {
    source.__paintSceneSurface = steady.onClearSurface;
  }
  if (steady) source.prepareSceneFrame = (ctx: CanvasRenderingContext2D, item: any, viewport: any, start: boolean) => {
    if (destroyed || !batch || options.canDraw?.() === false) return false;
    let pending = false;
    drawViewportArt(ctx, item, viewport, width, height, bounds => {
      const area = { left: originX + bounds.left, top: originY + bounds.top,
        right: originX + bounds.right, bottom: originY + bounds.bottom };
      if (edges && !edges.borders.ready?.(area)) return;
      pending = steady.prepare(ctx, start, target => {
        const hits = paintOrder!(bounds.left, bounds.top, bounds.right, bounds.bottom);
        edges?.borders.viewport(target, area, originX, originY);
        let at = 0;
        return () => {
          const until = performance.now() + 3;
          while (at < hits.length) {
            const id = hits[at++], s = items[id];
            const x = s.osdX - originX, y = s.osdY - originY;
            if (s.drawRoom) s.drawRoom(target, x, y);
            else if (nativeArt[id]) target.drawImage(nativeArt[id]!, x, y);
            else target.drawImage(bitmapByKey.get(s.sceneKey)!, x, y, s.w, s.h);
            if (!(at & 31) && performance.now() >= until) break;
          }
          return at === hits.length;
        };
      });
    });
    return pending;
  };
  // Check edge coverage only when saving a settled camera. A completed
  // bitmap download still needs a draw to replace its preview on screen.
  let pendingArt = false, frameArea: EdgeBounds | undefined;
  source.__sceneFrameReady = (width: number, height: number) =>
    !destroyed && !pendingArt && (!edges || !frameArea || edges.ready(frameArea, width, height, true));
  source.waitingForTerrain = () => options.canDraw?.() === false;
  source.__drawViewport = function drawScene(context: CanvasRenderingContext2D, item: any, viewport: any): boolean {
    frameArea = undefined;
    pendingArt = destroyed || options.canDraw?.() === false;
    if (pendingArt) return true;
    const exact = steady?.canCapture(context) && item.opacity === 1 && !item.getClip?.() &&
      !item.getFlip?.() && !item.getRotation?.(true) && !drawingNavigation(context) ? steady : undefined;
    let restored = false, refresh = false, damaged: ReturnType<typeof borderDamage>;
    const result = drawViewportArt(context, item, viewport, width, height, bounds => {
      const area = { left: originX + bounds.left, top: originY + bounds.top,
        right: originX + bounds.right, bottom: originY + bounds.bottom };
      frameArea = area;
      edges?.beginFrame(area, context.canvas.width, context.canvas.height);
      if (restored || (steady && !drawingNavigation(context) && steady.draw(context))) {
        edges?.viewport(context, area, bounds.scale, originX, originY);
        return;
      }
      const paint = edges && navigationEdgePainter(context, source);
      // Cap sparse uploads at eight patches (about 2 MiB even at the
      // largest projection). Denser sets use the original Canvas pass.
      const copy = edges?.hasVisibleDetail(area, bounds.scale, paint ? 8 : 0);
      if (underlay.length) keepNavigationCanvas(context);
      edges?.borders.viewport(context, area, originX, originY, copy ? undefined : navigationBorderPainter(context, source));
      for (const id of underlay) {
        if (damaged && !damaged.hits.has(id)) continue;
        const s = items[id];
        if (s.osdX + s.w < area.left || s.osdY + s.h < area.top || s.osdX > area.right || s.osdY > area.bottom) continue;
        const x = s.osdX - originX, y = s.osdY - originY;
        if (s.drawRoom) s.drawRoom(context, x, y);
        else {
          const bitmap = bitmapByKey.get(s.sceneKey);
          if (bitmap) context.drawImage(bitmap, x, y, s.w, s.h);
        }
      }
      if (drawNavigationSprites(context, source, copy)
        || (batch && useSpriteBatch(bounds, width, height) && options.renderer?.draw(context, batch))) {
        edges?.viewport(context, area, bounds.scale, originX, originY, copy ? undefined : paint);
        return;
      }
      // Query full scene rectangles; no padding or coarse tile rounding is
      // needed when original artwork is drawn at its exact world placement.
      const hits = damaged ? [...damaged.hits].sort((a, b) => a - b)
        : paintOrder?.(bounds.left, bounds.top, bounds.right, bounds.bottom) ?? [];
      const transparent = exact && !damaged && hits.length >= 2048 ? transparentScene(context.getTransform()) : undefined;
      for (const id of hits) {
        if (below.has(id)) continue;
        const scene = items[id];
        if (scene.drawRoom) {
          scene.drawRoom(context, scene.osdX - originX, scene.osdY - originY);
          continue;
        }
        const image = nativeArt[id];
        if (image) {
          const x = scene.osdX - originX, y = scene.osdY - originY;
          if (!transparent?.(image, x, y)) context.drawImage(image, x, y);
          continue;
        }
        let bitmap = bitmapByKey.get(scene.sceneKey);
        if (!bitmap && scene.loadBitmap) {
          pendingArt = true;
          if (!viewportLoads.has(scene.sceneKey)) {
            viewportLoads.add(scene.sceneKey);
            void scene.loadBitmap().then(ready => {
              if (ready && !destroyed) options.redraw?.();
            }).catch(error => {
              if (!destroyed) console.warn('[Pixel scenes] Room material unavailable:', error);
            }).finally(() => viewportLoads.delete(scene.sceneKey));
          }
          if (scene.previewKey) bitmap = bitmapByKey.get(scene.previewKey);
        }
        if (bitmap) context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height,
          scene.osdX - originX, scene.osdY - originY, scene.w, scene.h);
      }
      if (damaged) return;
      if (exact && (refresh || hits.length >= 2048) && !pendingArt) exact.capture(context, refresh);
      edges?.viewport(context, area, bounds.scale, originX, originY);
    }, exact ? () => {
      const state = exact.draw(context, true);
      restored = state === true;
      refresh = state === 'refresh';
      if (refresh && edges && index) damaged = borderDamage(context, edges.borders.regions, index, originX, originY);
    } : undefined);
    // Detail decals change independently and need the unrestricted clip.
    if (damaged && exact && edges) {
      if (!exact.refresh(context, damaged.rects)) return drawScene(context, item, viewport);
      drawViewportArt(context, item, viewport, width, height, bounds =>
        edges.viewport(context, frameArea!, bounds.scale, originX, originY));
    }
    return result;
  };

  // The entrance is drawn below live terrain. Never infer immutability
  // from an empty OSD tile list or from the generic pixel-scene marker.
  let entranceFrame: { context: CanvasRenderingContext2D; item: object; viewport: object } | undefined;
  if (options.entranceBackdrop && options.canDraw && options.releaseBitmaps &&
      !edges && !options.renderer && !options.redraw && !source.navigationBatch &&
      nativeArt.every(Boolean) && items.every(i => !i.drawRoom && !i.loadBitmap && !i.previewKey)) {
    const crops = items.map(({ sceneKey, osdX, osdY, w, h }) => ({ sceneKey, osdX, osdY, w, h }));
    const paint = source.__drawViewport;
    source.__drawViewport = function drawEntrance(context: CanvasRenderingContext2D, item: object, viewport: object) {
      entranceFrame = undefined;
      const drawn = paint(context, item, viewport);
      if (drawn && !pendingArt && !destroyed) entranceFrame = { context, item, viewport };
      return drawn;
    };
    const entrance = source.__drawViewport;
    source.canReuseEntrancePixels = (context: CanvasRenderingContext2D, item: object, viewport: object) =>
      !destroyed && entranceFrame?.context === context && entranceFrame.item === item && entranceFrame.viewport === viewport &&
      source.__drawViewport === entrance && !source.__worldEdgeDetail && !source.navigationBatch &&
      items.length === crops.length && crops.every(({ sceneKey, osdX, osdY, w, h }, index) => {
        const scene = items[index], image = nativeArt[index];
        return scene && image && image.width === w && image.height === h && bitmapByKey.get(sceneKey) === image &&
          scene.sceneKey === sceneKey && scene.osdX === osdX && scene.osdY === osdY && scene.w === w && scene.h === h &&
          !scene.drawRoom && !scene.loadBitmap && !scene.previewKey;
      });
  }

  function query(level: number, x: number, y: number, ordered = false) {
    const span = tileSize * 2 ** (maxLevel - level);
    const bx = x * span, by = y * span;
    // Exact scene rectangles are sufficient: artwork is clipped by the tile
    // canvas, never enlarged to manufacture overlap at the edges.
    const right = Math.min(width, bx + span), bottom = Math.min(height, by + span);
    const area = { left: originX + bx, top: originY + by, right: originX + right, bottom: originY + bottom };
    const hits = ordered ? paintOrder?.(bx, by, right, bottom) : index?.search(bx, by, right, bottom);
    return { bx, by, span, area, hits: hits ?? [] };
  }
  const withinBounds = source.tileExists.bind(source);
  const validTile = (level: number, x: number, y: number) =>
    [level, x, y].every(Number.isInteger) && withinBounds(level, x, y);
  source.tileExists = (level: number, x: number, y: number) => {
    if (destroyed || !validTile(level, x, y)) return false;
    if (edges && level === maxLevel) return true;
    const { area, hits } = query(level, x, y);
    return hits.length > 0 || !!edges?.borders.contains(area);
  };

  function render(key: string, level: number, x: number, y: number): Work {
    const work: Work = { aborted: false, subscribers: 0, promise: null! };
    const cancelled = () => {
      if (work.aborted || destroyed) throw new DOMException("Scene tile cancelled", "AbortError");
    };
    work.promise = Promise.resolve().then(async () => {
      cancelled();
      if (!validTile(level, x, y)) throw new Error('Invalid scene tile coordinates');
      // Match direct artwork drawing, including overlapping transparent scenes.
      const { bx, by, span, area, hits } = query(level, x, y, true);
      // Several coarse OSD jobs may begin in one frame. Start their long draws
      // in separate tasks too, avoiding a burst of many 4ms microtask batches.
      if (hits.length > 128) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        cancelled();
      }
      const canvas = document.createElement("canvas");
      const bounds = source.getTileBounds(level, x, y, true);
      canvas.width = Math.ceil(bounds.width);
      canvas.height = Math.ceil(bounds.height);
      const context = canvas.getContext("2d")!;
      if (!context) throw new Error("Cannot composite scene tile");
      context.imageSmoothingEnabled = false;
      const scale = tileSize / span;
      context.setTransform(scale, 0, 0, scale, -bx * scale, -by * scale);
      let start = performance.now(), count = 0;
      const finishChunk = () => {
        const elapsed = performance.now() - start;
        renderMs += elapsed;
        maxChunkMs = Math.max(maxChunkMs, elapsed);
        chunks++;
      };
      try {
        if (edges) await edges.borders.tile(context, area, originX, originY, () => !work.aborted && !destroyed);
        for (let n = 0; n < hits.length; n++) {
          const item = items[hits[n]];
          item.drawRoom?.(context, item.osdX - originX, item.osdY - originY);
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
        if (edges && level === maxLevel) await edges.tile(context, area, originX, originY, () => !work.aborted && !destroyed);
        cancelled();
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
    entranceFrame = undefined;
    for (const cancel of pending) cancel(true);
    for (const work of inflight.values()) work.aborted = true;
    inflight.clear();
    if (batch) options.renderer?.release(batch);
    steady?.clear(true);
    batch = undefined;
    nativeArt.length = 0;
    cache.clear();
    edges?.dispose();
    if (options.releaseBitmaps) options.releaseBitmaps();
    else for (const bitmap of new Set(bitmapByKey.values())) bitmap.close?.();
    bitmapByKey.clear();
  };
  return { source, originX, originY, width, height };
}
