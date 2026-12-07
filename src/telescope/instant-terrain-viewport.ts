import { copyTerrainFrame, releaseTerrainImage } from "./terrain-frame";

declare const OpenSeadragon: any;

export interface ViewportTerrainBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** World-space rectangle and its uniform physical-pixel sampling grid. */
export interface InstantTerrainViewportPlan extends ViewportTerrainBounds {
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
}

type DirectLayerHook = {
  viewer: any;
  drawer: any;
  original: (...args: any[]) => any;
  wrapper: (...args: any[]) => any;
  sources: Map<any, { original: (...args: any[]) => any; wrapper: (...args: any[]) => any }>;
  items: Map<any, {
    original: (...args: any[]) => any; wrapper: (...args: any[]) => any;
    update: (...args: any[]) => any; updateWrapper: (...args: any[]) => any;
  }>;
  added: (event: any) => void;
  removed: (event: any) => void;
  destroy: () => void;
};
const layerHooks = new WeakMap<object, DirectLayerHook>();

function restoreLayerHook(hook: DirectLayerHook): void {
  if (layerHooks.get(hook.viewer) !== hook) return;
  layerHooks.delete(hook.viewer);
  if (hook.drawer._drawTiles === hook.wrapper) hook.drawer._drawTiles = hook.original;
  for (const [item, entry] of hook.items) {
    if (item.setDrawn === entry.wrapper) item.setDrawn = entry.original;
    if (item._updateLevelsForViewport === entry.updateWrapper) item._updateLevelsForViewport = entry.update;
  }
  for (const [source, entry] of hook.sources)
    if (source.destroy === entry.wrapper) source.destroy = entry.original;
  hook.items.clear();
  hook.sources.clear();
  hook.viewer.world?.removeHandler?.('add-item', hook.added);
  hook.viewer.world?.removeHandler?.('remove-item', hook.removed);
  hook.viewer.removeHandler?.('before-destroy', hook.destroy);
}

function registerSource(hook: DirectLayerHook, source: any): void {
  if (hook.sources.has(source)) return;
  const original = source.destroy ?? (() => {});
  const wrapper = function(this: any, ...args: any[]) {
    try { return original.apply(this, args); }
    finally {
      hook.sources.delete(source);
      for (const [item, entry] of hook.items) if (item.source === source) {
        if (item.setDrawn === entry.wrapper) item.setDrawn = entry.original;
        if (item._updateLevelsForViewport === entry.updateWrapper) item._updateLevelsForViewport = entry.update;
        hook.items.delete(item);
      }
      if (source.destroy === wrapper) source.destroy = original;
      if (!hook.sources.size && !hook.items.size) restoreLayerHook(hook);
    }
  };
  hook.sources.set(source, { original, wrapper });
  source.destroy = wrapper;
}

function registerItem(hook: DirectLayerHook, item: any): void {
  const source = item?.source;
  if (typeof source?.__drawViewport !== 'function') return;
  registerSource(hook, source);
  if (hook.items.has(item) || typeof item.setDrawn !== 'function') return;
  // OSD assumes an image with zero drawn tiles still needs its first tile.
  // A viewport layer has no tiles; retaining that rule spins idle redraws.
  const original = item.setDrawn;
  const wrapper = function(this: any) { this._needsDraw = false; return false; };
  const update = item._updateLevelsForViewport;
  const updateWrapper = function(this: any) {
    this._lastDrawn = [];
    this._tilesToDraw = [];
    this._isBlending = this._wasBlending = false;
    return true;
  };
  hook.items.set(item, { original, wrapper, update, updateWrapper });
  item.setDrawn = wrapper;
  item._updateLevelsForViewport = updateWrapper;
}

/** Draw direct layers at their normal position in OSD's ordered canvas pass.
 * Optional source registration covers the interval before addTiledImage lands.
 * A layer may return false to use the ordinary CanvasDrawer implementation. */
export function installViewportLayerDrawing(viewer: any, source?: any): boolean {
  const osd = viewer.viewer || viewer;
  const drawer = osd.drawer;
  if (drawer?.getType?.() !== 'canvas' || typeof drawer._drawTiles !== 'function' || !drawer.context)
    return false;
  let hook = layerHooks.get(osd);
  if (hook && hook.drawer !== drawer) { restoreLayerHook(hook); hook = undefined; }
  if (!hook) {
    const original = drawer._drawTiles;
    const created: DirectLayerHook = {
      viewer: osd, drawer, original, sources: new Map(), items: new Map(),
      wrapper(this: any, item: any, ...args: any[]) {
        registerItem(created, item);
        const draw = item.source?.__drawViewport;
        if (typeof draw === 'function') {
          if (draw.call(item.source, this.context, item, this.viewport) !== false) return;
          created.items.get(item)?.update?.call(item);
        }
        return original.call(this, item, ...args);
      },
      added: event => registerItem(created, event.item),
      removed: event => {
        const entry = created.items.get(event.item);
        if (entry && event.item.setDrawn === entry.wrapper) event.item.setDrawn = entry.original;
        if (entry && event.item._updateLevelsForViewport === entry.updateWrapper) event.item._updateLevelsForViewport = entry.update;
        created.items.delete(event.item);
        if (!created.sources.size && !created.items.size) restoreLayerHook(created);
      },
      destroy: () => {
        for (const registered of [...created.sources.keys()]) registered.destroy();
        restoreLayerHook(created);
      },
    };
    hook = created;
    layerHooks.set(osd, hook);
    drawer._drawTiles = hook.wrapper;
    osd.world?.addHandler?.('add-item', hook.added);
    osd.world?.addHandler?.('remove-item', hook.removed);
    osd.addHandler?.('before-destroy', hook.destroy);
    for (let i = 0; i < (osd.world?.getItemCount?.() ?? 0); i++) registerItem(hook, osd.world.getItemAt(i));
  }
  if (source) registerSource(hook, source);
  return true;
}

function density(): number {
  return OpenSeadragon.pixelDensityRatio || globalThis.devicePixelRatio || 1;
}

export function planInstantTerrainViewport(viewport: any, bounds: ViewportTerrainBounds): InstantTerrainViewportPlan | null {
  const current = viewport.getBounds(true);
  const visible = current.getBoundingBox?.() ?? current;
  const pixelsPerWorld = Math.abs(viewport.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), true).x) * density();
  const x = Math.max(bounds.x, visible.x), y = Math.max(bounds.y, visible.y);
  const right = Math.min(bounds.x + bounds.width, visible.x + visible.width);
  const bottom = Math.min(bounds.y + bounds.height, visible.y + visible.height);
  if (![x, y, right, bottom, pixelsPerWorld].every(Number.isFinite) || right <= x || bottom <= y || pixelsPerWorld <= 0) return null;
  // Magnification enlarges Noita's original pixels. Anchor reduced levels to
  // the same world grid so a fractional wheel step cannot move a cave edge.
  const scale = Math.max(1, 2 ** Math.floor(Math.log2(1 / pixelsPerWorld)));
  const left = Math.floor(x / scale) * scale, top = Math.floor(y / scale) * scale;
  const pixelWidth = Math.ceil((right - left) / scale), pixelHeight = Math.ceil((bottom - top) / scale);
  return { x: left, y: top, width: pixelWidth * scale, height: pixelHeight * scale, scale, pixelWidth, pixelHeight };
}

const releaseImage = releaseTerrainImage;

/** Split coverage instead of painting an old frame beneath a newer one: air
 * in the newer frame must reveal the biome background, never old terrain. */
function outside(rectangle: ViewportTerrainBounds, covers: ViewportTerrainBounds[]): ViewportTerrainBounds[] {
  let remaining = [rectangle];
  for (const cover of covers) {
    const next: ViewportTerrainBounds[] = [];
    for (const part of remaining) {
      const left = Math.max(part.x, cover.x), top = Math.max(part.y, cover.y);
      const right = Math.min(part.x + part.width, cover.x + cover.width);
      const bottom = Math.min(part.y + part.height, cover.y + cover.height);
      if (right <= left || bottom <= top) { next.push(part); continue; }
      if (left > part.x) next.push({ ...part, width: left - part.x });
      if (right < part.x + part.width) next.push({ ...part, x: right, width: part.x + part.width - right });
      if (top > part.y) next.push({ x: left, y: part.y, width: right - left, height: top - part.y });
      if (bottom < part.y + part.height) next.push({ x: left, y: bottom, width: right - left, height: part.y + part.height - bottom });
    }
    remaining = next;
    if (!remaining.length) break;
  }
  return remaining;
}

/** One bounded fallback for areas this seed's camera has not visited yet. */
function initialOverviewPlan(bounds: ViewportTerrainBounds, view: InstantTerrainViewportPlan,
  maxPixels: number): InstantTerrainViewportPlan | null {
  if (!outside(bounds, [view]).length) return null;
  const edge = Math.min(1024, Math.max(view.pixelWidth, view.pixelHeight), Math.floor(Math.sqrt(maxPixels)));
  if (!(edge >= 1)) return null;
  const scale = Math.max(bounds.width, bounds.height) / edge;
  const pixelWidth = Math.min(edge, Math.ceil(bounds.width / scale));
  const pixelHeight = Math.min(edge, Math.ceil(bounds.height / scale));
  return { x: bounds.x, y: bounds.y, width: pixelWidth * scale, height: pixelHeight * scale,
    scale, pixelWidth, pixelHeight };
}

/** Present complete physical-resolution frames while retaining bounded earlier
 * coverage around them. Navigation coalesces to one pending camera. */
export function createInstantTerrainViewport(options: {
  viewer: any;
  bounds: ViewportTerrainBounds;
  signal: AbortSignal;
  renderFrame: (plan: InstantTerrainViewportPlan, signal: AbortSignal, preparingOverview?: boolean) => Promise<CanvasImageSource>;
  firstPaint: (image: CanvasImageSource) => void;
  saveRestingFrame?: (plan: InstantTerrainViewportPlan, image: CanvasImageSource) => void;
  isSavedFrame?: (image: CanvasImageSource) => boolean;
  /** No terrain intersects the camera; readiness must not wait for a tile. */
  emptyView?: () => void;
  onFailure: (error: unknown) => void;
  revision?: () => number;
  /** Extra decoded pixels, excluding the currently displayed complete frame. */
  maxRetainedPixels?: number;
  /** Prepare same-seed coverage before revealing a first close-up frame. */
  initialOverview?: boolean;
  /** Ready GPU state can draw the current camera before the Canvas pass. */
  renderFrameNow?: (plan: InstantTerrainViewportPlan) => CanvasImageSource;
}) {
  const { bounds, signal } = options;
  const osd = options.viewer.viewer || options.viewer;
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0)
    throw new RangeError('Invalid viewport terrain bounds');
  // A single permanently absent tile avoids traversing a synthetic pyramid.
  const source = new OpenSeadragon.TileSource({ ...bounds,
    tileSize: Math.ceil(Math.max(bounds.width, bounds.height)), minLevel: 0, maxLevel: 0 });
  source.__instantViewport = true;
  source.hasTransparency = () => true;
  source.tileExists = () => false;
  source.getTileUrl = () => 'instant-viewport://no-tiles';
  source.downloadTileStart = (job: any) => job.fail('Viewport terrain has no image tiles');
  const stats = { frames: 0, discarded: 0, renderMs: 0, firstDrawMs: 0, shadedPixels: 0, overviewMs: 0 };
  const started = performance.now();
  type Request = { plan: InstantTerrainViewportPlan; key: string; revision: number };
  type Frame = Request & { image: CanvasImageSource };
  let frame: Frame | undefined;
  let overview: Frame | undefined;
  // A synchronous GPU view covers newly exposed terrain on the very next
  // draw. Its startup overview is never needed for live navigation, and
  // otherwise shades all nine regions before the requested camera can paint.
  let overviewReady = false;
  let retained: Frame[] = [];
  const maxRetainedPixels = Math.max(0, options.maxRetainedPixels ?? 8 * 1024 * 1024);
  const overviewPixels = () => overview ? overview.plan.pixelWidth * overview.plan.pixelHeight : 0;
  Object.defineProperties(stats, {
    retainedFrames: { enumerable: true, get: () => retained.length + Number(!!overview) },
    retainedBytes: { enumerable: true, get: () => (overviewPixels() + retained.reduce((sum, entry) => sum + entry.plan.pixelWidth * entry.plan.pixelHeight, 0)) * 4 },
  });
  let pending: Request | undefined;
  let active: Request | undefined;
  let desiredKey: string | undefined;
  let desiredPlan: InstantTerrainViewportPlan | null = null;
  let controller: AbortController | undefined;
  let destroyed = false, failed = false, painted = false;
  const revision = () => options.revision?.() ?? 0;
  const events = ['pan', 'viewport-change', 'animation', 'animation-finish', 'resize', 'rotate', 'flip'];

  function coveringFrame(plan: InstantTerrainViewportPlan) {
    if (!frame) return;
    let smallest: Frame | undefined;
    for (const entry of [frame, ...retained]) {
      if (entry.key === desiredKey) return entry;
      const p = entry.plan;
      if (entry.revision === revision() && p.scale === plan.scale && p.x <= plan.x && p.y <= plan.y
        && p.x + p.width >= plan.x + plan.width && p.y + p.height >= plan.y + plan.height
        && (!smallest || p.width * p.height < smallest.plan.width * smallest.plan.height)) smallest = entry;
    }
    return smallest;
  }

  function remember(previous: Frame): void {
    const candidates = [...retained, previous];
    const useful = candidates.filter(entry => {
      // Keep exact earlier cameras even when the next, larger view contains
      // them. Their immutable pixels can be presented on the very first draw.
      if (entry.key !== frame!.key) return true;
      releaseImage(entry.image);
      return false;
    });
    // Keep recent nearby detail for small zoom-outs. Ranking every slot by
    // area discarded the previous close-up and magnified distant overviews.
    const overlaps = (plan: ViewportTerrainBounds) => plan.x < frame!.plan.x + frame!.plan.width
      && plan.x + plan.width > frame!.plan.x && plan.y < frame!.plan.y + frame!.plan.height
      && plan.y + plan.height > frame!.plan.y;
    const overlapOrder = (a: Frame, b: Frame) => Number(overlaps(b.plan)) - Number(overlaps(a.plan));
    const recent = [...useful].reverse().sort(overlapOrder);
    // Intermediate frames at one level must not crowd the previous zoom
    // levels out of the pixel budget during a long wheel gesture.
    const levels = new Map<number, Frame>();
    for (const entry of recent) if (!levels.has(entry.plan.scale)) levels.set(entry.plan.scale, entry);
    const ranked = [...levels.values()].sort((a, b) => overlapOrder(a, b) || a.plan.scale - b.plan.scale);
    for (const entry of recent) if (levels.get(entry.plan.scale) !== entry) ranked.push(entry);
    // A dedicated full-map overview already protects large jumps. Without
    // one, reserve just the broadest fallback, even under a one-frame budget.
    if (!overview && !options.renderFrameNow && ranked.length) {
      const broadest = [...ranked].sort((a, b) => overlapOrder(a, b)
        || b.plan.width * b.plan.height - a.plan.width * a.plan.height)[0];
      ranked.splice(ranked.indexOf(broadest), 1);
      ranked.unshift(broadest);
    }
    const kept = new Set<Frame>();
    let pixels = overviewPixels();
    for (const entry of ranked) {
      const size = entry.plan.pixelWidth * entry.plan.pixelHeight;
      if (kept.size < 32 && pixels + size <= maxRetainedPixels) { kept.add(entry); pixels += size; }
      else releaseImage(entry.image);
    }
    retained = useful.filter(entry => kept.has(entry));
  }

  let savedCamera: string | undefined, captureNext = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleSave() {
    if (!options.saveRestingFrame || signal.aborted || !painted) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { captureNext = true; osd.forceRedraw?.(); }, 140);
  }

  function stop(): void {
    clearTimeout(saveTimer);
    osd.removeHandler?.('animation-finish', scheduleSave);
    osd.removeHandler?.('viewport-change', scheduleSave);
    pending = undefined;
    controller?.abort();
    for (const name of events) osd.removeHandler?.(name, refresh);
    signal.removeEventListener('abort', stop);
  }
  function fail(error: unknown): void {
    if (failed || destroyed || signal.aborted) return;
    failed = true;
    stop();
    options.onFailure(error);
  }
  function pump(): void {
    if (active || !pending || destroyed || failed || signal.aborted) return;
    const needsOverview = options.initialOverview && !options.renderFrameNow && !overviewReady;
    const fallbackPlan = needsOverview ? initialOverviewPlan(bounds, pending.plan, maxRetainedPixels) : null;
    const request = fallbackPlan ? { plan: fallbackPlan, key: 'initial-overview', revision: pending.revision } : pending;
    if (!fallbackPlan) pending = undefined;
    active = request;
    const drawController = controller = new AbortController();
    const began = performance.now();
    void Promise.resolve().then(() => {
      drawController.signal.throwIfAborted();
      return options.renderFrame(request.plan, drawController.signal, !!fallbackPlan);
    }).then(image => {
      if ((painted && options.renderFrameNow) || destroyed || signal.aborted || drawController.signal.aborted || request.revision !== revision()
        || (!fallbackPlan && request.key !== desiredKey && desiredPlan && coveringFrame(desiredPlan))) {
        releaseImage(image);
        stats.discarded++;
        return;
      }
      if (!image) throw new Error('Viewport terrain returned no frame');
      if (fallbackPlan) {
        overview = { ...request, image };
        overviewReady = true;
        stats.overviewMs += performance.now() - began;
      } else {
        const previous = frame;
        frame = { ...request, image };
        if (!outside(bounds, [request.plan]).length) overviewReady = true;
        if (previous) remember(previous);
      }
      stats.frames++;
      stats.renderMs += performance.now() - began;
      stats.shadedPixels += request.plan.pixelWidth * request.plan.pixelHeight;
      osd.raiseEvent?.('terrain-frame-ready');
      osd.forceRedraw?.();
    }).catch(error => {
      if (!drawController.signal.aborted) fail(error);
    }).finally(() => {
      active = undefined;
      if (controller === drawController) controller = undefined;
      // Camera changes can arrive without an animation event in the same task
      // as render completion. Re-read once rather than publish an obsolete FIFO.
      refresh();
    });
  }
  function refresh(): void {
    if (destroyed || failed || signal.aborted) return;
    try {
      const plan = desiredPlan = planInstantTerrainViewport(osd.viewport, bounds);
      if (!plan) {
        pending = undefined; desiredKey = undefined;
        options.emptyView?.();
        return;
      }
      const version = revision();
      const key = [plan.x, plan.y, plan.pixelWidth, plan.pixelHeight, plan.scale, version].join('/');
      desiredKey = key;
      if (painted && coveringFrame(plan)) { pending = undefined; return; }
      if (painted && options.renderFrameNow) { pending = undefined; return; }
      if (key === active?.key || key === frame?.key) { pending = undefined; return; }
      pending = { plan, key, revision: version };
      // OSD can publish a pan and a zoom in the same input task. Submit only
      // their final camera, before the next browser paint.
      queueMicrotask(pump);
    } catch (error) { fail(error); }
  }
  source.__drawViewport = (context: CanvasRenderingContext2D, item: any, viewport: any): boolean => {
    if (destroyed) return true;
    refresh();
    const plan = desiredPlan;
    if (painted && options.renderFrameNow && plan && !signal.aborted && !failed && !coveringFrame(plan)) {
      try {
        const start = performance.now();
        const image = options.renderFrameNow(plan);
        // WebGL may discard its drawing buffer at the next browser paint.
        // Keep the completed world pixels, including air, in an owned image.
        const copy = copyTerrainFrame(image, plan.pixelWidth, plan.pixelHeight);
        const previous = frame;
        frame = { plan, image: copy, key: desiredKey!, revision: revision() };
        if (previous) remember(previous);
        stats.frames++; stats.renderMs += performance.now() - start;
        stats.shadedPixels += plan.pixelWidth * plan.pixelHeight;
        osd.raiseEvent?.('terrain-frame-ready');
      } catch (error) { fail(error); return true; }
    }
    if (!frame) return true;
    // Existing seed pixels cover navigation immediately. At each level the
    // world-aligned samples have priority everywhere, regardless of visit order.
    const complete = plan && coveringFrame(plan);
    const target = plan?.scale;
    const frames = complete ? [complete] : [...retained, frame].sort((a, b) => a.revision - b.revision
      || Number(a.plan.scale === target) - Number(b.plan.scale === target) || b.plan.scale - a.plan.scale);
    if (!complete && overview) frames.unshift(overview);
    const ratio = density();
    const point = (x: number, y: number) => viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
    for (let index = 0; index < frames.length; index++) {
      const { plan: sourcePlan, image } = frames[index];
      const rect = complete ? plan! : sourcePlan;
      const visible = outside(rect, frames.slice(index + 1).map(entry => entry.plan));
      if (!visible.length) continue;
      const start = point(rect.x, rect.y), right = point(rect.x + rect.width, rect.y), bottom = point(rect.x, rect.y + rect.height);
      const matrix = [(right.x - start.x) * ratio / rect.pixelWidth, (right.y - start.y) * ratio / rect.pixelWidth,
        (bottom.x - start.x) * ratio / rect.pixelHeight, (bottom.y - start.y) * ratio / rect.pixelHeight, start.x * ratio, start.y * ratio];
      if (!matrix.every(Number.isFinite)) continue;
      context.save();
      try {
        // CanvasDrawer already carries viewport flip. Compose this affine camera
        // transform with it; pixelFromPoint supplies rotation but not flip.
        context.transform(...matrix as [number, number, number, number, number, number]);
        context.beginPath();
        context.rect((bounds.x - rect.x) / rect.scale, (bounds.y - rect.y) / rect.scale, bounds.width / rect.scale, bounds.height / rect.scale);
        context.clip();
        context.beginPath();
        for (const part of visible) context.rect((part.x - rect.x) / rect.scale, (part.y - rect.y) / rect.scale,
          part.width / rect.scale, part.height / rect.scale);
        context.clip();
        context.globalAlpha *= item.opacity ?? 1;
        context.globalCompositeOperation = item.compositeOperation || 'source-over';
        context.imageSmoothingEnabled = Math.hypot(matrix[0], matrix[1]) < 1;
        const sx = (rect.x - sourcePlan.x) / rect.scale, sy = (rect.y - sourcePlan.y) / rect.scale;
        context.drawImage(image, sx, sy, rect.pixelWidth, rect.pixelHeight, 0, 0, rect.pixelWidth, rect.pixelHeight);
      } finally { context.restore(); }
    }
    const snapshot = captureNext && !signal.aborted && complete;
    if (snapshot) {
      captureNext = false;
      const camera = snapshot.key;
      if (camera !== savedCamera) {
        savedCamera = camera;
        try { options.saveRestingFrame?.(snapshot.plan, snapshot.image); } catch { /* Optional snapshot. */ }
      }
    }
    if (!painted && !signal.aborted && frame.key === desiredKey) {
      painted = true;
      if (options.isSavedFrame?.(frame.image)) savedCamera = frame.key;
      else scheduleSave();
      stats.firstDrawMs = performance.now() - started;
      // The bridge removes old world items here. Wait until CanvasDrawer has
      // finished iterating that same array, including the new scene/POI layers.
      const firstImage = frame.image;
      queueMicrotask(() => { if (!destroyed && !signal.aborted) options.firstPaint(firstImage); });
    }
    return true;
  };
  source.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    stop();
    if (frame) releaseImage(frame.image);
    frame = undefined;
    if (overview) releaseImage(overview.image);
    overview = undefined;
    for (const entry of retained) releaseImage(entry.image);
    retained = [];
  };
  Object.defineProperty(source, 'isDisposed', { get: () => destroyed });
  source.isInstantTerrainBusy = () => !destroyed && !signal.aborted && (!!active || !!pending);
  source.instantViewportStats = stats;
  if (!installViewportLayerDrawing(osd, source)) throw new Error('Viewport terrain requires the OSD canvas drawer');
  if (!signal.aborted) {
    signal.addEventListener('abort', stop, { once: true });
    if (options.saveRestingFrame) {
      osd.addHandler?.('animation-finish', scheduleSave);
      osd.addHandler?.('viewport-change', scheduleSave);
    }
    for (const name of events) osd.addHandler?.(name, refresh);
    refresh();
  }
  return { source, refresh, isBusy: () => !!active || !!pending,
    hasVisibleTerrain: () => desiredKey !== undefined, stats };
}
