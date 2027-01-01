import { touchTerrainBudget, type TerrainFrameCache } from './terrain-frame-cache';
import { settleMaterials } from '../liquids/simulation/mode';
import { installTerrainDisplay } from './terrain-display';
import { releaseTerrainImage } from "./terrain-frame";
import type { WorldEdgeDetail } from "./world-edge-detail";
import { terrainTransitionScale, terrainViewportScale } from '../osd-pixel-rendering';
import { flightCamera, flyingToPOI } from '../poi-flight';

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
  inFlight?: boolean;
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

// A touch-capable desktop can use the smaller texture cache without
// downsizing the map. Only the primary touch pointer needs pinch sizing.
function usePinchGrid(budget: number | undefined) {
  return !!budget && !!window.matchMedia?.('(pointer: coarse)').matches;
}

/** A WebGL canvas resize can wait for every outstanding GPU draw. Keep its
 * dimensions fixed through a pinch. Only the world origin and sample stride
 * change. The other OSD layers still use the device's full resolution. */
export function touchTerrainGrid(visible: ViewportTerrainBounds, screen: { x: number; y: number }, dpr: number) {
  if (!(screen.x > 0 && screen.y > 0)) return;
  const ratio = Math.min(2, dpr, Math.sqrt(1_228_800 / (screen.x * screen.y)));
  // Leave room for a drag and for rounding both edges to world pixels.
  const dimension = (n: number) => Math.min(4096, Math.ceil((n * ratio * 1.16 + 1) / 32) * 32);
  const pixelWidth = dimension(screen.x), pixelHeight = dimension(screen.y);
  const pitch = Math.max(1, visible.width / Math.min(screen.x * ratio, pixelWidth - 1),
    visible.height / Math.min(screen.y * ratio, pixelHeight - 1));
  // The fixed buffer already limits memory. A second rounding to a power
  // of two can throw away nearly half the samples along each axis.
  return { pixelWidth, pixelHeight, scale: Math.ceil(pitch) };
}

function padTouchTerrain(area: InstantTerrainViewportPlan, grid: NonNullable<ReturnType<typeof touchTerrainGrid>>,
  bounds: ViewportTerrainBounds): InstantTerrainViewportPlan {
  const { scale } = area;
  const axis = (start: number, length: number, from: number, span: number, capacity: number) => {
    const low = Math.floor(from / scale), high = Math.ceil((from + span) / scale);
    const size = Math.min(capacity, high - low);
    const origin = Math.max(low, Math.min(high - size, start / scale - Math.floor((size - length) / 2)));
    return { start: origin * scale, size };
  };
  const x = axis(area.x, area.pixelWidth, bounds.x, bounds.width, grid.pixelWidth);
  const y = axis(area.y, area.pixelHeight, bounds.y, bounds.height, grid.pixelHeight);
  return { x: x.start, y: y.start, width: x.size * scale, height: y.size * scale,
    scale, pixelWidth: x.size, pixelHeight: y.size };
}

export function planInstantTerrainViewport(viewport: any, bounds: ViewportTerrainBounds, current = true): InstantTerrainViewportPlan | null {
  const area = viewport.getBounds(current);
  const visible = area.getBoundingBox?.() ?? area;
  const grid = usePinchGrid(touchTerrainBudget()) ? touchTerrainGrid(visible, viewport.getContainerSize(), density()) : undefined;
  return planArea(visible, bounds, grid?.scale ?? terrainViewportScale(viewport, current));
}

function planArea(visible: ViewportTerrainBounds, bounds: ViewportTerrainBounds, scale: number): InstantTerrainViewportPlan | null {
  const x = Math.max(bounds.x, visible.x), y = Math.max(bounds.y, visible.y);
  const right = Math.min(bounds.x + bounds.width, visible.x + visible.width);
  const bottom = Math.min(bounds.y + bounds.height, visible.y + visible.height);
  if (![x, y, right, bottom, scale].every(Number.isFinite) || right <= x || bottom <= y || scale < 1) return null;
  const left = Math.floor(x / scale) * scale, top = Math.floor(y / scale) * scale;
  const pixelWidth = Math.ceil((right - left) / scale), pixelHeight = Math.ceil((bottom - top) / scale);
  return { x: left, y: top, width: pixelWidth * scale, height: pixelHeight * scale, scale, pixelWidth, pixelHeight };
}

/** Resizing a WebGL canvas can force the browser to wait for the GPU.
 * Reuse its dimensions on neighboring zoom steps by extending only the
 * trailing margins. Keep the existing grid origin, scale and world clip.
 * Limit growth to one eighth per axis and leave large buffers unchanged. */
export function fitLiveTerrainBuffer(plan: InstantTerrainViewportPlan, previous: InstantTerrainViewportPlan | undefined,
  bounds: ViewportTerrainBounds, budget = 4 * 1024 * 1024): InstantTerrainViewportPlan {
  if (!previous || plan.pixelWidth < 256 || plan.pixelHeight < 256 || !Number.isInteger(plan.scale)) return plan;
  const fit = (n: number, before: number, available: number) => {
    const step = n >= 1024 ? 128 : n >= 512 ? 64 : 32;
    const target = n <= before && before <= n * 1.125 ? before : Math.ceil(n / step) * step;
    return target * plan.scale <= available ? target : n;
  };
  const pixelWidth = fit(plan.pixelWidth, previous.pixelWidth, bounds.x + bounds.width - plan.x);
  const pixelHeight = fit(plan.pixelHeight, previous.pixelHeight, bounds.y + bounds.height - plan.y);
  if ((pixelWidth === plan.pixelWidth && pixelHeight === plan.pixelHeight) || pixelWidth * pixelHeight > budget)
    return plan;
  return { ...plan, pixelWidth, pixelHeight, width: pixelWidth * plan.scale, height: pixelHeight * plan.scale };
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

function coversCamera(region: InstantTerrainViewportPlan, camera: InstantTerrainViewportPlan): boolean {
  return region.scale === camera.scale && region.x <= camera.x && region.y <= camera.y &&
    region.x + region.width >= camera.x + camera.width && region.y + region.height >= camera.y + camera.height;
}

/** At wide zooms one frame on the camera's sample grid can cover every pan
 * for a bounded increase over rendering the visible portion alone. */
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
  renderFrame: (plan: InstantTerrainViewportPlan, signal: AbortSignal) => Promise<CanvasImageSource>;
  firstPaint: (image: CanvasImageSource) => void;
  liveReady?: () => boolean;
  /** Submit the first live camera while artwork loads. Return true only once
   * that backend owns the complete view. False selects the normal frame path. */
  openLive?: (submit: () => boolean) => Promise<boolean>;
  openingFrame?: () => Promise<{
    image: HTMLImageElement | HTMLCanvasElement; plan: InstantTerrainViewportPlan; current: () => boolean;
  } | undefined>;
  liveCache?: () => TerrainFrameCache | undefined;
  cachedLiveFrame?: (area: InstantTerrainViewportPlan, maxScale: number) => InstantTerrainViewportPlan | undefined;
  waitForLiveFrame?: (signal: AbortSignal) => Promise<void>;
  liveFrame?: (plan: InstantTerrainViewportPlan) => HTMLCanvasElement | undefined;
  restoreFrame?: () => Promise<{ plan: InstantTerrainViewportPlan; image: CanvasImageSource } | undefined>;
  saveRestingFrame?: (plan: InstantTerrainViewportPlan, image: CanvasImageSource) => void;
  isSavedFrame?: (image: CanvasImageSource) => boolean;
  /** No terrain intersects the camera; readiness must not wait for a tile. */
  emptyView?: () => void;
  onFailure: (error: unknown) => void;
  revision?: () => number;
  /** Extra decoded pixels, excluding the currently displayed complete frame. */
  maxRetainedPixels?: number;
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
  const stats = { frames: 0, discarded: 0, renderMs: 0, firstDrawMs: 0, shadedPixels: 0 };
  const started = performance.now();
  type Request = { plan: InstantTerrainViewportPlan; key: string; revision: number; ahead?: boolean };
  type Frame = Request & { image: CanvasImageSource; lastUsed?: number };
  let drawNumber = 0;
  let frame: Frame | undefined;
  let restoring = !!options.restoreFrame;
  let directOpening = false, submitted = false;
  let saved: Awaited<ReturnType<NonNullable<typeof options.openingFrame>>>;
  let savedVersion = 0, waitingForCamera = false, surfaceLost = false;
  function cameraPending(value: boolean) {
    if (waitingForCamera === value) return;
    waitingForCamera = value;
    osd.raiseEvent?.('terrain-camera-pending', { pending: value });
  }
  function loseSavedSurface() {
    surfaceLost = true;
    if (painted) cameraPending(true);
    osd.forceRedraw?.();
  }
  function detachSaved() {
    saved?.image.removeEventListener('webglcontextlost', loseSavedSurface);
    saved = undefined;
  }
  let retained: Frame[] = [];
  // An in-flight change of camera may evict a still-visible image from the
  // navigation cache. Keep its pixels until the drawer actually replaces them.
  let displayed = new Set<Frame>();
  const evicted = new Set<Frame>();
  const screen = osd.viewport.getContainerSize?.();
  const screenPixels = screen ? screen.x * screen.y * density() ** 2 : 0;
  // Nearby full-resolution cameras and their enclosing levels must coexist
  // across a reversal. Size the budget to the display with a hard upper bound.
  const touchBudget = touchTerrainBudget();
  const pinchGrid = usePinchGrid(touchBudget);
  const maxRetainedPixels = Math.max(0, options.maxRetainedPixels ?? touchBudget ??
    Math.min(24 * 1024 * 1024, Math.max(8 * 1024 * 1024, screenPixels * 20)));
  Object.defineProperties(stats, {
    retainedFrames: { enumerable: true, get: () => evicted.size + retained.length },
    retainedBytes: { enumerable: true, get: () => [...evicted, ...retained].reduce(
      (pixels, entry) => pixels + entry.plan.pixelWidth * entry.plan.pixelHeight, 0) * 4 },
  });
  let pending: Request | undefined;
  let active: Request | undefined;
  let desiredKey: string | undefined;
  let targetCovered = false;
  let desiredPlan: InstantTerrainViewportPlan | null = null;
  let controller: AbortController | undefined;
  let destroyed = false, failed = false, painted = false;
  const revision = () => options.revision?.() ?? 0;
  const events = ['pan', 'zoom', 'viewport-change', 'animation', 'animation-finish', 'resize', 'rotate', 'flip'];
  const cameraInputs = ['pan', 'zoom', 'resize', 'rotate', 'flip'];
  const vp = osd.viewport;
  const targetPlan = () => planInstantTerrainViewport(vp, bounds, false);
  let edges: WorldEdgeDetail | undefined;
  let edgeRequest: Promise<void> | undefined, artScheduled = false;
  const edgeArea = (p: InstantTerrainViewportPlan) => ({ left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height });
  const requestKey = (plan: InstantTerrainViewportPlan, version: number) =>
    [plan.x, plan.y, plan.pixelWidth, plan.pixelHeight, plan.scale, version].join('/');
  let preloadTimer: ReturnType<typeof setTimeout> | undefined;
  let preloadCamera: string | undefined;
  const attemptedPreloads = new Set<string>();
  let wheelFocus: InstantTerrainViewportPlan | null = null;
  function prepareZoomFocus(event: { refPoint?: { x: number; y: number } }) {
    const point = event.refPoint;
    if (!point || !painted || !options.preloadZoom) return;
    if (vp.getZoom(false) < vp.getZoom(true)) { wheelFocus = null; return; }
    const rect = vp.getBounds(false), view = rect.getBoundingBox?.() ?? rect;
    const width = vp.getBoundsNoRotate(false).width, size = vp.getContainerSize();
    const budget = Math.min(maxRetainedPixels, 3 * 1024 * 1024);
    // OSD owns the spring and reference point. Prepare the native pixels at
    // that point even when a wheel gesture starts away from the resting focus.
    const fraction = Math.min(1, size.x * density() / width, Math.sqrt(budget / (view.width * view.height)));
    wheelFocus = planArea({ x: point.x - (point.x - view.x) * fraction,
      y: point.y - (point.y - view.y) * fraction, width: view.width * fraction,
      height: view.height * fraction }, bounds, 1);
    schedulePreload();
  }
  function schedulePreload() {
    if (!options.preloadZoom || !painted || (disposeDisplay && options.liveReady?.()) || preloadTimer || active || pending || signal.aborted) return;
    preloadTimer = setTimeout(() => {
      preloadTimer = undefined;
      const current = planInstantTerrainViewport(vp, bounds);
      if (!current || signal.aborted || active || pending || destroyed) return;
      const moving = Math.abs(vp.getZoom(true) / vp.getZoom(false) - 1) > .001;
      if (moving && !wheelFocus) return;
      const version = revision(), camera = requestKey(current, version);
      if (camera !== preloadCamera) { preloadCamera = camera; attemptedPreloads.clear(); }
      const candidates: Array<InstantTerrainViewportPlan | null> = [];
      if (wheelFocus && (wheelFocus.x >= current.x + current.width || wheelFocus.y >= current.y + current.height ||
        wheelFocus.x + wheelFocus.width <= current.x || wheelFocus.y + wheelFocus.height <= current.y)) wheelFocus = null;
      if (wheelFocus) {
        for (const part of missingAtScale(wheelFocus)) candidates.push(planArea(part, bounds, 1));
      }
      if (!moving && current.scale > 1) {
        // Give a zoom-in its real pixels before spending worker time on
        // the wider view. Include native samples at the resting focus so a
        // wheel burst can cross more than one level without losing terrain.
        const budget = Math.min(maxRetainedPixels, current.pixelWidth * current.pixelHeight, 3 * 1024 * 1024);
        const focus = (scale: number) => {
          const fraction = Math.min(1, scale / current.scale * Math.sqrt(budget / (current.pixelWidth * current.pixelHeight)));
          return planArea({ x: current.x + current.width * (1 - fraction) / 2,
            y: current.y + current.height * (1 - fraction) / 2,
            width: current.width * fraction, height: current.height * fraction }, bounds, scale);
        };
        if (budget > 0) {
          candidates.push(focus(1));
          for (let scale = Math.floor(current.scale / 2); scale > 1; scale = Math.floor(scale / 2)) candidates.push(focus(scale));
        }
        candidates.push(planArea({ x: current.x - current.width / 2, y: current.y - current.height / 2,
          width: current.width * 2, height: current.height * 2 }, bounds, current.scale * 2));
      }
      // Shade just the uncovered strips around a resting camera. A short drag
      // can then expose finished pixels even at native zoom, with no new draw.
      if (!moving && options.padNavigation) {
        const padded = navigationRegion(current, bounds);
        if (padded.pixelWidth * padded.pixelHeight <= maxRetainedPixels)
          for (const part of missingAtScale(padded)) candidates.push(planArea(part, bounds, current.scale));
      }
      for (const plan of candidates) {
        if (!plan || hasDetail(plan)) continue;
        const key = requestKey(plan, version);
        if (attemptedPreloads.has(key)) continue;
        attemptedPreloads.add(key);
        if (edges && current.scale > 1 && plan.scale === 1) {
          const size = vp.getContainerSize(), ratio = density();
          const wanted = () => !signal.aborted && !destroyed && !failed && desiredKey === camera;
          void edges.prefetch(edgeArea(plan), size.x * ratio, size.y * ratio, wanted)
            .catch(error => { if (wanted()) console.warn('[Terrain edges] Focus pixels unavailable', error); });
        }
        pending = { plan, key, revision: version, ahead: true };
        pump();
        break;
      }
    }, 40);
  }
  let wasMoving = false;
  // A long spring tail can flip nearest-neighbor samples at stone and
  // material edges after the camera looks still. Bound the remaining motion
  // at the viewport corners, including zoom around an off-center pointer.
  function finishSubpixelMotion() {
    const x = vp.centerSpringX, y = vp.centerSpringY, zoom = vp.zoomSpring;
    if (!zoom || !x || !y || flyingToPOI(vp) || vp.getFlip() || vp.getRotation(true) || vp.getRotation(false)) return;
    if (zoom.isAtTargetValue() && x.isAtTargetValue() && y.isAtTargetValue()) {
      if (wasMoving) edges?.finishEdgeReveal(0);
      wasMoving = false;
      return;
    }
    wasMoving = true;
    const a = vp.getCenter(true), b = vp.getCenter(false), size = vp.getContainerSize();
    const scale = vp.getZoom(false);
    const shift = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) * size.x * scale;
    const stretch = Math.max(size.x, size.y) * Math.abs(scale / vp.getZoom(true) - 1) / 2;
    const remaining = (shift + stretch) * density();
    edges?.finishEdgeReveal(remaining);
    if (!(remaining < .125)) return;
    // The tiles for this frame are already positioned. Expire only the
    // deadlines so OSD applies the exact pivot and target together next tick.
    x.target.time = x.current.time;
    y.target.time = y.current.time;
    zoom.target.time = zoom.current.time;
  }
  let lastArt: ReturnType<typeof edgeArea> | undefined;
  function prepareArt() {
    if (!flyingToPOI(vp)) osd.staticBackgroundResidency?.prepareCamera();
    if (!edges || artScheduled) return;
    artScheduled = true;
    queueMicrotask(() => {
      artScheduled = false;
      const plan = targetPlan();
      if (!edges || !plan) return;
      const size = osd.viewport.getContainerSize(), ratio = density();
      const area = edgeArea(plan);
      const previous = lastArt;
      lastArt = { ...area };
      // A fast diagonal drag can cross a 256-cell strip before its scene
      // and terrain jobs finish. Lead by at most one chunk on desktop.
      if (!touchBudget && previous && plan.scale <= 2 && plan.width * plan.height <= 4_000_000 &&
          previous.right > area.left && previous.left < area.right &&
          previous.bottom > area.top && previous.top < area.bottom) {
        const lead = (delta: number) => Math.max(0, Math.min(512, delta * 9));
        area.left -= lead(previous.left - area.left);
        area.top -= lead(previous.top - area.top);
        area.right += lead(area.right - previous.right);
        area.bottom += lead(area.bottom - previous.bottom);
      }
      const request = edges.prepare(area, size.x * ratio, size.y * ratio, () => !signal.aborted);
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
    const recent = [...useful].reverse().sort((a, b) =>
      Number(!!a.ahead) - Number(!!b.ahead) || overlapOrder(a, b));
    // Intermediate frames at one level must not crowd the previous zoom
    // levels out of the pixel budget during a long wheel gesture.
    const levels = new Map<number, Frame>();
    for (const entry of recent) if (!levels.has(entry.plan.scale)) levels.set(entry.plan.scale, entry);
    const ranked = [...levels.values()].sort((a, b) => overlapOrder(a, b) || a.plan.scale - b.plan.scale);
    for (const entry of recent) if (levels.get(entry.plan.scale) !== entry) ranked.push(entry);
    const needed = desiredPlan;
    // Keep the closest enclosing zoom-out, or the broadest previous camera
    // when the entire gesture stayed at native resolution.
    if (ranked.length) {
      const parent = needed && ranked.filter(({ plan: p }) => p.scale > needed.scale && p.x <= needed.x &&
        p.y <= needed.y && p.x + p.width >= needed.x + needed.width && p.y + p.height >= needed.y + needed.height)
        .sort((a, b) => a.plan.scale - b.plan.scale)[0];
      const wide = parent || [...ranked].sort((a, b) => overlapOrder(a, b)
        || b.plan.width * b.plan.height - a.plan.width * a.plan.height)[0];
      ranked.unshift(...ranked.splice(ranked.indexOf(wide), 1));
    }
    // Keep the pixels a visitor actually used ahead of predicted zooms.
    // Partial frames from the same completed view have the same timestamp.
    // Repeated work at one focus must not evict a complete distant view.
    if (options.preloadZoom) ranked.sort((a, b) =>
      (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || Number(!!a.ahead) - Number(!!b.ahead));
    // A new margin or strip may own only part of the visible camera. Keep
    // its other native samples ahead of any speculative zoom-out.
    if (needed && !coversCamera(frame!.plan, needed)) {
      const visible = (p: InstantTerrainViewportPlan) => p.scale === needed.scale &&
        p.x < needed.x + needed.width && p.y < needed.y + needed.height &&
        p.x + p.width > needed.x && p.y + p.height > needed.y;
      ranked.sort((a, b) => Number(visible(b.plan)) - Number(visible(a.plan)));
    }
    const kept = new Set<Frame>();
    let pixels = 0;
    for (const entry of ranked) {
      const size = entry.plan.pixelWidth * entry.plan.pixelHeight;
      if (kept.size < 32 && pixels + size <= maxRetainedPixels) { kept.add(entry); pixels += size; }
      else evict(entry);
    }
    retained = useful.filter(entry => kept.has(entry));
  }

  let savedCamera: string | undefined, captureNext = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let openingTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleSave() {
    // Direct cameras save the complete set of resting surfaces together.
    if (touchBudget || directOpening || !options.saveRestingFrame || signal.aborted || !painted) return;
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

  function materialChanged(): void {
    if (destroyed || signal.aborted || !options.liveReady?.()) return;
    livePlan = nominal = undefined;
    liveCanvas = undefined;
    osd.forceRedraw?.();
  }
  function stop(): void {
    if (settleMaterials) osd.removeHandler?.('material-preview-change', materialChanged);
    detachSaved();
    cameraPending(false);
    edges?.setNavigation(false);
    edges = undefined;
    clearTimeout(saveTimer);
    clearTimeout(openingTimer);
    clearTimeout(preloadTimer);
    osd.removeHandler?.('zoom', prepareZoomFocus);
    osd.removeHandler?.('animation-finish', scheduleSave);
    osd.removeHandler?.('viewport-change', scheduleSave);
    osd.removeHandler?.('viewport-change', finishSubpixelMotion);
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
    const next = { ...request, image };
    if (request.ahead && frame) {
      // An offscreen margin must not displace the user's displayed camera.
      remember(next);
    } else {
      const previous = frame;
      frame = next;
      if (previous) remember(previous);
    }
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
    if (active || !pending || restoring || destroyed || failed || signal.aborted) return;
    const request = pending;
    pending = undefined;
    active = request;
    const drawController = controller = new AbortController();
    const began = performance.now();
    void Promise.resolve().then(async () => {
      drawController.signal.throwIfAborted();
      return options.renderFrame(request.plan, drawController.signal);
    }).then(image => {
      if (destroyed || signal.aborted || drawController.signal.aborted || request.revision !== revision()
        || (!request.ahead && request.key !== desiredKey && desiredPlan && coveringFrame(desiredPlan))) {
        releaseImage(image);
        stats.discarded++;
        return;
      }
      if (!image) throw new Error('Viewport terrain returned no frame');
      publishFrame(request, image);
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
    if ((painted || directOpening) && disposeDisplay && options.liveReady?.()) {
      pending = undefined;
      if (!painted) {
        desiredPlan = planInstantTerrainViewport(vp, bounds);
        desiredKey = desiredPlan ? requestKey(desiredPlan, revision()) : undefined;
        if (!desiredPlan) options.emptyView?.();
      }
      return;
    }
    try {
      const plan = painted ? targetPlan() : planInstantTerrainViewport(vp, bounds);
      desiredPlan = plan;
      targetCovered = false;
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
      if (moving && active) {
        const region = active.plan;
        if (region.scale > plan.scale || region.x + region.width <= plan.x || region.y + region.height <= plan.y
          || region.x >= plan.x + plan.width || region.y >= plan.y + plan.height) controller?.abort();
      }
      const complete = coveringFrame(plan);
      const missing = !complete && painted && options.padNavigation ? missingAtScale(plan) : undefined;
      targetCovered = !!complete || missing?.length === 0;
      if (targetCovered) { pending = undefined; schedulePreload(); return; }
      // A finer in-flight focus patch can cover the next wheel step. Let
      // overlapping work finish once instead of restarting it on every event.
      if (active?.ahead && !coversCamera(active.plan, plan)) {
        const p = active.plan, cx = plan.x + plan.width / 2, cy = plan.y + plan.height / 2;
        if (p.scale > plan.scale || cx < p.x || cy < p.y || cx >= p.x + p.width || cy >= p.y + p.height) controller?.abort();
      }
      if (active?.revision === version && !controller?.signal.aborted && coversCamera(active.plan, plan)) {
        pending = undefined;
        return;
      }
      if (pending?.revision === version && coversCamera(pending.plan, plan)) {
        if (!active) queueMicrotask(pump);
        return;
      }
      // Allow a little camera movement before the worker replies. Larger
      // offscreen margins can wait until the visible terrain is on screen.
      let region = (options.cacheWideWorld && wideWorldRegion(plan, bounds, maxRetainedPixels))
        || (options.padNavigation && moving ? navigationRegion(plan, bounds, 32) : plan);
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
    if (complete) complete.ahead = false;
    const target = plan?.scale;
    // The camera moves continuously between power-of-two sample grids. A
    // completed neighbouring level still carries useful pixels across that
    // boundary. Only bridge one level, and only with this seed's valid data.
    // Native frames always win; distant overviews never become giant squares.
    const ratio = density();
    const maxScale = painted && target ? Math.max(target, terrainTransitionScale(viewport)) : target;
    const frames = complete ? [complete] : availableFrames().filter(entry => entry.revision === revision()
      && maxScale !== undefined && entry.plan.scale <= maxScale).sort((a, b) =>
      Number(a.plan.scale === target) - Number(b.plan.scale === target) || b.plan.scale - a.plan.scale);
    const visibleFrames = new Set<Frame>();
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
    if (options.preloadZoom && plan && !osd.isAnimating?.()
      && (complete || (targetCovered && desiredPlan && coversCamera(desiredPlan, plan)))) {
      const stamp = ++drawNumber;
      for (const entry of visibleFrames) if (entry.plan.scale === plan.scale) entry.lastUsed = stamp;
    }
    if (plan) saveCamera(plan, frames, complete || undefined);
    // Readiness concerns the actual pixels drawn. A retained, finer view or
    // several adjacent finished frames can cover a moving camera completely.
    let drawn = complete || undefined;
    if (!painted && !drawn && plan) {
      if (frames.length && !outside(plan, frames.map(entry => entry.plan)).length) drawn = frames.at(-1);
    }
    if (drawn) markFirstDraw(drawn.image, drawn.key);
    displayed = visibleFrames;
    for (const entry of evicted) {
      if (visibleFrames.has(entry)) continue;
      releaseImage(entry.image);
      evicted.delete(entry);
    }
    return true;
  };
  // A saved camera can be ready while Firefox stops animation frames
  // during shader linking. The GPU fence can also resolve just after OSD
  // updated. Give either source a draw in the next task. A natural draw
  // cancels it, and only the attached source can signal the first paint.
  function scheduleOpeningDraw() {
    if (painted || openingTimer !== undefined) return;
    openingTimer = setTimeout(() => {
      openingTimer = undefined;
      if (!saved && !directOpening) return;
      if (destroyed || signal.aborted || failed || painted || !osd.isOpen?.()) return;
      // A spring target can change before OSD reports animation, and
      // blending tiles also count as animation at a still camera.
      const live = vp.getBounds(true), target = vp.getBounds(false);
      const scale = vp.getContainerSize().x / live.width;
      const drift = Math.max(Math.abs(live.x - target.x), Math.abs(live.y - target.y),
        Math.abs(live.width - target.width), Math.abs(live.height - target.height));
      if (live.degrees !== target.degrees || !(scale > 0 && drift * scale < .01)) return;
      const world = osd.world;
      for (let i = 0; i < world.getItemCount(); ++i) {
        if (world.getItemAt(i)?.source !== source) continue;
        try {
          world.update(true);
          world.draw();
          osd.raiseEvent?.('update-viewport', {});
        } catch (error) { fail(error); }
        return;
      }
    }, 0);
  }
  function markFirstDraw(firstImage: CanvasImageSource, key?: string) {
    if (!painted && !signal.aborted) {
      painted = true;
      clearTimeout(openingTimer);
      if (vp.update) {
        // Artwork for the incoming seed is attached before first paint. The
        // outgoing seed can still be present until the first-paint callback.
        for (const registered of layerHooks.get(osd)!.sources.keys())
          if (registered.__worldEdgeDetail) edges = registered.__worldEdgeDetail;
        edges?.setNavigation(true);
        if (!touchBudget) osd.addHandler?.('viewport-change', finishSubpixelMotion);
        for (const name of cameraInputs) osd.addHandler?.(name, prepareArt);
        prepareArt();
      }
      if (options.isSavedFrame?.(firstImage)) savedCamera = key;
      else scheduleSave();
      schedulePreload();
      stats.firstDrawMs = performance.now() - started;
      // The bridge removes old world items here. Wait until CanvasDrawer has
      // finished iterating that same array, including the new scene/POI layers.
      queueMicrotask(() => { if (!destroyed && !signal.aborted) options.firstPaint(firstImage); });
    }
  }
  let livePlan: InstantTerrainViewportPlan | undefined, liveCanvas: HTMLCanvasElement | undefined;
  let savingLive: InstantTerrainViewportPlan | undefined;
  function saveLiveView(plan: InstantTerrainViewportPlan, image: HTMLCanvasElement) {
    if (!captureNext || !options.saveRestingFrame || !options.waitForLiveFrame) return;
    captureNext = false;
    const key = requestKey(plan, revision());
    if (savingLive === plan || key === savedCamera) return;
    savingLive = plan;
    void options.waitForLiveFrame(signal).then(() => {
      if (signal.aborted || destroyed || livePlan !== plan || osd.isAnimating?.()) return;
      options.saveRestingFrame!(plan, image);
      savedCamera = key;
    }).catch(() => {}).finally(() => { if (savingLive === plan) savingLive = undefined; });
  }
  // The padded image follows the spring. Always advance the ordinary
  // camera as well so stopping or reversing selects the same pixel grid.
  let nominal: InstantTerrainViewportPlan | undefined;
  let liveCache: TerrainFrameCache | undefined;
  // Firefox filters a transformed canvas relative to its outside edges.
  // Keep the last few resting cameras' geometry even when their GPU textures
  // are evicted. Recreating a different margin shifts the samples on screen.
  const recentViews: { area: InstantTerrainViewportPlan; plan: InstantTerrainViewportPlan }[] = [];
  function rememberView(area: InstantTerrainViewportPlan, plan: InstantTerrainViewportPlan) {
    if (recentViews[0]?.plan === plan || plan.inFlight) return;
    const index = recentViews.findIndex(entry => entry.plan === plan);
    if (index >= 0) recentViews.splice(index, 1);
    else if (recentViews.length === 8) recentViews.pop();
    recentViews.unshift({ area, plan });
  }
  let paddingUnavailable = false;
  const pixelsOf = (p: InstantTerrainViewportPlan) => p.pixelWidth * p.pixelHeight;
  function covers(p: ViewportTerrainBounds, c: ViewportTerrainBounds) {
    return p.x <= c.x && p.y <= c.y && p.x + p.width >= c.x + c.width && p.y + p.height >= c.y + c.height;
  }
  function outwardView(cache: TerrainFrameCache, plan: InstantTerrainViewportPlan, visible: ViewportTerrainBounds, destination: ViewportTerrainBounds,
    scale: number, pitch: number, target: number) {
    if (!(pixelsOf(plan) >= cache.budget / 2 && pitch < target && scale > 1 &&
      plan.width >= bounds.width * .86 && plan.width < bounds.width &&
      destination.width > visible.width && destination.height > visible.height)) return;
    const ratio = Math.min(1.2, Number(osd.zoomPerScroll));
    if (!(ratio > 1)) return;
    // Use the spring's current anchor only to estimate how far to extend
    // vertically. Presentation independently checks actual visible bounds.
    const focus = Math.max(0, Math.min(1, (visible.y - destination.y) / (destination.height - visible.height)));
    const growth = destination.height * (ratio - 1);
    const margin = scale * 64;
    const y = Math.min(plan.y, destination.y - growth * focus - margin);
    const end = Math.max(plan.y + plan.height, destination.y + destination.height + growth * (1 - focus) + margin);
    const full = planArea({ x: bounds.x, y, width: bounds.width, height: end - y }, bounds, scale);
    if (!full || pixelsOf(full) > Math.min(touchBudget ?? 13 * 1024 * 1024, pixelsOf(plan) * 1.44) ||
        Math.max(full.pixelWidth, full.pixelHeight) > Math.min(8192, cache.maximum)) return;
    return { ...full, temporaryView: true };
  }
  function prepareDisplay(view: any) {
    if (signal.aborted || destroyed || !options.liveReady?.()) { livePlan = nominal = undefined; return; }
    const cache = options.liveCache?.();
    if (cache !== liveCache) {
      liveCache = cache;
      recentViews.length = 0;
      livePlan = nominal = undefined;
      liveCanvas = undefined;
      paddingUnavailable = false;
    }
    const box = (current: boolean) => { const r = view.getBounds(current); return r.getBoundingBox?.() ?? r; };
    const visible = box(true);
    const next = flightCamera(view);
    const ratio = next && !view.getRotation?.(true) && !view.getFlip?.() ? view.getZoom(true) / next.zoom : 0;
    const destination = ratio && next ? {
      x: next.x - visible.width * ratio / 2, y: next.y - visible.height * ratio / 2,
      width: visible.width * ratio, height: visible.height * ratio,
    } : box(false);
    const screen = view.getContainerSize(), pixels = Math.max(1, screen.x * density());
    const pitch = view.getBoundsNoRotate(true).width / pixels;
    // Sample the current display at device resolution. On a wheel zoom include
    // the next step's density so its intermediate frames can reuse the pixels.
    const destinationPitch = ratio ? destination.width / pixels : view.getBoundsNoRotate(false).width / pixels;
    const grid = pinchGrid ? touchTerrainGrid(visible, screen, density()) : undefined;
    const scale = grid?.scale ?? Math.max(1, Math.floor(Math.min(pitch, Math.max(pitch / 1.25, destinationPitch))));
    const coverage = planArea(visible, bounds, scale);
    if (!coverage) { livePlan = nominal = undefined; return; }
    const maxScale = grid?.scale ?? Math.max(1, pitch);
    // A denser grid is useful in transition, but it samples different
    // world positions. At the destination the same camera must select the
    // same world-aligned grid regardless of the preceding zoom direction.
    const usable = (plan: InstantTerrainViewportPlan) =>
      grid || (!next && pitch === destinationPitch) ? plan.scale === scale : plan.scale <= maxScale;
    const prior = nominal ?? livePlan;
    const track = !grid && !next && scale > 1 && scale === Math.floor(destinationPitch);
    const resting = track && pitch === destinationPitch && visible.x === destination.x && visible.y === destination.y;
    const hold = prior && usable(prior) && covers(prior, coverage) && liveCanvas;
    if (!nominal && hold && livePlan && liveCanvas) {
      if (resting) rememberView(coverage, livePlan);
      saveLiveView(livePlan, liveCanvas);
      return { canvas: liveCanvas, plan: livePlan, bounds };
    }
    // Cover one native spring step in a single render. OSD still moves its
    // own camera on every animation frame, including over the padding.
    const ahead = next && pitch === destinationPitch ? .4 : .18;
    const dx = Math.min(visible.width * ahead, Math.max(0, visible.x - destination.x));
    const dy = Math.min(visible.height * ahead, Math.max(0, visible.y - destination.y));
    const right = Math.min(visible.width * ahead, Math.max(0, destination.x + destination.width - visible.x - visible.width));
    const bottom = Math.min(visible.height * ahead, Math.max(0, destination.y + destination.height - visible.y - visible.height));
    const margin = 32 * scale;
    let cached = hold ? prior : options.cachedLiveFrame?.(coverage, maxScale);
    if (track && prior && prior.scale !== scale && recentViews.length) {
      const target = resting ? coverage : planArea(destination, bounds, scale);
      if (target) {
        const returned = recentViews.find(({ area, plan }) => area.scale === scale &&
          area.x === target.x && area.y === target.y && area.width === target.width &&
          area.height === target.height && covers(plan, coverage));
        if (returned) cached = returned.plan;
      }
    }
    let region = cached && usable(cached) ? cached : grid ? padTouchTerrain(coverage, grid, bounds) : fitLiveTerrainBuffer(
      planArea({ x: visible.x - dx - margin, y: visible.y - dy - margin,
        width: visible.width + dx + right + margin * 2, height: visible.height + dy + bottom + margin * 2 }, bounds, scale)!,
      // Only extend the reuse budget for transient desktop frames. Changing
      // the texture extent can change browser sampling on a wide still view.
      prior, bounds, !touchBudget && (next || pitch !== destinationPitch) ? 8 * 1024 * 1024 : undefined);
    // Ordinary OSD wheel and pinch springs have no flight camera. Their
    // intermediate zoom levels are just as transient as a guided flight.
    if ((next || pitch !== destinationPitch) && region !== cached) {
      if (next && (pixelsOf(region) > 14 * 1024 * 1024 || Math.max(region.pixelWidth, region.pixelHeight) > 8192))
        region = planArea(visible, bounds, Math.max(1, Math.floor(pitch)))!;
      region = { ...region, inFlight: true };
    }
    if (nominal && livePlan && liveCanvas && pitch < destinationPitch && livePlan.scale <= region.scale &&
        livePlan.x <= Math.max(bounds.x, coverage.x) && livePlan.y <= Math.max(bounds.y, coverage.y) &&
        livePlan.x + livePlan.width >= Math.min(bounds.x + bounds.width, coverage.x + coverage.width) &&
        livePlan.y + livePlan.height >= Math.min(bounds.y + bounds.height, coverage.y + coverage.height)) {
      if (!hold) cache?.reserve(region);
      nominal = region;
      return { canvas: liveCanvas, plan: livePlan, bounds };
    }
    if (!grid && !nominal && cache && !paddingUnavailable && region !== cached && livePlan &&
        pixelsOf(livePlan) > cache.budget / 2 && cache.get(livePlan)?.texture) {
      const extra = outwardView(cache, region, visible, destination, scale, pitch, destinationPitch);
      if (extra) {
        // These two ordinary frames exceed the budget together. Evict the
        // older textures before allocating the larger drawing buffer.
        cache.reserve(region);
        try {
          const canvas = options.liveFrame!(extra);
          if (canvas) {
            nominal = region;
            livePlan = extra;
            liveCanvas = canvas;
            return { canvas, plan: extra, bounds };
          }
        } catch {
          // Retry the normal camera once without optional padding. Its own
          // failure still reaches the existing renderer recovery path.
          paddingUnavailable = true;
        }
      }
    }
    nominal = undefined;
    try {
      const canvas = options.liveFrame!(region);
      if (canvas) {
        if (resting) rememberView(coverage, region);
        livePlan = region; liveCanvas = canvas; scheduleSave();
        return { canvas, plan: region, bounds };
      }
    } catch (error) { queueMicrotask(() => { if (!destroyed && !signal.aborted) fail(error); }); }
    livePlan = nominal = undefined;
  }
  const disposeDisplay = options.liveFrame && installTerrainDisplay(osd, source, (view, attach) => {
    if (saved && !directOpening && frame && hasDetail(planInstantTerrainViewport(view, bounds))) {
      // A driver can reject direct presentation after a cached draw. Keep
      // that plane until the fallback worker actually covers the camera.
      detachSaved();
      cameraPending(false);
      return;
    }
    if (saved && !directOpening) {
      const { image, plan } = saved;
      const rect = view.getBounds(true);
      const pitch = view.getBoundsNoRotate(true).width / Math.max(1, view.getContainerSize().x * density());
      const area = pinchGrid ? planInstantTerrainViewport(view, bounds) :
        planArea(rect.getBoundingBox?.() ?? rect, bounds, Math.max(1, Math.floor(pitch)));
      const valid = !surfaceLost && savedVersion === revision();
      const covered = valid && area && coversCamera(plan, area);
      if (!painted) {
        if (!covered || !saved.current()) { detachSaved(); return; }
        stats.frames++;
        markFirstDraw(image, requestKey(plan, savedVersion));
        performance.mark?.('noitamap.terrain.restored-draw');
      }
      // The image moves with OSD, but a cached camera is finite. If a drag
      // exposes other terrain, report it as loading until the live draw or
      // a return to the exact, fully covered sampling grid.
      cameraPending(!!area && !covered);
      if (!valid || !area || plan.scale !== area.scale) return;
      attach(image);
      return { canvas: image, plan, bounds, saved: true };
    }
    if (!painted && !directOpening) return;
    const current = prepareDisplay(view);
    if (!current) {
      if (waitingForCamera && !planInstantTerrainViewport(view, bounds)) cameraPending(false);
      return;
    }
    if (attach(current.canvas)) {
      // WebKit can leave a detached WebGL frame invisible until the next
      // GPU draw. Present the same cached view once on the mounted canvas.
      try { options.liveFrame!(current.plan); }
      catch (error) { queueMicrotask(() => fail(error)); return; }
      cameraPending(false);
      performance.mark?.('noitamap.terrain.live-draw');
    }
    if (!painted) {
      stats.frames++;
      stats.shadedPixels += current.plan.pixelWidth * current.plan.pixelHeight;
      markFirstDraw(current.canvas);
    }
    return current;
  }, () => submitted && !painted && !saved && !destroyed && !failed && !signal.aborted);
  source.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    disposeDisplay?.();
    stop();
    if (frame) releaseImage(frame.image);
    frame = undefined;
    for (const entry of retained) releaseImage(entry.image);
    for (const entry of evicted) releaseImage(entry.image);
    evicted.clear();
    displayed.clear();
    retained = [];
  };
  Object.defineProperty(source, 'isDisposed', { get: () => destroyed });
  // Also used by artwork drawn immediately below terrain in the same OSD pass.
  source.waitingForTerrain = () => !destroyed && !signal.aborted && (waitingForCamera || (!painted && !directOpening && !frame));
  source.canPresentTerrain = () => !destroyed && !signal.aborted && !waitingForCamera &&
    (painted || (!!frame && hasDetail(planInstantTerrainViewport(vp, bounds))));
  source.isInstantTerrainBusy = () => !destroyed && !signal.aborted && (!!active && !active.ahead || !!pending && !pending.ahead);
  source.instantViewportStats = stats;
  if (!installViewportLayerDrawing(osd, source)) throw new Error('Viewport terrain requires the OSD canvas drawer');
  if (!signal.aborted) {
    if (settleMaterials) osd.addHandler?.('material-preview-change', materialChanged);
    signal.addEventListener('abort', stop, { once: true });
    if (options.saveRestingFrame) {
      osd.addHandler?.('animation-finish', scheduleSave);
      osd.addHandler?.('viewport-change', scheduleSave);
    }
    if (options.preloadZoom) osd.addHandler?.('zoom', prepareZoomFocus);
    for (const name of events) osd.addHandler?.(name, refresh);
    if (disposeDisplay && options.openLive) {
      // The first draw uses exactly the same grid, clipping and presentation
      // as the settled camera. A pan during startup rechecks the live bounds.
      restoring = true;
      const start = performance.now();
      // Display only the decoded terrain plane. The foreground and background
      // are drawn from the current scene, so picking and search can work while
      // the driver links. Never delay a faster renderer waiting for a preview.
      if (options.openingFrame) {
        const version = revision();
        void options.openingFrame().then(restored => {
          if (!restored || destroyed || failed || signal.aborted || painted || directOpening ||
              !restoring || version !== revision() || options.liveReady?.()) return;
          saved = restored;
          savedVersion = version;
          saved.image.addEventListener('webglcontextlost', loseSavedSurface, { once: true });
          osd.forceRedraw?.();
          scheduleOpeningDraw();
        }).catch(() => { /* A failed cache lookup does not affect the live path. */ });
      }
      void options.openLive(() => {
        submitted = !!prepareDisplay(vp);
        return submitted;
      }).then(direct => {
        submitted = false;
        if (signal.aborted || destroyed || failed) return;
        if (direct || !painted) detachSaved();
        directOpening = direct;
        if (waitingForCamera && !planInstantTerrainViewport(vp, bounds)) cameraPending(false);
        restoring = !direct && !!options.restoreFrame;
        if (direct) {
          stats.renderMs += performance.now() - start;
          osd.raiseEvent?.('terrain-frame-ready');
          osd.forceRedraw?.();
          scheduleOpeningDraw();
        } else startRestore();
        refresh();
      }).catch(fail);
    } else startRestore();
    refresh();
  }
  return { source, refresh, isBusy: () => !!active || !!pending,
    getLivePlan: () => livePlan, hasVisibleTerrain: () => desiredKey !== undefined, stats };
}
