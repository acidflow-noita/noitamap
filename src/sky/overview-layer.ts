import { skyOverviewRect } from './overview';

declare const OpenSeadragon: any;
let nextId = 0;

/** One decoded tile covers the opened worlds underneath their capture pyramids. */
export function attachSkyOverview(viewer: any, bitmap: ImageBitmap, captures: ReadonlyMap<string, { x: number; width: number }>, onReady: () => void) {
  let image: ImageBitmap | undefined = bitmap;
  let source: any, item: any;
  let disposed = false;
  const release = () => {
    image?.close();
    image = undefined;
  };
  const loaded = (event: any) => {
    if (event.tiledImage.source !== source) return;
    viewer.removeHandler('tile-loaded', loaded);
    onReady();
  };
  const mount = () => {
    if (disposed || !image) return;
    const visible = [];
    for (let i = 0; i < viewer.world.getItemCount(); i++) {
      const region = captures.get(viewer.world.getItemAt(i).source?.tilesUrl);
      if (region) visible.push(region);
    }
    if (!visible.length) { release(); onReady(); return; }
    const left = Math.min(...visible.map(region => region.x)), right = Math.max(...visible.map(region => region.x + region.width));
    const rect = skyOverviewRect;
    const canvas = document.createElement('canvas');
    canvas.width = (right - left) / rect.step;
    canvas.height = rect.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Sky overview canvas unavailable');
    ctx.drawImage(image, (left - rect.x) / rect.step, 0, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    release();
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
      }, error: onReady });
  };
  const add = () => {
    try { mount(); }
    catch (error) {
      release();
      console.warn('[Sky] Overview unavailable', error);
      onReady();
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
