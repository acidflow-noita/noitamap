/**
 * marker-tile-source.ts
 *
 * Custom OpenSeadragon TileSource that renders POI markers from a spritesheet
 * onto tile canvases. Uses a Flatbush spatial index to efficiently find which
 * markers fall within each tile's bounds.
 */

import { useSpriteBatch, type SpriteBatch, type SpriteRenderer } from './sprite-batch';
import { drawNavigationSprites } from './navigation-sprites';
import { MarkerData } from "./poi-spatial-index";
import { applySpoilerFree, isSpoilerFree } from "../spoiler-free";
import { createGenerationCheckpoint, yieldMapTask } from './generation-task';
import { createMarkerArt } from './marker-art';
import { markerSheetSource } from './marker-sheet';
import { paintMarkerSprite } from './marker-paint';
import { createPaintOrder } from './paint-order';
import { drawViewportArt } from "./viewport-art";

declare const OpenSeadragon: any;

const TILE_SIZE = 512;
let tileSourceCounter = 0;

// High-value overlay rendering moved to telescope-osd-bridge as DOM overlays.
// Vector rendering avoids the canvas-downsampling artifacts ("color squares")
// that the rasterized ring suffered at non-integer zoom levels in Chrome.

export function createMarkerTileSource(markerData: MarkerData, canDraw?: () => boolean): any {
  const { index, spritesheet, atlas, table, originX, originY, bboxWidth, bboxHeight } = markerData;
  const items = table ? undefined : markerData.items;
  const markerCount = table?.count ?? items!.length;

  const paintOrder = createPaintOrder(index);
  const maxDim = Math.max(bboxWidth, bboxHeight);
  const maxLevel = Math.max(0, Math.ceil(Math.log2(maxDim)));

  // Max marker dimension — expand tile query bounds by this so markers
  // straddling tile edges are still found at every zoom level.
  let maxMarkerDim = table?.maxDimension ?? 0;
  if (items) for (const item of items) {
    if (item.w > maxMarkerDim) maxMarkerDim = item.w;
    if (item.h > maxMarkerDim) maxMarkerDim = item.h;
  }

  console.log(
    `[MarkerTileSource] Creating: ${Math.round(bboxWidth)}x${Math.round(bboxHeight)}, ` +
      `${markerCount} markers, maxLevel=${maxLevel}, origin=(${Math.round(originX)},${Math.round(originY)})`,
  );

  function tileBounds(level: number, x: number, y: number) {
    const scale = Math.pow(2, maxLevel - level);
    const bx = x * TILE_SIZE * scale;
    const by = y * TILE_SIZE * scale;
    const bw = TILE_SIZE * scale;
    const bh = TILE_SIZE * scale;
    return { bx, by, bw, bh };
  }

  const source = new OpenSeadragon.TileSource({
    height: bboxHeight,
    width: bboxWidth,
    tileSize: TILE_SIZE,
    minLevel: 0,
    maxLevel: maxLevel,
  });

  const sourceId = ++tileSourceCounter;
  source.getTileUrl = function (level: number, x: number, y: number) {
    return `marker-tile://${sourceId}/${level}/${x}/${y}`;
  };

  source.hasTransparency = function () {
    return true;
  };

  // Use spatial index to check if markers exist in this tile.
  // Prevents OSD from creating empty transparent canvases.
  source.tileExists = function (level: number, x: number, y: number) {
    if (destroyed) return false;
    const { bx, by, bw, bh } = tileBounds(level, x, y);
    const pad = maxMarkerDim;
    const results = index.search(bx - pad, by - pad, bx + bw + pad, by + bh + pad);
    return results.length > 0;
  };

  type DrawSprite = (sx: number, sy: number, w: number, h: number, x: number, y: number, dw: number, dh: number, rotated: boolean) => void;
  function markerSprites(id: number, bx: number, by: number, drawScale: number, minPixels: number, emit: DrawSprite) {
    const item = items?.[id], offset = id * 6;
    if (!table && !item) return;
    const sprite = table ? table.sprites[table.references[offset + 4]] : item!.spriteKey;
    const rawKeysRaw = Array.isArray(sprite) ? sprite : [sprite];
    const rootKey = rawKeysRaw[0];
    const atlasKeyScrubbed = applySpoilerFree(rootKey, atlas);
    const drawKeys = (atlasKeyScrubbed !== rootKey) ? [atlasKeyScrubbed] : rawKeysRaw;

    // "Alive" wands (Taikasauva): wand atlas sprites are baked tip-up, so an
    // extra 90deg CCW rotation makes the in-world sprite point left, marking
    // it as alive while keeping the real wand graphic.
    const isTaikasauva = table ? !!table.rotated[id] : !!item?.poi?.isTaikasauva;
    const w = table ? table.coordinates[offset + 2] : item!.w;
    const h = table ? table.coordinates[offset + 3] : item!.h;
    const osdX = table ? table.coordinates[offset] : item!.osdX;
    const osdY = table ? table.coordinates[offset + 1] : item!.osdY;

    let isMain = true;
    let rootW = 0;
    let rootH = 0;
    let rootOX = 0;
    let rootOY = 0;

    for (const k of drawKeys) {
      const atlasEntry = atlas[k];
      if (!atlasEntry) continue;

      const srcW = atlasEntry.w;
      const srcH = atlasEntry.h;

      if (isMain) {
        isMain = false;
        // When spoiler-free swaps the sprite, use the replacement sprite's
        // own pixel dimensions (item.w/h are pixel dims from the original atlas entry).
        rootW = atlasKeyScrubbed !== rootKey ? srcW : w;
        rootH = atlasKeyScrubbed !== rootKey ? srcH : h;
        rootOX = atlasEntry.ox ?? rootW / 2;
        rootOY = atlasEntry.oy ?? rootH / 2;
      }

      const l_ox = atlasEntry.ox ?? srcW / 2;
      const l_oy = atlasEntry.oy ?? srcH / 2;
      const itemLocalX = osdX - originX + (l_ox - rootOX);
      const itemLocalY = osdY - originY + (l_oy - rootOY);

      const drawX = (itemLocalX - bx - l_ox) * drawScale;
      const drawY = (itemLocalY - by - l_oy) * drawScale;
      const drawW = srcW * drawScale;
      const drawH = srcH * drawScale;

      // Tiled overviews retain their historical cutoff; viewport art uses exact dimensions.
      if (drawW < minPixels || drawH < minPixels) continue;

      emit(atlasEntry.x, atlasEntry.y, srcW, srcH, drawX, drawY, drawW, drawH, isTaikasauva);
    }
  }

  function drawMarkers(ctx: CanvasRenderingContext2D, results: readonly number[], bx: number, by: number, scale: number, minimum: number) {
    const emit: DrawSprite = (...args) => paintMarkerSprite(ctx, spritesheet, ...args);
    for (const id of results) if (id < markerCount) markerSprites(id, bx, by, scale, minimum, emit);
  }

  let viewportSprites: { commands: Float64Array; offsets: Uint32Array } | undefined;
  let renderer: SpriteRenderer | undefined, batch: SpriteBatch | undefined;
  function releaseBatch() {
    if (batch) renderer?.release(batch);
    batch = undefined;
  }
  function spriteCapacity() {
    return table?.spriteCapacity ?? items!.reduce((n, item) => n + (Array.isArray(item.spriteKey) ? Math.max(1, item.spriteKey.length) : 1), 0);
  }
  function compileBatch(): SpriteBatch {
    const values = new Float32Array(spriteCapacity() * 8);
    let used = 0;
    const emit: DrawSprite = (sx, sy, w, h, x, y, dw, dh, rotated) => {
      values[used++] = x; values[used++] = y; values[used++] = dw; values[used++] = dh;
      values[used++] = sx; values[used++] = sy; values[used++] = rotated ? -w : w; values[used++] = h;
    };
    for (let id = 0; id < markerCount; id++) markerSprites(id, 0, 0, 1, 0, emit);
    if (renderer) spoiler = isSpoilerFree();
    return { vertices: values.subarray(0, used), width: spritesheet.naturalWidth, height: spritesheet.naturalHeight,
      atlas: [{ get image() { return markerSheetSource(spritesheet); }, x: 0, y: 0 }] };
  }
  let destroyed = false;
  let navigationSpoiler: boolean | undefined;
  if (markerCount >= 4096) source.navigationBatch = () => {
    if (destroyed || renderer) return;
    const current = isSpoilerFree();
    if (!batch || navigationSpoiler !== current) {
      batch = compileBatch();
      navigationSpoiler = current;
    }
    return batch;
  };
  let art: ReturnType<typeof createMarkerArt> | undefined, spoiler: boolean | undefined;
  let redraw: (() => void) | undefined;
  let detach: (() => void) | undefined;
  const useWorker = markerCount >= 4096 && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
    && typeof createImageBitmap === 'function' && typeof DOMMatrix !== 'undefined';
  function markerArt() {
    if (!useWorker || !redraw || destroyed) return;
    const current = isSpoilerFree();
    if (spoiler !== current) { art?.dispose(); art = undefined; viewportSprites = undefined; spoiler = current; }
    return art ??= createMarkerArt(bboxWidth, bboxHeight, spritesheet, async signal => {
      const checkpoint = createGenerationCheckpoint(signal, yieldMapTask);
      const commands = new Float64Array(spriteCapacity() * 7);
      let used = 0;
      const emit: DrawSprite = (sx, sy, w, h, x, y, _dw, _dh, rotated) => {
        commands[used++] = sx; commands[used++] = sy; commands[used++] = w; commands[used++] = h;
        commands[used++] = x; commands[used++] = y; commands[used++] = Number(rotated);
      };
      const offsets = new Uint32Array(markerCount + 1);
      for (let i = 0; i < markerCount; ++i) {
        if ((i & 63) === 0) { const pause = checkpoint(); if (pause) await pause; }
        offsets[i] = used;
        markerSprites(i, 0, 0, 1, 0, emit);
      }
      signal.throwIfAborted();
      offsets[markerCount] = used;
      const compiled = commands.subarray(0, used);
      viewportSprites = { commands: compiled, offsets };
      // The worker takes ownership of its buffer. Retain the original for
      // painting native sprites in spatial-index order during a gesture.
      return compiled.slice();
    }, () => redraw?.());
  }
  source.prepareOverview = (viewer: any, signal: AbortSignal) => {
    const osd = viewer.viewer ?? viewer, vp = osd.viewport;
    if (!signal.aborted && osd.drawer?.getSpriteRenderer && markerCount >= 4096) {
      renderer = osd.drawer.getSpriteRenderer();
      batch = compileBatch();
      return;
    }
    const context = osd.drawer?.context;
    if (signal.aborted || !context?.canvas || osd.drawer.getType?.() !== 'canvas' || !vp?.pixelFromPoint || !useWorker) return;
    redraw = () => { if (!destroyed && !signal.aborted) osd.forceRedraw(); };
    detach?.();
    const dispose = () => { redraw = undefined; art?.dispose(); };
    signal.addEventListener('abort', dispose, { once: true });
    detach = () => signal.removeEventListener('abort', dispose);
    const pixel = (x: number, y: number) => vp.pixelFromPoint(new OpenSeadragon.Point(originX + x, originY + y), true);
    const p = pixel(0, 0), px = pixel(1, 0), py = pixel(0, 1), r = OpenSeadragon.pixelDensityRatio || 1;
    return markerArt()?.prime(context, new DOMMatrix([(px.x - p.x) * r, (px.y - p.y) * r, (py.x - p.x) * r,
      (py.y - p.y) * r, p.x * r, p.y * r]));
  };
  let projected = false;
  source.__sceneFrameReady = () => !projected;
  source.hasMarkerFrame = (ctx: CanvasRenderingContext2D, item: any, viewport: any) => {
    if (!art || destroyed || spoiler !== isSpoilerFree() || canDraw?.() === false) return false;
    let ready = false;
    drawViewportArt(ctx, item, viewport, bboxWidth, bboxHeight, () => { ready = art!.matches(ctx); });
    return ready;
  };
  source.prepareMarkerFrame = (context: CanvasRenderingContext2D, item: any, viewport: any) => {
    if (!projected || !art || destroyed || spoiler !== isSpoilerFree() || canDraw?.() === false) return false;
    let pending = false;
    drawViewportArt(context, item, viewport, bboxWidth, bboxHeight, () => {
      pending = art!.preparing(context);
    });
    return pending;
  };
  source.destroy = () => { destroyed = true; releaseBatch(); detach?.(); art?.dispose(); viewportSprites = undefined; };
  source.__drawViewport = (context: CanvasRenderingContext2D, item: any, viewport: any) => {
    projected = false;
    if (destroyed || canDraw?.() === false) return true;
    return drawViewportArt(context, item, viewport, bboxWidth, bboxHeight, bounds => {
      if (drawNavigationSprites(context, source)) { projected = true; return; }
      if (renderer && batch && useSpriteBatch(bounds, bboxWidth, bboxHeight)) {
        if (spoiler !== isSpoilerFree()) { releaseBatch(); batch = compileBatch(); }
        if (renderer.draw(context, batch)) return;
      }
      if (markerArt()?.draw(context, () => {
        const current = viewport.getCenter(true), target = viewport.getCenter(false);
        return viewport.getZoom(true) !== viewport.getZoom(false) || current.x !== target.x || current.y !== target.y;
      })) return;
      // Expand for atlas hotspot offsets, replacements, and rotated wands.
      const hits = paintOrder(bounds.left - maxMarkerDim, bounds.top - maxMarkerDim,
        bounds.right + maxMarkerDim, bounds.bottom + maxMarkerDim);
      if (!viewportSprites) { drawMarkers(context, hits, 0, 0, 1, 0); return; }
      const { commands, offsets } = viewportSprites;
      const image = markerSheetSource(spritesheet);
      for (const id of hits) {
        for (let i = offsets[id]; i < offsets[id + 1]; i += 7) {
          const w = commands[i + 2], h = commands[i + 3];
          paintMarkerSprite(context, image, commands[i], commands[i + 1], w, h,
            commands[i + 4], commands[i + 5], w, h, !!commands[i + 6]);
        }
      }
    });
  };

  let downloadCount = 0;

  source.downloadTileStart = function (context: any) {
    if (destroyed) { context.fail("Marker layer removed"); return; }
    const tile = context.tile;
    const level = tile.level;
    const x = tile.x;
    const y = tile.y;

    const { bx, by, bw, bh } = tileBounds(level, x, y);
    const pad = maxMarkerDim;
    const results = index.search(bx - pad, by - pad, bx + bw + pad, by + bh + pad);

    if (downloadCount < 5) {
      console.log(
        `[MarkerTileSource] downloadTileStart: level=${level} (${x},${y}), ` +
          `bounds=(${Math.round(bx)},${Math.round(by)} ${Math.round(bw)}x${Math.round(bh)}), ` +
          `hits=${results.length}`,
      );
      downloadCount++;
      if (downloadCount === 5) console.log(`[MarkerTileSource] (suppressing further logs)`);
    }

    const canvas = document.createElement("canvas");
    canvas.width = TILE_SIZE;
    canvas.height = TILE_SIZE;
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;

    drawMarkers(ctx, results, bx, by, TILE_SIZE / bw, 1);

    // IMPORTANT: Defer context.finish to the next microtask. Calling it
    // synchronously inside downloadTileStart confuses OSD's coverage
    // tracking — OSD calls _setCoverage for the tile before _resetCoverage
    // has run for that level in the current render pass, producing the
    // "Setting coverage for a tile before its level's coverage has been
    // reset" warnings and causing DZI background tiles to "pop" to low-res.
    queueMicrotask(() => {
      context.finish(canvas, null, "image");
    });
  };

  source.downloadTileAbort = function (_context: any) {
    // No-op — canvas rendering is synchronous, finish is deferred
  };

  return source;
}
