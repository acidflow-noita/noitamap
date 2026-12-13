import type { ImageJob } from "openseadragon";

declare const OpenSeadragon: any;

function worldPixelsPerDisplayPixel(viewport: any, current: boolean): number {
  const density = OpenSeadragon.pixelDensityRatio || globalThis.devicePixelRatio || 1;
  const pitch = Math.abs(viewport.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), current).x) * density;
  return pitch > 0 && Number.isFinite(pitch) ? 1 / pitch : NaN;
}

/** Sample fresh views on a world-aligned grid at display or game resolution. */
export function terrainViewportScale(viewport: any, current = true): number {
  return Math.max(1, 2 ** Math.floor(Math.log2(worldPixelsPerDisplayPixel(viewport, current))));
}

/** A retained sample may bridge one zoom level, up to two physical pixels.
 * Original game pixels can be enlarged at every zoom. */
export function terrainTransitionScale(viewport: any): number {
  return Math.max(1, 2 * worldPixelsPerDisplayPixel(viewport, true));
}

/** Request the level nearest the destination zoom first. OSD's default instead
 * prioritizes a coarse overview, producing a blurry-to-sharp sequence on every
 * uncached zoom, including static map images. Existing cached tiles still draw. */
export const PIXEL_MAP_DRAW_OPTIONS = {
  immediateRender: true,
  imageSmoothingEnabled: false,
  blendTime: 0,
  // Pixel maps already have overlapping static tiles and aligned terrain edges.
  // OSD 6.1's additional >110% edge-smoothing pass copies a translated source
  // rectangle beyond its sketch canvas. Avoid this zoom-dependent canvas copy,
  // which can drop terrain on some Canvas2D backends, and keep nearest pixels.
  smoothTileEdgesMinZoom: Infinity,
  // One request per frame takes ~0.7s to refill an FHD view even when every
  // requested image is already in the terrain cache. Cached copies can enter
  // immediately; generated cold tiles wait in admission before any OSD timeout.
  maxTilesPerFrame: 16,
};

/** Losing the display canvas clears both the pixels and the 2D drawing state.
 * OSD may already consider every tile loaded when the browser restores it. */
export function installCanvasRecovery(viewer: any): void {
  const surface = viewer.drawer?.canvas;
  if (!surface?.addEventListener) return;
  const restored = () => {
    const drawer = viewer.drawer;
    if (drawer?.canvas !== surface || !drawer.context) return;
    drawer.context.imageSmoothingEnabled = PIXEL_MAP_DRAW_OPTIONS.imageSmoothingEnabled;
    viewer.forceRedraw();
  };
  surface.addEventListener('contextrestored', restored);
  viewer.addOnceHandler('before-destroy', () => surface.removeEventListener('contextrestored', restored));
}

/** Generated terrain has exact, non-overlapping transparent tile footprints.
 * CanvasDrawer's synthetic one-pixel overlap clears pixels from its neighbor;
 * fractional clear/draw rectangles then leave seams even with every tile ready.
 * Round shared physical-pixel edges, not each tile's width independently. The
 * WebGL drawer uses positionedBounds directly and needs no canvas adjustment. */
export function alignTerrainTileEdges(item: any, tile: any): void {
  if (!(item.source?.__instantTerrain || item.source?.__biomeBg) || item.source.tileOverlap
    || item.getDrawer?.()?.getType?.() !== 'canvas'
    || item.getRotation(true) % 360 || item.viewport.getRotation(true) % 360) return;
  const density = (typeof OpenSeadragon !== 'undefined' && OpenSeadragon.pixelDensityRatio)
    || globalThis.devicePixelRatio || 1;
  const bounds = tile.positionedBounds;
  const start = item.viewport.pixelFromPointNoRotate(bounds.getTopLeft(), true);
  const end = item.viewport.pixelFromPointNoRotate(bounds.getBottomRight(), true);
  const left = Math.round(start.x * density), top = Math.round(start.y * density);
  const right = Math.round(end.x * density), bottom = Math.round(end.y * density);
  tile.position.x = left / density;
  tile.position.y = top / density;
  tile.size.x = (right - left) / density;
  tile.size.y = (bottom - top) / density;
}

/** Filter only reductions of the already area-sampled terrain tiles. Enlarging
 * a cached tile must retain sharp pixels while its finer replacement loads.
 * OSD saves/restores this state around each tile in either drawing context. */
export function smoothInstantTile(event: any): void {
  if (!event.tiledImage?.source?.__instantTerrain || !event.context) return;
  const renderedWidth = event.rendered?.canvas?.width;
  const sourceWidth = event.tile.sourceBounds
    ? Math.min(event.tile.sourceBounds.width, renderedWidth ?? Infinity)
    : renderedWidth;
  const density = (typeof OpenSeadragon !== 'undefined' && OpenSeadragon.pixelDensityRatio)
    || globalThis.devicePixelRatio || 1;
  const displayWidth = event.tile.size?.x * density;
  event.context.imageSmoothingEnabled = Number.isFinite(sourceWidth)
    && Number.isFinite(displayWidth) && displayWidth < sourceWidth;
  event.context.imageSmoothingQuality = 'low';
}

export async function loadRasterTile(job: ImageJob, read: (signal: AbortSignal) => Promise<Blob>) {
  const request = new AbortController();
  // OSD's TileSource.downloadTileAbort calls userData.request.abort().
  job.userData.request = request;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(job.timeout)]);
    const blob = await read(signal);
    if (job.jobId && job.userData.request === request && !request.signal.aborted)
      job.finish(blob, null, 'rasterBlob');
  } catch (error) {
    if (job.jobId && job.userData.request === request && !request.signal.aborted)
      job.fail(String(error), null);
  } finally {
    if (job.userData.request === request) delete job.userData.request;
  }
}
