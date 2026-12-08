import { releaseTerrainImage } from "./terrain-frame";
import { paceTerrainZoom } from "./terrain-navigation";
import type { WorldEdgeDetail } from "./world-edge-detail";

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

export function planInstantTerrainViewport(viewport: any, bounds: ViewportTerrainBounds, current = true): InstantTerrainViewportPlan | null {
  const area = viewport.getBounds(current);
  const visible = area.getBoundingBox?.() ?? area;
  const pixelsPerWorld = Math.abs(viewport.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), current).x) * density();
  return planArea(visible, bounds, pixelsPerWorld);
}

function planArea(visible: ViewportTerrainBounds, bounds: ViewportTerrainBounds, pixelsPerWorld: number): InstantTerrainViewportPlan | null {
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
  maxPixels: number, screenEdge: number): InstantTerrainViewportPlan | null {
  if (!outside(bounds, [view]).length) return null;
  const edge = Math.min(1024, screenEdge, Math.floor(Math.sqrt(maxPixels)));
  if (!(edge >= 1)) return null;
  const scale = Math.max(bounds.width, bounds.height) / edge;
  const pixelWidth = Math.min(edge, Math.ceil(bounds.width / scale));
  const pixelHeight = Math.min(edge, Math.ceil(bounds.height / scale));
  return { x: bounds.x, y: bounds.y, width: pixelWidth * scale, height: pixelHeight * scale,
    scale, pixelWidth, pixelHeight };
}

function coversCamera(region: InstantTerrainViewportPlan, camera: InstantTerrainViewportPlan): boolean {
  return region.scale === camera.scale && region.x <= camera.x && region.y <= camera.y &&
    region.x + region.width >= camera.x + camera.width && region.y + region.height >= camera.y + camera.height;
}

/** At wide zooms a single frame on the requested world grid can cover every
 * possible pan for less work than a separate overview and camera render. */
function wideWorldRegion(plan: InstantTerrainViewportPlan, bounds: ViewportTerrainBounds, budget: number): InstantTerrainViewportPlan | undefined {
  const { scale } = plan;
  const x = Math.floor(bounds.x / scale) * scale, y = Math.floor(bounds.y / scale) * scale;
  const pixelWidth = Math.ceil((bounds.x + bounds.width - x) / scale);
  const pixelHeight = Math.ceil((bounds.y + bounds.height - y) / scale);
  if (pixelWidth * pixelHeight > Math.min(budget, 4 * 1024 * 1024, 2 * plan.pixelWidth * plan.pixelHeight)) return;
  return { x, y, width: pixelWidth * scale, height: pixelHeight * scale, scale, pixelWidth, pixelHeight };
}

/** Keep nearby camera positions on the same native sampling grid. Clip padded
 * requests to the world and limit the number of additional rows and columns. */
function navigationRegion(plan: InstantTerrainViewportPlan, bounds: ViewportTerrainBounds, limit = 256): InstantTerrainViewportPlan {
  const { scale } = plan;
  const pad = Math.min(limit, Math.ceil(Math.max(plan.pixelWidth, plan.pixelHeight) / 4)) * scale;
  const x = Math.max(Math.floor(bounds.x / scale) * scale, plan.x - pad);
  const y = Math.max(Math.floor(bounds.y / scale) * scale, plan.y - pad);
  const right = Math.min(Math.ceil((bounds.x + bounds.width) / scale) * scale, plan.x + plan.width + pad);
  const bottom = Math.min(Math.ceil((bounds.y + bounds.height) / scale) * scale, plan.y + plan.height + pad);
  return { x, y, width: right - x, height: bottom - y, scale, pixelWidth: (right - x) / scale, pixelHeight: (bottom - y) / scale };
}

/** Present complete physical-resolution frames while retaining bounded earlier
 * coverage around them. Navigation coalesces to one pending camera. */
export function createInstantTerrainViewport(options: {
  viewer: any;
  bounds: ViewportTerrainBounds;
  signal: AbortSignal;
  renderFrame: (plan: InstantTerrainViewportPlan, signal: AbortSignal, preparingOverview?: boolean) => Promise<CanvasImageSource>;
  firstPaint: (image: CanvasImageSource) => void;
  restoreFrame?: () => Promise<{ plan: InstantTerrainViewportPlan; image: CanvasImageSource } | undefined>;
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
  /** Give a moving camera room to pan while the worker prepares another complete image. */
  padNavigation?: boolean;
  cacheWideWorld?: boolean;
  preloadZoom?: boolean;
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
  type Request = { plan: InstantTerrainViewportPlan; key: string; revision: number; ahead?: boolean };
  type Frame = Request & { image: CanvasImageSource };
  let frame: Frame | undefined;
  let restoring = !!options.restoreFrame;
  let overview: Frame | undefined;
  let overviewReady = false;
  let retained: Frame[] = [];
  // An in-flight change of camera may evict a still-visible image from the
  // navigation cache. Keep its pixels until the drawer actually replaces them.
  let displayed = new Set<Frame>();
  const evicted = new Set<Frame>();
  const screen = osd.viewport.getContainerSize?.();
  const screenPixels = screen ? screen.x * screen.y * density() ** 2 : 0;
  // Nearby full-resolution cameras and their enclosing levels must coexist
  // across a reversal. Size the budget to the display with a hard upper bound.
  const maxRetainedPixels = Math.max(0, options.maxRetainedPixels ??
    Math.min(24 * 1024 * 1024, Math.max(8 * 1024 * 1024, screenPixels * 20)));
  const overviewPixels = () => overview ? overview.plan.pixelWidth * overview.plan.pixelHeight : 0;
  Object.defineProperties(stats, {
    retainedFrames: { enumerable: true, get: () => evicted.size + retained.length + Number(!!overview) },
    retainedBytes: { enumerable: true, get: () => [...evicted, ...retained].reduce(
      (pixels, entry) => pixels + entry.plan.pixelWidth * entry.plan.pixelHeight, overviewPixels()) * 4 },
  });
  let pending: Request | undefined;
  let active: Request | undefined;
  let desiredKey: string | undefined;
  let desiredPlan: InstantTerrainViewportPlan | null = null;
  let controller: AbortController | undefined;
  let destroyed = false, failed = false, painted = false;
  const revision = () => options.revision?.() ?? 0;
  const events = ['pan', 'zoom', 'viewport-change', 'animation', 'animation-finish', 'resize', 'rotate', 'flip'];
  const cameraInputs = ['pan', 'zoom', 'resize', 'rotate', 'flip'];
  const vp = osd.viewport;
  let navigation: ReturnType<typeof paceTerrainZoom>;
  const targetPlan = () => planInstantTerrainViewport(vp, bounds, false);
  function zoomPlan(factor: number, anchor = vp.zoomPoint ?? vp.getCenter(true)) {
    const area = vp.getBounds(true);
    const visible = area.getBoundingBox?.() ?? area;
    const pitch = Math.abs(vp.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), true).x) * density();
    return planArea({ x: anchor.x + (visible.x - anchor.x) / factor, y: anchor.y + (visible.y - anchor.y) / factor,
      width: visible.width / factor, height: visible.height / factor }, bounds, pitch * factor);
  }
  let edges: WorldEdgeDetail | undefined;
  let edgeRequest: Promise<void> | undefined, artScheduled = false;
  const edgeArea = (p: InstantTerrainViewportPlan) => ({ left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height });
  function sharpRoom() {
    const current = planInstantTerrainViewport(vp, bounds);
    if (!current) return Infinity;
    if (!hasDetail(current)) return 1;
    if (current.scale <= 1) return Infinity;
    const pitch = Math.abs(vp.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), true).x) * density();
    const boundary = Math.max(1, 1 / (current.scale * pitch));
    // Zooming inward about a point on the screen produces nested rectangles.
    // A finished region at the next boundary covers every pose up to it.
    return hasDetail(zoomPlan(boundary * (1 + 1e-6))) ? Infinity : boundary;
  }
  function destinationReady() {
    const p = targetPlan();
    if (!p) return true;
    if (!hasDetail(p) || osd.staticBackgroundResidency?.cameraReady(false) === false) return false;
    const size = vp.getContainerSize(), ratio = density();
    return !edges || edges.ready(edgeArea(p), size.x * ratio, size.y * ratio);
  }
  const requestKey = (plan: InstantTerrainViewportPlan, version: number) =>
    [plan.x, plan.y, plan.pixelWidth, plan.pixelHeight, plan.scale, version].join('/');
  let preloadTimer: ReturnType<typeof setTimeout> | undefined;
  let preloadedKey: string | undefined;
  function schedulePreload() {
    if (!options.preloadZoom || !painted || preloadTimer || active || pending || signal.aborted) return;
    preloadTimer = setTimeout(() => {
      preloadTimer = undefined;
      const current = planInstantTerrainViewport(vp, bounds);
      if (!current || current.scale <= 1 || signal.aborted || active || pending || destroyed ||
        Math.abs(vp.getZoom(true) / vp.getZoom(false) - 1) > .001) return;
      // A reversal about a different cursor can expose the adjacent part of
      // the coarser level. Retain that parent before refining the center.
      const parent = planArea({ x: current.x - current.width / 2, y: current.y - current.height / 2,
        width: current.width * 2, height: current.height * 2 }, bounds, 1 / (current.scale * 2));
      let region = parent && !hasDetail(parent) ? parent : null;
      if (!region) {
        const scale = current.scale / 2;
        const pixels = current.pixelWidth * current.pixelHeight * 4;
        const fraction = Math.min(1, Math.sqrt(Math.min(maxRetainedPixels, 3 * 1024 * 1024) / pixels));
        if (!fraction) return;
        region = planArea({ x: current.x + current.width * (1 - fraction) / 2,
          y: current.y + current.height * (1 - fraction) / 2,
          width: current.width * fraction, height: current.height * fraction }, bounds, 1 / scale);
      }
      if (!region || hasDetail(region)) return;
      const version = revision(), key = requestKey(region, version);
      if (key === preloadedKey) return;
      preloadedKey = key;
      pending = { plan: region, key, revision: version, ahead: true };
      pump();
    }, 40);
  }
  function prepareArt() {
    osd.staticBackgroundResidency?.prepareCamera();
    if (!edges || artScheduled) return;
    artScheduled = true;
    queueMicrotask(() => {
      artScheduled = false;
      const plan = targetPlan();
      if (!edges || !plan) return;
      const size = osd.viewport.getContainerSize(), ratio = density();
      const request = edges.prepare(edgeArea(plan), size.x * ratio, size.y * ratio, () => !signal.aborted);
      if (edgeRequest === request) return;
      edgeRequest = request;
      void request.catch(error => { if (!signal.aborted) console.warn('[Terrain edges] Detail unavailable', error); })
        .then(() => { if (!signal.aborted && edgeRequest === request) osd.forceRedraw?.(); });
    });
  }
  const availableFrames = () => frame ? [...evicted, ...retained, frame] : [];
  function hasDetail(plan: InstantTerrainViewportPlan | null): boolean {
    if (!plan) return true;
    const x = Math.max(plan.x, bounds.x), y = Math.max(plan.y, bounds.y);
    const right = Math.min(plan.x + plan.width, bounds.x + bounds.width);
    const bottom = Math.min(plan.y + plan.height, bounds.y + bounds.height);
    const version = revision(), partial: InstantTerrainViewportPlan[] = [];
    for (const entry of availableFrames()) {
      const p = entry.plan;
      if (entry.revision !== version || p.scale > plan.scale) continue;
      if (p.x <= x && p.y <= y && p.x + p.width >= right && p.y + p.height >= bottom) return true;
      if (p.x < right && p.y < bottom && p.x + p.width > x && p.y + p.height > y) partial.push(p);
    }
    return partial.length > 0 && !outside({ x, y, width: right - x, height: bottom - y }, partial).length;
  }

  function missingAtScale(plan: InstantTerrainViewportPlan): ViewportTerrainBounds[] {
    const version = revision();
    return outside(plan, availableFrames().filter(entry => entry.revision === version && entry.plan.scale === plan.scale).map(entry => entry.plan));
  }

  function coveringFrame(plan: InstantTerrainViewportPlan) {
    let smallest: Frame | undefined;
    for (const entry of availableFrames()) {
      if (entry.revision !== revision()) continue;
      const p = entry.plan;
      if (coversCamera(p, plan)
        && (!smallest || p.width * p.height <= smallest.plan.width * smallest.plan.height)) smallest = entry;
    }
    return smallest;
  }

  function remember(previous: Frame): void {
    const evict = (entry: Frame) => {
      if (displayed.has(entry)) evicted.add(entry);
      else releaseImage(entry.image);
    };
    const candidates = [...retained, previous];
    const useful = candidates.filter(entry => {
      // Keep exact earlier cameras even when the next, larger view contains
      // them. Their immutable pixels can be presented on the very first draw.
      if (entry.key !== frame!.key) return true;
      evict(entry);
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
    const needed = desiredPlan;
    if (needed) {
      // Keep both sides of a partially rendered camera. Evicting the left
      // strip to store the right strip makes the worker alternate forever.
      const visible = (p: InstantTerrainViewportPlan) => p.scale === needed.scale &&
        p.x < needed.x + needed.width && p.y < needed.y + needed.height &&
        p.x + p.width > needed.x && p.y + p.height > needed.y;
      ranked.sort((a, b) => Number(visible(b.plan)) - Number(visible(a.plan)));
      // Preserve the closest enclosing zoom-out independently of which finer
      // patches were touched last. A wheel reversal can change its anchor.
      const parent = ranked.filter(({ plan: p }) => p.scale > needed.scale && p.x <= needed.x &&
        p.y <= needed.y && p.x + p.width >= needed.x + needed.width && p.y + p.height >= needed.y + needed.height)
        .sort((a, b) => a.plan.scale - b.plan.scale)[0];
      if (parent) ranked.unshift(...ranked.splice(ranked.indexOf(parent), 1));
    }
    // A dedicated full-map overview already protects large jumps. Without
    // one, reserve just the broadest fallback, even under a one-frame budget.
    if (!overview && ranked.length) {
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
      else evict(entry);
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

  function saveCamera(plan: InstantTerrainViewportPlan, frames: Frame[], complete?: Frame) {
    if (!captureNext || signal.aborted || !options.saveRestingFrame) return;
    const key = complete?.key ?? requestKey(plan, revision());
    if (!complete && missingAtScale(plan).length) return;
    captureNext = false;
    if (key === savedCamera) return;
    try {
      if (complete) options.saveRestingFrame(complete.plan, complete.image);
      else {
        // The native pixels of a resting camera can span several adjacent patches.
        const canvas = document.createElement('canvas');
        canvas.width = plan.pixelWidth;
        canvas.height = plan.pixelHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        for (const entry of frames) {
          if (entry.plan.scale !== plan.scale || entry.revision !== revision()) continue;
          const dx = (entry.plan.x - plan.x) / plan.scale, dy = (entry.plan.y - plan.y) / plan.scale;
          ctx.clearRect(dx, dy, entry.plan.pixelWidth, entry.plan.pixelHeight);
          ctx.drawImage(entry.image, dx, dy);
        }
        options.saveRestingFrame(plan, canvas);
      }
      savedCamera = key;
    } catch { /* Saving a resting view is optional. */ }
  }

  function stop(): void {
    navigation?.dispose();
    navigation = undefined;
    edges?.setNavigation(false);
    edges = undefined;
    clearTimeout(saveTimer);
    clearTimeout(preloadTimer);
    osd.removeHandler?.('animation-finish', scheduleSave);
    osd.removeHandler?.('viewport-change', scheduleSave);
    pending = undefined;
    controller?.abort();
    for (const name of events) osd.removeHandler?.(name, refresh);
    for (const name of cameraInputs) osd.removeHandler?.(name, prepareArt);
    signal.removeEventListener('abort', stop);
  }
  function fail(error: unknown): void {
    if (failed || destroyed || signal.aborted) return;
    failed = true;
    stop();
    options.onFailure(error);
  }
  function publishFrame(request: Request, image: CanvasImageSource) {
    const previous = frame;
    frame = { ...request, image };
    if (!outside(bounds, [request.plan]).length) overviewReady = true;
    if (previous) remember(previous);
    osd.raiseEvent?.('terrain-frame-ready');
    osd.forceRedraw?.();
  }
  function startRestore() {
    if (!options.restoreFrame) return;
    const version = revision();
    void options.restoreFrame().then(saved => {
      if (!saved) return;
      if (destroyed || failed || signal.aborted || version !== revision()) { releaseImage(saved.image); return; }
      const p = saved.plan;
      stats.frames++;
      publishFrame({ plan: p, key: [p.x, p.y, p.pixelWidth, p.pixelHeight, p.scale, version].join('/'), revision: version }, saved.image);
    }).catch(error => { if (!signal.aborted) console.warn('[Instant terrain] Saved frame unavailable', error); })
      .finally(() => { restoring = false; refresh(); });
  }
  function pump(): void {
    if (active || !pending || destroyed || failed || signal.aborted) return;
    const needsOverview = options.initialOverview && !overviewReady;
    const size = osd.viewport.getContainerSize?.();
    const screenEdge = size ? Math.ceil(Math.max(size.x, size.y) * density()) : Math.max(pending.plan.pixelWidth, pending.plan.pixelHeight);
    const fallbackPlan = needsOverview ? initialOverviewPlan(bounds, pending.plan, maxRetainedPixels, screenEdge) : null;
    if (!fallbackPlan && restoring) return;
    const request = fallbackPlan ? { plan: fallbackPlan, key: 'initial-overview', revision: pending.revision } : pending;
    if (!fallbackPlan) pending = undefined;
    active = request;
    const drawController = controller = new AbortController();
    const began = performance.now();
    void Promise.resolve().then(async () => {
      drawController.signal.throwIfAborted();
      return options.renderFrame(request.plan, drawController.signal, !!fallbackPlan);
    }).then(image => {
      if (destroyed || signal.aborted || drawController.signal.aborted || request.revision !== revision()
        || (!fallbackPlan && !request.ahead && request.key !== desiredKey && desiredPlan && coveringFrame(desiredPlan))) {
        releaseImage(image);
        stats.discarded++;
        return;
      }
      if (!image) throw new Error('Viewport terrain returned no frame');
      if (fallbackPlan) {
        overview = { ...request, image };
        overviewReady = true;
        stats.overviewMs += performance.now() - began;
        osd.raiseEvent?.('terrain-frame-ready');
        osd.forceRedraw?.();
      } else publishFrame(request, image);
      stats.frames++;
      stats.renderMs += performance.now() - began;
      stats.shadedPixels += request.plan.pixelWidth * request.plan.pixelHeight;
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
      const target = painted ? targetPlan() : planInstantTerrainViewport(vp, bounds);
      let plan = target;
      if (navigation && !navigation.direct && target) {
        const current = planInstantTerrainViewport(vp, bounds);
        const pitch = Math.abs(vp.deltaPixelsFromPointsNoRotate(new OpenSeadragon.Point(1, 0), true).x) * density();
        if (current && target.scale < current.scale) {
          // Cover the entire view as it crosses each sampling level. A bitmap
          // of only the final close-up cannot carry the intervening animation.
          if (!hasDetail(current)) plan = current;
          else for (let scale = current.scale; scale > target.scale; scale /= 2) {
            const bridge = zoomPlan(Math.max(1, (1 + 1e-6) / (scale * pitch)));
            if (bridge && !hasDetail(bridge)) { plan = bridge; break; }
          }
        }
      }
      desiredPlan = plan;
      if (!plan) {
        pending = undefined; desiredKey = undefined;
        options.emptyView?.();
        return;
      }
      const version = revision();
      const key = requestKey(plan, version);
      const moving = desiredKey !== undefined && desiredKey !== key;
      desiredKey = key;
      // A wheel burst can cross several levels before the first worker strip
      // comes back. Discard superseded coarse work before it delays the target.
      if (painted && moving && active && active.key !== 'initial-overview') {
        const region = active.plan;
        if (region.scale > plan.scale * 2 || region.x + region.width <= plan.x || region.y + region.height <= plan.y
          || region.x >= plan.x + plan.width || region.y >= plan.y + plan.height) controller?.abort();
      }
      const complete = coveringFrame(plan);
      const missing = !complete && painted && options.padNavigation ? missingAtScale(plan) : undefined;
      if (complete || missing?.length === 0) { pending = undefined; schedulePreload(); return; }
      if (active?.ahead && !coversCamera(active.plan, plan)) {
        controller?.abort();
        preloadedKey = undefined;
      }
      if (active?.revision === version && active.key !== 'initial-overview' && coversCamera(active.plan, plan)) {
        pending = undefined;
        return;
      }
      if (pending?.revision === version && coversCamera(pending.plan, plan)) {
        if (!active) queueMicrotask(pump);
        return;
      }
      let region = plan;
      if (plan !== target) {
        // Leave space on each side for changing the wheel anchor mid-flight.
        if (options.padNavigation) region = navigationRegion(plan, bounds, 96);
      } else {
        region = (options.cacheWideWorld && wideWorldRegion(plan, bounds, maxRetainedPixels))
          || (options.padNavigation && (moving || frame) ? navigationRegion(plan, bounds, navigation?.direct ? 384 : 256) : plan);
      }
      if (missing?.length && missing.length <= 8 && region.scale === plan.scale) {
        // A reversal often exposes just a narrow strip beside an existing
        // full-detail frame. Shade that strip instead of the whole screen.
        const largest = missing.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b);
        if (largest.width * largest.height < plan.width * plan.height * .7) {
          const patch = { ...largest, scale: plan.scale, pixelWidth: largest.width / plan.scale, pixelHeight: largest.height / plan.scale };
          region = navigationRegion(patch, bounds, 128);
        }
      }
      pending = { plan: region, key: requestKey(region, version), revision: version };
      // OSD can publish a pan and a zoom in the same input task. Submit only
      // their final camera, before the next browser paint.
      queueMicrotask(pump);
    } catch (error) { fail(error); }
  }
  source.__drawViewport = (context: CanvasRenderingContext2D, item: any, viewport: any): boolean => {
    if (destroyed) return true;
    refresh();
    // The outgoing seed stops scheduling work on abort. Its remaining frames
    // must still follow the live camera until the replacement is attached.
    const plan = planInstantTerrainViewport(viewport, bounds);
    if (!frame || (!painted && !hasDetail(plan))) return true;
    // Existing seed pixels cover navigation immediately. At each level the
    // world-aligned samples have priority everywhere, regardless of visit order.
    const complete = plan && coveringFrame(plan);
    const target = plan?.scale;
    const frames = complete ? [complete] : availableFrames().filter(entry => entry.revision === revision() || !painted).sort((a, b) => a.revision - b.revision
      || Number(a.plan.scale === target) - Number(b.plan.scale === target) || b.plan.scale - a.plan.scale);
    if (!complete && overview) frames.unshift(overview);
    const visibleFrames = new Set<Frame>();
    const ratio = density();
    const point = (x: number, y: number) => viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
    for (let index = 0; index < frames.length; index++) {
      const { plan: sourcePlan, image } = frames[index];
      const rect = complete ? plan! : sourcePlan;
      if (!plan || rect.x >= plan.x + plan.width || rect.y >= plan.y + plan.height ||
        rect.x + rect.width <= plan.x || rect.y + rect.height <= plan.y) continue;
      const left = Math.max(rect.x, plan.x), top = Math.max(rect.y, plan.y);
      const rightEdge = Math.min(rect.x + rect.width, plan.x + plan.width), bottomEdge = Math.min(rect.y + rect.height, plan.y + plan.height);
      const visible = outside({ x: left, y: top, width: rightEdge - left, height: bottomEdge - top }, frames.slice(index + 1).map(entry => entry.plan));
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
        const sx = Math.floor((left - sourcePlan.x) / sourcePlan.scale), sy = Math.floor((top - sourcePlan.y) / sourcePlan.scale);
        const w = Math.ceil((rightEdge - sourcePlan.x) / sourcePlan.scale) - sx;
        const h = Math.ceil((bottomEdge - sourcePlan.y) / sourcePlan.scale) - sy;
        context.drawImage(image, sx, sy, w, h, sx - (rect.x - sourcePlan.x) / rect.scale, sy - (rect.y - sourcePlan.y) / rect.scale, w, h);
        visibleFrames.add(frames[index]);
      } finally { context.restore(); }
    }
    if (plan) saveCamera(plan, frames, complete || undefined);
    // Readiness concerns the actual pixels drawn. A retained, finer view or
    // several adjacent finished frames can cover a moving camera completely.
    // A coarse overview at close zoom never counts as full-detail coverage.
    let drawn = complete || undefined;
    if (!painted && !drawn && plan) {
      const sharp = frames.filter(entry => entry !== overview && entry.revision === revision() && entry.plan.scale <= plan.scale);
      if (sharp.length && !outside(plan, sharp.map(entry => entry.plan)).length) drawn = sharp.at(-1);
    }
    if (!painted && !signal.aborted && drawn) {
      painted = true;
      navigation = paceTerrainZoom(osd, sharpRoom, destinationReady);
      if (vp.update) {
        // Artwork for the incoming seed is attached before first paint. The
        // outgoing seed can still be present until the first-paint callback.
        for (const registered of layerHooks.get(osd)!.sources.keys())
          if (registered.__worldEdgeDetail) edges = registered.__worldEdgeDetail;
        edges?.setNavigation(true);
        for (const name of cameraInputs) osd.addHandler?.(name, prepareArt);
        prepareArt();
      }
      if (options.isSavedFrame?.(drawn.image)) savedCamera = drawn.key;
      else scheduleSave();
      stats.firstDrawMs = performance.now() - started;
      // The bridge removes old world items here. Wait until CanvasDrawer has
      // finished iterating that same array, including the new scene/POI layers.
      const firstImage = drawn.image;
      queueMicrotask(() => { if (!destroyed && !signal.aborted) options.firstPaint(firstImage); });
    }
    displayed = visibleFrames;
    for (const entry of evicted) {
      if (visibleFrames.has(entry)) continue;
      releaseImage(entry.image);
      evicted.delete(entry);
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
    for (const entry of evicted) releaseImage(entry.image);
    evicted.clear();
    displayed.clear();
    retained = [];
  };
  Object.defineProperty(source, 'isDisposed', { get: () => destroyed });
  // Also used by artwork drawn immediately below terrain in the same OSD pass.
  source.canPresentTerrain = () => !destroyed && !signal.aborted &&
    (painted || (!!frame && hasDetail(planInstantTerrainViewport(vp, bounds))));
  source.isInstantTerrainBusy = () => !destroyed && !signal.aborted && (!!active && !active.ahead || !!pending && !pending.ahead);
  source.instantViewportStats = stats;
  if (!installViewportLayerDrawing(osd, source)) throw new Error('Viewport terrain requires the OSD canvas drawer');
  if (!signal.aborted) {
    signal.addEventListener('abort', stop, { once: true });
    if (options.saveRestingFrame) {
      osd.addHandler?.('animation-finish', scheduleSave);
      osd.addHandler?.('viewport-change', scheduleSave);
    }
    for (const name of events) osd.addHandler?.(name, refresh);
    // A saved native frame already has all of its pixels. It can be presented
    // while a separate read or render prepares coverage for faraway pans.
    startRestore();
    refresh();
  }
  return { source, refresh, isBusy: () => !!active || !!pending,
    hasVisibleTerrain: () => desiredKey !== undefined, stats };
}
