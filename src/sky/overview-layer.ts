import { synchronizeSky } from '../telescope/transition-backdrop';
import { skyOverviewRect } from './overview';
import type { MatteRect } from './matte';

declare const OpenSeadragon: any;
type Captures = ReadonlyMap<string, { x: number; width: number }>;
type Paint = (rect: MatteRect) => Promise<ImageBitmap | null>;
let nextId = 0;

function captureBounds(viewer: any, captures: Captures) {
  const regions = [];
  let index = -1;
  for (let i = 0; i < viewer.world.getItemCount(); i++) {
    const region = captures.get(viewer.world.getItemAt(i).source?.tilesUrl);
    if (region) { regions.push(region); index = i; }
  }
  if (!regions.length || regions.length !== captures.size) return;
  return { left: Math.min(...regions.map(r => r.x)), right: Math.max(...regions.map(r => r.x + r.width)), index };
}

/** The neutral foreground is an ordinary opaque fallback underneath the captures.
 * Only the light contributed by the selected sky is drawn above those captures. */
export function attachSkyImage(viewer: any, bitmap: ImageBitmap, captures: Captures, paint?: Paint,
  presented?: () => void, current?: () => boolean) {
  const rect = skyOverviewRect;
  const id = ++nextId;
  let item: any, disposed = false, published = false;
  const retries = new Map<any, { delay: number; timer: ReturnType<typeof setTimeout> }>();
  let stopWaiting: (() => void) | undefined;
  let image: ImageBitmap | undefined = bitmap;

  function mount() {
    const bounds = captureBounds(viewer, captures);
    if (!bounds || disposed || !image) return;
    viewer.world.removeHandler('add-item', mount);
    viewer.removeHandler('open', mount);
    const { left, right, index } = bounds;
    const width = right - left, height = rect.height * rect.step;
    const maxLevel = Math.ceil(Math.log2(Math.max(width, height)));
    const overviewLevel = maxLevel - Math.log2(rect.step);
    const minLevel = Math.max(0, maxLevel - 9);
    const source = new OpenSeadragon.TileSource({ width, height, tileSize: 512, tileOverlap: 1,
      minLevel, maxLevel: paint ? maxLevel : overviewLevel });
    // The neutral image ends at 1:64. Its DZI scale still refers to world pixels.
    source.getLevelScale = (level: number) => 2 ** (level - maxLevel);
    source.__seededSkyOverview = true;
    source.__seededSkyDetail = !!paint;
    let fallback = false;
    source.__completeSky = () => published && !disposed && !fallback && current?.();
    source.hasTransparency = () => false;
    source.getTileUrl = (level: number, x: number, y: number) => `sky-${id}/${level}/${x}_${y}`;
    function tileRect(tile: any): MatteRect {
      const step = 2 ** (maxLevel - tile.level);
      const pixels = source.getTileBounds(tile.level, tile.x, tile.y, true);
      return { x: left + (512 * tile.x - (tile.x ? 1 : 0)) * step,
        y: rect.y + (512 * tile.y - (tile.y ? 1 : 0)) * step, step,
        width: Math.ceil(pixels.width), height: Math.ceil(pixels.height) };
    }
    function canvas(r: Pick<MatteRect, 'width' | 'height'>) {
      const c = document.createElement('canvas');
      c.width = r.width; c.height = r.height;
      // Alpha in the worker bitmap is sky coverage. Over black this produces
      // precisely the premultiplied RGB to add to Noita's neutral capture.
      return c.getContext('2d', { alpha: false })!;
    }
    function overview(r: MatteRect) {
      const ctx = canvas(r);
      ctx.drawImage(image!, (r.x - rect.x) / rect.step, (r.y - rect.y) / rect.step,
        r.width * r.step / rect.step, r.height * r.step / rect.step, 0, 0, r.width, r.height);
      return ctx;
    }
    let empty: CanvasRenderingContext2D | undefined;
    function finishRemoved(job: any) {
      // OSD can finish a queued job after its image was removed. Complete
      // the old job without reporting a spurious capture download failure.
      empty ??= canvas({ width: 1, height: 1 });
      job.finish(empty, null, 'context2d');
    }
    function retryDetail(tile: any) {
      clearTimeout(retries.get(tile)?.timer);
      const delay = Math.min(30000, (retries.get(tile)?.delay ?? 500) * 2);
      const retry = { delay, timer: setTimeout(() => {
        if (disposed) return;
        // Only this sky source owns the fallback. Static capture caches are
        // independent, including the fine foreground bordering this tile.
        tile.unload(true);
        item.redraw();
      }, delay) };
      retries.set(tile, retry);
    }
    source.downloadTileStart = async (job: any) => {
      const r = tileRect(job.tile);
      let detail: ImageBitmap | null = null;
      try {
        if (!image) { finishRemoved(job); return; }
        if (!paint || r.step >= rect.step) { job.finish(overview(r), null, 'context2d'); return; }
        detail = await paint(r);
        if (job.userData.aborted) return;
        if (!image) { finishRemoved(job); return; }
        const ctx = canvas(r);
        if (detail) ctx.drawImage(detail, 0, 0);
        clearTimeout(retries.get(job.tile)?.timer);
        retries.delete(job.tile);
        job.finish(ctx, null, 'context2d');
      } catch (error) {
        if (job.userData.aborted) return;
        if (!image) { finishRemoved(job); return; }
        fallback = true;
        job.finish(overview(r), null, 'context2d');
        if (!(error instanceof DOMException && error.name === 'AbortError')) retryDetail(job.tile);
      } finally { detail?.close(); }
    };
    source.downloadTileAbort = (job: any) => { job.userData.aborted = true; };

    const coarse = new Set<any>();
    function publish() {
      if (disposed || published || !item || coarse.size) return;
      // At native zoom, wait for the correctly masked edges at this camera.
      const pixelSize = Math.abs(viewer.viewport.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(rect.step, 0), true).x);
      if (item.getDrawArea() && pixelSize * OpenSeadragon.pixelDensityRatio > 1 && !item.getFullyLoaded()) return;
      // On a costly stationary switch the complete panorama can join the
      // terrain draw. Recheck tile coverage if a camera change releases it.
      if (synchronizeSky(viewer, publish)) return;
      published = true;
      stopWaiting?.();
      item.setOpacity(1);
      presented?.();
    }
    function tileLoaded(event: any) {
      if (!coarse.has(event.tile)) return;
      // OSD raises tile-loaded before the drawer can draw it.
      void event.promise.then(() => { coarse.delete(event.tile); publish(); });
    }

    viewer.addTiledImage({ tileSource: source, x: left, y: rect.y, width, index: paint ? index + 1 : 0,
      opacity: paint ? 0 : 1, preload: true, blendTime: 0, compositeOperation: paint ? 'lighter' : 'source-over',
      success: (e: any) => {
        item = e.item;
        if (disposed) { viewer.world.removeItem(item); return; }
        if (paint) {
          // The base fallback can be inserted while addTiledImage is queued.
          // Recheck stacking when this source actually enters the world.
          const ownIndex = viewer.world.getIndexOfItem(item);
          const lastCapture = captureBounds(viewer, captures)?.index ?? index;
          viewer.world.setItemIndex(item, ownIndex < lastCapture ? lastCapture : lastCapture + 1);
          item.addHandler('fully-loaded-change', publish);
          viewer.addHandler('viewport-change', publish);
          viewer.addHandler('tile-loaded', tileLoaded);
          stopWaiting = () => {
            item.removeHandler('fully-loaded-change', publish);
            viewer.removeHandler('viewport-change', publish);
            viewer.removeHandler('tile-loaded', tileLoaded);
          };
        }
        // These few small tiles all come from one already-decoded panorama.
        // Prime them independently of terrain downloads and the OSD job limit.
        for (let level = minLevel; level <= overviewLevel; level++) {
          const count = source.getNumTiles(level);
          for (let y = 0; y < count.y; y++) for (let x = 0; x < count.x; x++) {
            const tile = item._getTile(x, y, level, OpenSeadragon.now(), count);
            if (tile.loaded) continue;
            if (paint) coarse.add(tile);
            if (!tile.loading) {
              tile.loading = true;
              item._setTileLoaded(tile, overview(tileRect(tile)), null, 'context2d');
            }
          }
        }
        if (paint) publish();
      }, error: () => { if (!disposed) console.warn('[Sky] Cannot add sky image'); },
    });
  }
  // OSD can be open before the selected capture's add-item event.
  viewer.world.addHandler('add-item', mount);
  viewer.addHandler('open', mount);
  mount();
  return () => {
    disposed = true;
    stopWaiting?.();
    for (const { timer } of retries.values()) clearTimeout(timer);
    retries.clear();
    viewer.world.removeHandler('add-item', mount);
    viewer.removeHandler('open', mount);
    if (item && viewer.world.getIndexOfItem(item) >= 0) viewer.world.removeItem(item);
    image?.close();
    image = undefined;
  };
}
