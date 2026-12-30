declare const OpenSeadragon: any;
import { desktopInput } from './telescope/desktop-input';
import { flyingToPOI, type FlightCamera } from './poi-flight';
import { isConstrainedConnection } from './map-connection';

type Entry = { item: any; tile: any; bytes: number; recent?: boolean; secondary?: boolean };
type Detail = [level: number, x: number, y: number];
const recentLimit = 8;

/** Keep a small, complete image behind static and baked DZI detail. OSD's
 * immediateRender can finish a close view without ever loading its overview,
 * and its cache eviction uses the incoming image's cutoff, not the old one's. */
export function installStaticBackgroundResidency(viewer: any, options: { maxBytes?: number } = {}): () => void {
  const cache = viewer.tileCache;
  if (!cache || typeof cache._freeOldRecordRoutine !== 'function') return () => {};
  const maxBytes = Math.max(0, options.maxBytes ?? 24 * 1024 * 1024);
  const images = new Map<any, Entry[]>(), pinned = new Set<any>(), active = new Set<any>();
  const cameraImages = new Set<any>();
  const recent = new Map<any, Detail[]>();
  const destination = new Map<any, any>();
  const loadingDestination = new Map<any, any>();
  const ahead = new Map<any, any>();
  let queue: Entry[] = [], bytes = 0, disposed = false, scheduled = false;
  const originalFree = cache._freeOldRecordRoutine;
  const protectedFree = function(this: any, ...args: any[]) {
    // Keep the bounded overview pixels even while a different source adds
    // data between draw passes.
    const flags = [...pinned].map(tile => [tile, tile.beingDrawn] as const);
    // An incoming sky is transparent until its visible detail is complete.
    // OSD cannot mark those tiles as drawn yet. A crowded camera can evict
    // the first tiles before the last arrive, blocking the swap indefinitely.
    // Protect only the current camera level while it is waiting to be shown.
    if (this.numCachesLoaded?.() > this._maxCacheItemCount) {
      visitCamera(true, (item, level, x, y) => {
        const tile = item.tilesMatrix[level]?.[x]?.[y];
        if (tile?.loaded && !tile.beingDrawn) flags.push([tile, tile.beingDrawn]);
        return true;
      }, true);
    }
    for (const [tile] of flags) tile.beingDrawn = true;
    try { return originalFree.apply(this, args); }
    finally { for (const [tile, drawn] of flags) tile.beingDrawn = drawn; }
  };
  cache._freeOldRecordRoutine = protectedFree;

  // The first Canvas2D copy can synchronously wait for the browser's GPU
  // process. Start downloads immediately, but let OSD convert early captures
  // once the compositor is delivering frames. A throttled embed may never
  // receive a frame even while the document reports itself visible.
  let openingFrame: Promise<void> | undefined, releaseOpening: (() => void) | undefined;
  if (!document.hidden && viewer.drawer?.getType?.() === 'canvas' && typeof requestAnimationFrame === 'function') {
    openingFrame = new Promise<void>(resolve => {
      const frame = requestAnimationFrame(() => releaseOpening?.());
      const timeout = setTimeout(() => releaseOpening?.(), 500);
      releaseOpening = () => {
        cancelAnimationFrame(frame);
        clearTimeout(timeout);
        openingFrame = undefined;
        releaseOpening = undefined;
        resolve();
      };
    });
  }

  // Keep coordinates only. OSD owns the decoded images and the browser owns
  // their versioned HTTP responses. A closed tab loses OSD's decoded cache.
  const historyKey = (source: any) => 'noitamap-recent-tiles:' + source.tilesUrl;
  function rememberDetails(): void {
    for (const item of images.keys()) {
      const source = item.source;
      if (!source.queryParams || !source.tilesUrl || !item.getDrawArea()) continue;
      const tiles = (cache.getLoadedTilesFor(item) as any[])
        .filter(tile => tile.loaded && tile.level > source.getClosestLevel() + 2)
        .sort((a, b) => b.level - a.level || b.lastTouchTime - a.lastTouchTime)
        .slice(0, recentLimit).map(tile => [tile.level, tile.x, tile.y]);
      if (!tiles.length) continue;
      try { localStorage.setItem(historyKey(source), JSON.stringify([source.queryParams, tiles])); }
      catch { /* Storage is optional. */ }
    }
  }
  const onHidden = () => {
    if (!document.hidden) return;
    releaseOpening?.();
    rememberDetails();
  };
  function restoreDetails(): void {
    for (const [item, details] of recent) {
      const area = item.getDrawArea();
      if (!area || !item.getFullyLoaded() || !item.lastDrawn?.length) continue;
      recent.delete(item);
      const drawnLevel = Math.max(...item.lastDrawn.map((entry: any) => entry.tile.level));
      const source = item.source;
      for (const address of details) {
        if (!Array.isArray(address) || address.length !== 3 || !address.every(Number.isSafeInteger)) continue;
        const [level, x, y] = address;
        if (level <= drawnLevel || level > source.maxLevel || x < 0 || y < 0) continue;
        const count = source.getNumTiles(level);
        if (x >= count.x || y >= count.y || !area.intersection(source.getTileBounds(level, x, y))) continue;
        const tile = item._getTile(x, y, level, OpenSeadragon.now(), count);
        queue.push({ item, tile, bytes: 0, recent: true });
      }
    }
  }

  // OSD chooses detail levels from the displayed zoom, even when it loads
  // tile coordinates from the destination. Request the destination level
  // explicitly so a zoom never has to enlarge the static overview to start it.
  function cameraLevel(item: any, current: boolean, ratio = 1) {
    const source = item.source;
    const pitch = viewer.viewport.deltaPixelsFromPointsNoRotate(source.getPixelRatio(source.maxLevel), current).x
      * item.getBoundsNoRotate(true).width / ratio;
    const downsample = Math.max(0, Math.ceil(Math.log2(item.minPixelRatio / pitch)));
    return Math.max(item.savedCutOffLevel, source.minLevel, source.maxLevel - downsample);
  }
  function visitCamera(current: boolean, visit: (item: any, level: number, x: number, y: number) => boolean,
    incomingSky = false, includeBaked = false) {
    const layers = includeBaked ? new Set([...cameraImages, ...images.keys()]) : cameraImages;
    for (const item of layers) {
      const source = item.source;
      if (incomingSky ? (!source.__seededSkyDetail || item.opacity) : !item.opacity) continue;
      const area = current ? item.getDrawArea() : item.getLoadArea();
      if (!area) continue;
      const level = cameraLevel(item, current);
      if (!item._visitTiles(level, area, (x: number, y: number) => visit(item, level, x, y))) return false;
    }
    return true;
  }
  function queueVisible(item: any, level: number, x: number, y: number) {
    const tile = item._getTile(x, y, level, OpenSeadragon.now(), item.source.getNumTiles(level));
    if (ahead.delete(tile) && tile.loading) loadingDestination.set(tile, item);
    if (tile.exists && !tile.loaded && !tile.loading) destination.set(tile, item);
    return true;
  }
  // A POI flight already knows its final camera. Use the ordinary tile
  // loader and its cache, including the exact baked publication and mask.
  function prepareFlight(target: FlightCamera) {
    previous = projected = undefined;
    const vp = viewer.viewport;
    if (!vp.getContainerSize || vp.getFlip?.() || vp.getRotation?.(true) || !OpenSeadragon.Rect) return;
    const size = vp.getContainerSize(), width = 1 / target.zoom, height = width * size.y / size.x;
    if (!(width > 0 && height > 0 && Number.isFinite(width + height))) return;
    const bounds = new OpenSeadragon.Rect(target.x - width / 2, target.y - height / 2, width, height);
    const queued = new Set<any>();
    for (const item of new Set([...images.keys(), ...cameraImages])) {
      if (!item.opacity || !item._viewportToTiledImageRectangle || !item.getClippedBounds) continue;
      const area = item._viewportToTiledImageRectangle(bounds).intersection(
        item._viewportToTiledImageRectangle(item.getClippedBounds(true)));
      if (!area) continue;
      const source = item.source;
      const pitch = vp.deltaPixelsFromPointsNoRotate(source.getPixelRatio(source.maxLevel), true).x *
        item.getBoundsNoRotate(true).width * target.zoom / vp.getZoom(true);
      const level = Math.max(item.savedCutOffLevel, source.minLevel,
        source.maxLevel - Math.max(0, Math.ceil(Math.log2(item.minPixelRatio / pitch))));
      item._visitTiles(level, area, (x: number, y: number) => {
        queueVisible(item, level, x, y);
        const tile = item.tilesMatrix[level]?.[x]?.[y];
        if (destination.has(tile)) queued.add(tile);
        return true;
      });
    }
    if (queued.size) schedule();
    return () => { for (const tile of queued) destination.delete(tile); };
  }
  // Successive inputs can extend past the current target. Require two
  // consistent steps before borrowing spare loader slots.
  let previous: { x: number; y: number; width: number; height: number; time: number; dx: number; dy: number; expanding: boolean } | undefined;
  let projected: { x: number; y: number; width: number; height: number; slots: number; ratio: number } | undefined;
  function predictCamera() {
    const vp = viewer.viewport, prior = previous;
    previous = undefined;
    if (!desktop || document.hidden || isConstrainedConnection() || flyingToPOI(vp) ||
        vp.getFlip?.() || vp.getRotation?.(false) || !vp.getBounds) return;
    const { width, height } = vp.getBounds(false), size = vp.getContainerSize();
    const maxWidth = Math.min(5632, size.x * 3.5), maxHeight = 3168;
    if (!(width > 0 && height > 0 && width <= maxWidth && height <= maxHeight)) return;
    const { x, y } = vp.getCenter(false), time = performance.now();
    if (prior && prior.width === width && prior.height === height && prior.x === x && prior.y === y) {
      previous = prior;
      return;
    }
    const sample = { x, y, width, height, time, dx: 0, dy: 0, expanding: false };
    previous = sample;
    if (!prior || time - prior.time > 150) return;
    const dx = x - prior.x, dy = y - prior.y;
    // A stationary pointer can still expose an entire new ring of tiles.
    // Extrapolate the zoom itself, with a hard cap on linear growth. Only
    // act on consecutive expanding samples, never on a single input.
    const step = time - prior.time;
    const grow = width / prior.width;
    if (Math.abs(dx) >= width * .8 || Math.abs(dy) >= height * .8) return;
    const pan = Math.abs(dx) > Math.abs(width - prior.width) / 2 + width / size.x ||
      Math.abs(dy) > Math.abs(height - prior.height) / 2 + height / size.y;
    sample.expanding = grow > 1.002 && grow < 1.35;
    if (pan) { sample.dx = dx; sample.dy = dy; }
    const expanding = sample.expanding && prior.expanding;
    const zoomOnly = expanding && !pan && !prior.dx && !prior.dy;
    if (!zoomOnly && (!pan || prior.dx * dx + prior.dy * dy <= 0)) return;
    const travel = Math.max(Math.abs(dx), Math.abs(dy));
    // A gentle zoom-out during a pan exposes both a new row and a new
    // column. Give those requests the zoom lead while motion is steady.
    const steady = zoomOnly || (expanding && grow < 1.05 && Math.abs(dx) * 16 <= width && Math.abs(dy) * 16 <= height);
    // A slow draw must not collapse the prediction while a zoom-out
    // exposes new tiles. Keep both the time and distance limits on pans.
    const frames = (steady ? 360 : 270) / Math.max(1, step);
    const lead = Math.min(steady ? 21 : 14, Math.max(expanding ? 8 : 0, frames), 1280 / Math.max(1, travel));
    // OSD interpolates inverse width. A steady diagonal zoom can cross
    // the detail threshold before the current row of tiles finishes.
    // Stay inside the next level and bound the predicted rectangle.
    const wideSweep = pan && grow < 1.1 && travel * 8 <= width;
    const factor = expanding ? 1 / Math.max(wideSweep ? 1 / 5 : 1 / 3, 1 - lead * (grow - 1)) : 1;
    const crossing = expanding && (steady || wideSweep) && grow < 1.1 && width * factor > 2 * size.x;
    const limit = crossing ? maxWidth : Math.max(width, size.x * 1.3);
    const ratio = Math.min(factor, limit / width, (crossing ? maxHeight : Math.max(2304, height)) / height);
    // A simultaneous pan advances the center independently of the zoom.
    // Let the search rectangle expand even when the pointer travels faster
    // than the expanding viewport edge.
    const reach = zoomOnly ? Math.min(lead, (ratio - 1) / (1 - 1 / grow)) : lead;
    const slots = crossing ? 16 : expanding || width > 1280 ? 8 : travel > 64 ? 4 : 2;
    if (ahead.size >= slots + 4) return;
    // Include the trailing corner of a diagonal sweep.
    const trail = !expanding && dx && dy ? Math.min(3, lead * .25) : 0;
    return { slots, x: x + (reach - trail / 2) * dx, y: y + (reach - trail / 2) * dy, ratio,
      width: width * ratio + trail * Math.abs(dx), height: height * ratio + trail * Math.abs(dy) };
  }
  function showingGeneratedTerrain() {
    let generated = false;
    for (let i = 0; i < viewer.world.getItemCount(); i++) {
      const item = viewer.world.getItemAt(i), src = item.source;
      if (src.__bakedDzi) return false;
      if (item.opacity && src.__instantViewport && src.canPresentTerrain?.()) generated = true;
    }
    return generated;
  }
  function loadAhead(view: NonNullable<typeof projected>) {
    if (destination.size || loadingDestination.size >= 6 || flyingToPOI(viewer.viewport)) return;
    if (!showingGeneratedTerrain()) return;
    const rect = new OpenSeadragon.Rect(view.x - view.width / 2, view.y - view.height / 2, view.width, view.height);
    const candidates: { tile: any; item: any; distance: number }[] = [];
    for (const item of cameraImages) {
      const source = item.source;
      if ((!source.__staticBackground && !source.__seededSkyDetail) || !item.opacity) continue;
      const level = cameraLevel(item, false, view.ratio);
      if (level < source.maxLevel - 1) continue;
      const target = item._viewportToTiledImageRectangle(rect);
      const area = target.intersection(item._viewportToTiledImageRectangle(item.getClippedBounds(true)));
      if (!area) continue;
      const count = source.getNumTiles(level), center = target.getCenter();
      item._visitTiles(level, area, (x: number, y: number) => {
        const tile = item._getTile(x, y, level, OpenSeadragon.now(), count);
        if (tile.exists && !tile.loaded && !tile.loading)
          candidates.push({ item, tile, distance: tile.bounds.getCenter().distanceTo(center) });
        return true;
      });
    }
    // Sky cutouts come from a local worker. Budget them separately so the
    // mask arrives with its foreground without blocking network downloads.
    let masks = 0;
    for (const owner of ahead.values()) if (owner.source.__seededSkyDetail) masks++;
    const maskLimit = view.slots === 16 ? 8 : 4;
    for (const { tile, item } of candidates.sort((a, b) => a.distance - b.distance)) {
      const mask = item.source.__seededSkyDetail;
      if (mask ? masks >= maskLimit : ahead.size - masks >= view.slots) continue;
      const loader = item._imageLoader;
      if (!loader.canAcceptNewJob() ||
          (loader.jobLimit && loader.jobsInProgress + 1 >= loader.jobLimit)) break;
      if (item._tryFindTileCacheRecord(tile)) continue;
      if (mask) masks++;
      ahead.set(tile, item);
      try { item._loadTile(tile, OpenSeadragon.now()); }
      catch {
        // Leave a failed prediction retryable on an actual visit.
        ahead.delete(tile); tile.loading = false;
      }
    }
  }
  let cameraScheduled = false;
  function prepareCamera() {
    if (cameraScheduled || disposed) return;
    cameraScheduled = true;
    queueMicrotask(() => {
      cameraScheduled = false;
      if (disposed || flyingToPOI(viewer.viewport)) return;
      destination.clear();
      visitCamera(false, queueVisible);
      projected = predictCamera();
      if (destination.size || projected) schedule();
    });
  }
  function cameraReady(current = true) {
    const ready = visitCamera(current, (item, level, x, y) => {
      const tile = item.tilesMatrix[level]?.[x]?.[y];
      // A missing tile has exhausted OSD's retries. It must not prevent
      // navigation through the rest of the map.
      return !!tile && (tile.loaded || !tile.exists);
    });
    // Version refreshes and evictions can replace tiles after the input event.
    if (!ready) prepareCamera();
    return ready;
  }

  // The closest level already spans the entire capture. While the toolbar
  // modules arrive, reserve the second overview without competing for the
  // same bandwidth. Camera requests always bypass this background queue.
  let releaseOverview: (() => void) | undefined;
  let restoring = false;
  let wideOpening = false;
  const desktop = typeof navigator !== 'undefined' && desktopInput(navigator);
  const navbar = document.querySelector('.mapNavbar[data-navbar-loading]');
  if (navbar && typeof MutationObserver !== 'undefined') {
    const events = ['pointerdown', 'wheel', 'keydown', 'touchstart'];
    const resume = () => {
      if (!releaseOverview) return;
      releaseOverview = undefined;
      clearTimeout(timer);
      observer.disconnect();
      for (const name of events) window.removeEventListener(name, resume, true);
      viewer.removeHandler('terrain-ready', ready);
      viewer.removeHandler('tile-load-failed', resume);
      schedule();
    };
    releaseOverview = resume;
    // The baked renderer can signal terrain-ready before the last
    // transparent tiles are drawn. Leave those requests a head start.
    const ready = () => {
      if (!wideOpening) { resume(); return; }
      clearTimeout(timer);
      timer = setTimeout(resume, 750);
    };
    // A slow download can outlast toolbar startup. Bound the wait even
    // if generation fails. Input and missing tiles release it immediately.
    let timer = setTimeout(() => {
      if (wideOpening) timer = setTimeout(resume, 9000);
      else resume();
    }, 2600);
    const observer = new MutationObserver(() => {
      if (!restoring && !wideOpening && !navbar.hasAttribute('data-navbar-loading')) resume();
    });
    observer.observe(navbar, { attributes: true, attributeFilter: ['data-navbar-loading'] });
    for (const name of events) window.addEventListener(name, resume, { capture: true, passive: true });
    viewer.addHandler('terrain-ready', ready);
    viewer.addHandler('tile-load-failed', resume);
  }

  function pump(): void {
    scheduled = false;
    if (disposed) return;
    // Mask tiles are painted by a local worker. Let it run while the browser
    // fetches the capture tiles for the same destination.
    let masks = 0;
    for (const owner of loadingDestination.values()) if (owner.source.__seededSkyDetail) masks++;
    let captures = loadingDestination.size - masks;
    // While crossing zoom levels, reserve the first loader batch for the
    // destination. Paint its sky masks in parallel with the capture fetches.
    // This only admits visible tiles, never additional speculative work.
    const navigating = destination.size > 0 && desktop && !releaseOverview &&
      !isConstrainedConnection() && showingGeneratedTerrain();
    const maskLimit = navigating ? 12 : 4;
    for (const [tile, item] of destination) {
      if (item._imageLoader.canAcceptNewJob?.() === false) break;
      const mask = item.source.__seededSkyDetail;
      // One level above the pinned overviews a whole Regular map needs
      // 45 tiles, plus another 45 for a baked overlay. Start the
      // visible set together so OSD sees loading coverage and skips both
      // intermediate levels. The one-tile fallback stays in the queue.
      const wide = releaseOverview && !mask && (item.source.__staticBackground || item.source.__bakedDzi) &&
        tile.level === item.source.getClosestLevel() + 3;
      if (wide) wideOpening = true;
      const fullBatch = desktop && (releaseOverview || navigating) && item.source.__staticBackground;
      const limit = wide ? 96 : fullBatch ? (navigating ? 24 : 16) : 8;
      if (mask ? masks >= maskLimit : captures >= limit && !pinned.has(tile)) continue;
      destination.delete(tile);
      if (!tile.exists || tile.loaded || tile.loading || item._tryFindTileCacheRecord(tile)) continue;
      if (mask) masks++; else captures++;
      loadingDestination.set(tile, item);
      item._loadTile(tile, OpenSeadragon.now());
    }
    if (recent.size) restoreDetails();
    while (active.size < 2 && queue.length) {
      const next = releaseOverview ? queue.findIndex(entry => !entry.secondary) : 0;
      if (next < 0) break;
      const entry = next === 0 ? queue.shift()! : queue.splice(next, 1)[0];
      const { item, tile } = entry;
      if (!images.has(item) || tile.loaded || tile.loading || !tile.exists) continue;
      if (entry.recent && !item.getDrawArea()?.intersection?.(tile.bounds)) continue;
      // OSD clears its waiting download queue during camera updates without a
      // tile completion event. Keep our work here until it can start directly.
      if (item._imageLoader.canAcceptNewJob?.() === false) {
        queue.unshift(entry);
        break;
      }
      active.add(tile);
      try { item._loadTile(tile, OpenSeadragon.now()); }
      catch (error) {
        active.delete(tile);
        tile.loading = false;
        console.warn('[Static background] Overview tile could not start:', error);
      }
    }
    if (projected) {
      const view = projected;
      projected = undefined;
      loadAhead(view);
    }
  }
  function schedule(): void {
    if (disposed || scheduled) return;
    scheduled = true;
    queueMicrotask(pump);
  }
  function settled({ tile }: any): void {
    active.delete(tile);
    ahead.delete(tile);
    loadingDestination.delete(tile);
    if (destination.size || queue.length || recent.size) schedule();
  }
  function decodeStaticTile({ tile, tiledImage }: any): Promise<void> | undefined {
    if (!tiledImage.source.__staticBackground && !tiledImage.source.__bakedDzi) return;
    const record = tile.getCache(tile.originalCacheKey);
    if (openingFrame && tiledImage.source.__staticBackground && record?.type === 'rasterBlob' && !document.hidden)
      return openingFrame;
    if (record?.type !== 'image' || typeof record.data?.decode !== 'function') return;
    // On Firefox a loaded WebP can still be compressed. OSD's canvas drawer
    // immediately copies it into a 2D context after tile invalidation finishes.
    return record.data.decode().catch(() => {});
  }
  const restoreSelection = new Map<any, () => void>();
  function prioritizeDestination(item: any) {
    const compare = item._compareTiles;
    if (!desktop || typeof compare !== 'function') return;
    // OSD combines the current zoom with the destination bounds. During a
    // zoom-out it can queue a screen of extra detail just before discarding
    // that level. Keep drawing everything cached and defer only new requests.
    const select = function(this: any, best: any, tile: any, count: number) {
      if (loadingDestination.size && !releaseOverview &&
          viewer.viewport.getZoom(false) < viewer.viewport.getZoom(true) &&
          tile.level > cameraLevel(item, false) &&
          !flyingToPOI(viewer.viewport) && !isConstrainedConnection() && showingGeneratedTerrain()) {
        return best;
      }
      return compare.call(this, best, tile, count);
    };
    item._compareTiles = select;
    restoreSelection.set(item, () => { if (item._compareTiles === select) item._compareTiles = compare; });
  }
  function add({ item }: any): void {
    // AppOSD's later add-item handler identifies static base sources; the baked
    // loader tags daily/previous-daily sources in its success callback. Wait for
    // both to apply asset versions before materializing any tile URL.
    queueMicrotask(() => {
      if (disposed || viewer.world.getIndexOfItem(item) < 0) return;
      const source = item.source, entries: Entry[] = [];
      // The seeded sky has its own coverage mask over the static foreground.
      // A sharp mountain with a magnified mask still has a blocky silhouette.
      if (source.__staticBackground || source.__seededSkyDetail) cameraImages.add(item);
      if (!(source.__staticBackground || source.__bakedDzi) || images.has(item)) return;
      images.set(item, entries);
      if (source.__staticBackground) prioritizeDestination(item);
      try {
        const stored = JSON.parse(localStorage.getItem(historyKey(source)) ?? 'null');
        if (source.queryParams && stored?.[0] === source.queryParams && Array.isArray(stored[1]))
          recent.set(item, stored[1].slice(0, recentLimit));
      } catch { /* A new source opens normally without a saved view. */ }
      const cutoff = source.getClosestLevel();
      // The single-tile level guarantees coverage first. Two levels above it
      // improve the resident overview without retaining a multi-gigabyte map.
      for (const level of new Set([cutoff, Math.min(cutoff + 2, source.maxLevel)])) {
        const count = source.getNumTiles(level), candidates: Entry[] = [];
        let levelBytes = 0;
        for (let x = 0; x < count.x; x++) for (let y = 0; y < count.y; y++) {
          const bounds = source.getTileBounds(level, x, y, true);
          const size = Math.ceil(bounds.width) * Math.ceil(bounds.height) * 4;
          levelBytes += size;
          candidates.push({ item, tile: item._getTile(x, y, level, OpenSeadragon.now(), count),
            bytes: size, secondary: (source.__staticBackground || wideOpening) && level > cutoff });
        }
        if (bytes + levelBytes > maxBytes) continue;
        bytes += levelBytes;
        for (const entry of candidates) {
          entries.push(entry); pinned.add(entry.tile); queue.push(entry);
        }
      }
      // Baked layers join after the initial camera pass. Prime their
      // visible level before OSD queues every intermediate zoom level.
      const area = source.__bakedDzi && item.opacity && item.getLoadArea();
      if (area) {
        const level = cameraLevel(item, false);
        item._visitTiles(level, area, (x: number, y: number) => queueVisible(item, level, x, y));
      }
      // All three worlds' tiny whole-image tiles precede larger overviews.
      queue.sort((a, b) => a.tile.level - b.tile.level);
      schedule();
    });
  }
  function remove({ item }: any): void {
    if (item.source.__staticBackground) releaseOpening?.();
    detach(item);
  }
  function detach(item: any): void {
    restoreSelection.get(item)?.();
    restoreSelection.delete(item);
    cameraImages.delete(item);
    if (item.source.__instantViewport || item.source.__staticBackground) previous = projected = undefined;
    for (const [tile, owner] of ahead) if (owner === item) ahead.delete(tile);
    for (const [tile, owner] of destination) if (owner === item) destination.delete(tile);
    for (const [tile, owner] of loadingDestination) if (owner === item) loadingDestination.delete(tile);
    const entries = images.get(item);
    if (!entries) return;
    for (const entry of entries) {
      bytes -= entry.bytes; pinned.delete(entry.tile); active.delete(entry.tile);
    }
    images.delete(item);
    recent.delete(item);
    queue = queue.filter(entry => entry.item !== item);
    schedule();
  }
  function refresh(event: { item: any }): void {
    // A version change rebuilds the tile queue for the same display.
    // Keep the opening frame guard until that display actually paints.
    detach(event.item);
    add(event);
  }
  const stats = {
    prepareCamera, prepareFlight, cameraReady,
    // The saved view already covers the opening camera. Keep the extra
    // overview queue behind live terrain until input or the first draw.
    // Visible tiles always go through the independent camera queue above.
    prioritizeRestore() { restoring = true; },
    // A failed tile no longer blocks navigation, but a coarser fallback
    // underneath it cannot count as complete detail in a measurement.
    cameraComplete: (includeBaked = false) => visitCamera(true, (item, level, x, y) =>
      !!item.tilesMatrix[level]?.[x]?.[y]?.loaded, false, includeBaked),
    get images() { return images.size; }, get tiles() { return pinned.size; },
    get readyTiles() { return [...pinned].filter(tile => tile.loaded).length; },
    get reservedBytes() { return bytes; },
    get decodedBytes() { return [...images.values()].flat().reduce((sum, entry) => sum + (entry.tile.loaded ? entry.bytes : 0), 0); },
    get pending() { return queue.length + active.size + destination.size + loadingDestination.size; },
  };
  viewer.staticBackgroundResidency = stats;
  viewer.world.addHandler('add-item', add);
  viewer.world.addHandler('remove-item', remove);
  viewer.addHandler('tile-invalidated', decodeStaticTile, null, 10);
  viewer.addHandler('tile-loaded', settled);
  viewer.addHandler('tile-load-failed', settled);
  viewer.addHandler('update-viewport', schedule);
  viewer.addHandler('map-source-version-change', refresh);
  viewer.addHandler('before-destroy', dispose);
  window.addEventListener('pagehide', rememberDetails);
  document.addEventListener('visibilitychange', onHidden);
  for (let i = 0; i < viewer.world.getItemCount(); i++) add({ item: viewer.world.getItemAt(i) });
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    releaseOverview?.();
    releaseOpening?.();
    viewer.world.removeHandler('add-item', add);
    viewer.world.removeHandler('remove-item', remove);
    viewer.removeHandler('tile-invalidated', decodeStaticTile);
    viewer.removeHandler('tile-loaded', settled);
    viewer.removeHandler('tile-load-failed', settled);
    viewer.removeHandler('update-viewport', schedule);
    viewer.removeHandler('map-source-version-change', refresh);
    viewer.removeHandler('before-destroy', dispose);
    window.removeEventListener('pagehide', rememberDetails);
    document.removeEventListener('visibilitychange', onHidden);
    if (cache._freeOldRecordRoutine === protectedFree) cache._freeOldRecordRoutine = originalFree;
    if (viewer.staticBackgroundResidency === stats) delete viewer.staticBackgroundResidency;
    for (const restore of restoreSelection.values()) restore();
    restoreSelection.clear();
    images.clear(); cameraImages.clear(); recent.clear(); destination.clear(); loadingDestination.clear(); ahead.clear();
    pinned.clear(); active.clear(); queue = []; bytes = 0;
  }
  return dispose;
}
