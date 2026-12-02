import { skyOverviewRect } from './overview';
import type { MatteRect } from './matte';

declare const OpenSeadragon: any;
let nextId = 0;
export type DrawSkyOverview = (target: CanvasRenderingContext2D, rect: MatteRect) => void;

/** One decoded tile covers the opened worlds underneath their capture pyramids. */
export function attachSkyOverview(viewer: any, bitmap: ImageBitmap, captures: ReadonlyMap<string, { x: number; width: number }>, onReady: (draw?: DrawSkyOverview) => void) {
  let image: ImageBitmap | undefined = bitmap;
  let draw: DrawSkyOverview | undefined;
  let source: any, item: any;
  let disposed = false;
  const release = () => {
    image?.close();
    image = undefined;
  };
  const loaded = (event: any) => {
    if (event.tiledImage.source !== source) return;
    viewer.removeHandler('tile-loaded', loaded);
    onReady(draw);
  };
  const mount = () => {
    if (disposed || !image) return;
    const visible = [];
    for (let i = 0; i < viewer.world.getItemCount(); i++) {
      const region = captures.get(viewer.world.getItemAt(i).source?.tilesUrl);
      if (region) visible.push(region);
    }
    const rect = skyOverviewRect;
    const left = visible.length ? Math.min(...visible.map(region => region.x)) : rect.x;
    const right = visible.length ? Math.max(...visible.map(region => region.x + region.width)) : rect.x + rect.width * rect.step;
    const canvas = document.createElement('canvas');
    canvas.width = (right - left) / rect.step;
    canvas.height = rect.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Sky overview canvas unavailable');
    ctx.drawImage(image, (left - rect.x) / rect.step, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    release();
    draw = (target, tile) => {
      // drawImage clips the source and destination together. A tile crossing
      // the bottom of the panorama keeps its original underground pixels.
      target.drawImage(canvas, (tile.x - left) / rect.step, (tile.y - rect.y) / rect.step,
        tile.width * tile.step / rect.step, tile.height * tile.step / rect.step, 0, 0, tile.width, tile.height);
    };
    if (!visible.length) { onReady(draw); return; }
    source = new OpenSeadragon.TileSource({
      width: canvas.width, height: canvas.height, tileSize: Math.max(canvas.width, canvas.height), minLevel: 0, maxLevel: 0,
    });
    source.__seededSkyOverview = true;
    const id = ++nextId;
    source.getTileUrl = () => 'regular-sky-overview-' + id;
    source.downloadTileStart = (job: any) => queueMicrotask(() => job.finish(ctx, null, 'context2d'));
    viewer.addHandler('tile-loaded', loaded);
    viewer.addTiledImage({ tileSource: source, index: 0, x: left, y: rect.y, width: right - left, blendTime: 0,
      success: (event: any) => {
        item = event.item;
        if (disposed) { viewer.world.removeItem(item); return; }
        // The bitmap is already in memory. Prime it even on an underground
        // opening, independently of slow network tile jobs.
        const tile = item._getTile(0, 0, 0, OpenSeadragon.now(), source.getNumTiles(0));
        if (!tile.loaded && !tile.loading) {
          tile.loading = true;
          item._setTileLoaded(tile, ctx, null, 'context2d');
        }
      }, error: () => onReady(draw) });
  };
  const add = () => {
    try { mount(); }
    catch (error) {
      release();
      console.warn('[Sky] Overview unavailable', error);
      onReady(draw);
    }
  };
  if (viewer.isOpen()) add();
  else viewer.addOnceHandler('open', add);
  return () => {
    disposed = true;
    release();
    viewer.removeHandler('open', add);
    viewer.removeHandler('tile-loaded', loaded);
    if (item && viewer.world.getIndexOfItem(item) >= 0) viewer.world.removeItem(item);
  };
}
