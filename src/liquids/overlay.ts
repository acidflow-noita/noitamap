import { holdTerrainForJump, mapSurfaceSnapshot } from '../telescope/terrain-display';
import type { CameraMatrix } from '../portals/geometry';
import { flightLanding } from '../poi-flight';
import { portalLinking } from '../portals/startup';
import { liquidBoundsContain, liquidBoundsOverlap, liquidCamera, liquidCropContains, liquidDragWindow, liquidReprojection, liquidScreenCrop, liquidViewBounds, materialViewBounds, visibleLiquidBounds, visibleWetBounds } from './geometry';
import { loadLiquidModule } from './load-module';
import type { MaskBounds } from './mask-index';
import { fitsLiveWindow, LiquidMaskProvider, supportsDragWindow, type LiquidMaskInputs } from './mask-provider';
import type { ViewLiquidMask } from './mask-worker-client';
import type { LiquidRenderer } from './renderer.mjs';
import { LiquidSnapshot } from './snapshot';
import { settleMaterials, supportsGeneratedMaterials } from './simulation/mode';

const MOVEMENT = ['pan', 'zoom', 'resize', 'rotate', 'flip'];
const CONTENT = ['terrain-cache-ready', 'terrain-frame-ready'];
const IMAGE_CHANGES = ['opacity-change', 'bounds-change', 'clip-change', 'composite-operation-change'];
const FRAME_INTERVAL = 1000 / 30;
const REFRESH_DELAY = 16;
const LIVE_SETTLE_DELAY = 180;
// A completed animation already signaled rest. Allow three frames for a
// follow-on gesture without adding the full input debounce a second time.
const FINISHED_SETTLE_DELAY = 50;
const CONTENT_REFRESH_DELAY = 160;
interface ReadyFrame { key: string; camera: CameraMatrix; mask: ViewLiquidMask; signal: AbortSignal }
interface PresentedFrame { key: string; camera: CameraMatrix; crop: MaskBounds }
export interface LiquidOverlayDeps {
  provider: Pick<LiquidMaskProvider, 'prepare' | 'stats' | 'destroy'> & Partial<Pick<LiquidMaskProvider, 'clearPreview' | 'readyFor' | 'snapshotReady' | 'canRestore' | 'navigationWindow'>>;
  renderer(canvas: HTMLCanvasElement): Pick<LiquidRenderer, 'setSource' | 'render' | 'stats' | 'dispose'>;
  bitmap: typeof createImageBitmap;
}

/** The map paints independently. Reproject the completed animated crop during
 * navigation while its replacement prepares. Refreshes never blank that crop.
 * No terrain draw/readback, mask generation or upload runs in the frame loop. */
export class LiquidOverlay {
  private osd: any;
  private canvas = document.createElement('canvas');
  private layer = document.createElement('div');
  private provider: LiquidOverlayDeps['provider'];
  private readonly generated: boolean;
  private renderer?: ReturnType<LiquidOverlayDeps['renderer']>;
  private rendererFactory?: LiquidOverlayDeps['renderer'];
  private bitmap: (source: HTMLCanvasElement, x: number, y: number, width: number, height: number,
    renderWidth: number, renderHeight: number) => Promise<ImageBitmap>;
  private snapshot?: LiquidSnapshot;
  private controller = new AbortController();
  private ready?: ReadyFrame;
  private presented?: PresentedFrame;
  private cameraKey = '';
  private resumeJump?: () => void;
  private preparing?: AbortSignal;
  private preparingBounds?: MaskBounds;
  private readonly trackDestination: boolean;
  private pendingCoverage?: MaskBounds;
  private releasePreview?: () => void;
  private previousView?: MaskBounds;
  private destinationView?: MaskBounds;
  private navigationQueued = false;
  private atDestination = false;
  private lastTarget = '';
  private lastInput = -Infinity;
  private knownMask?: ViewLiquidMask;
  private reusedMasks = 0;
  private phase = 'waiting';
  private lastCaptureMs = 0;
  private lastMovement = -Infinity;
  private nextExposure = 0;
  private uploadPending = false;
  private contextLost = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private captureTimer: ReturnType<typeof setTimeout> | undefined;
  private captureRequested = false;
  private capturing?: ReadyFrame & { revision: number };
  private raf = 0;
  private lastFrame = 0;
  private elapsed = 0;
  private fadeStart = 0;
  private zoomActive = false;
  private materialsOnly = false;
  private destroyed = false;
  private enabled = true;
  private state = 'waiting';
  private error: string | null = null;
  private frames = 0;
  private captures = 0;
  private contentRevision = 0;
  private watchedImages = new Set<any>();
  private media = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  constructor(private viewer: any, inputs: LiquidMaskInputs, deps?: Partial<LiquidOverlayDeps>) {
    this.osd = viewer.viewer ?? viewer;
    this.generated = !!inputs.generated && supportsGeneratedMaterials;
    this.provider = deps?.provider ?? new LiquidMaskProvider(this.generated || !inputs.generated ?
      inputs : { ...inputs, generated: undefined });
    this.trackDestination = this.generated && settleMaterials && !!this.provider.navigationWindow;
    this.rendererFactory = deps?.renderer;
    this.bitmap = deps?.bitmap ? ((source, x, y, width, height, renderWidth, renderHeight) =>
      deps.bitmap!(source, x, y, width, height, { resizeWidth: renderWidth, resizeHeight: renderHeight, resizeQuality: 'pixelated' }))
      : ((source, x, y, width, height, renderWidth, renderHeight) =>
        (this.snapshot ??= new LiquidSnapshot()).capture(source, x, y, width, height, renderWidth, renderHeight, mapSurfaceSnapshot(this.osd.drawer)));
    this.canvas.className = 'noitamap-liquid-wobble'; this.canvas.setAttribute('aria-hidden', 'true');
    Object.assign(this.canvas.style, { position: 'absolute', pointerEvents: 'none', imageRendering: 'auto',
      transformOrigin: '0 0', willChange: 'transform' });
    Object.assign(this.layer.style, { position: 'absolute', inset: '0', pointerEvents: 'none', overflow: 'hidden' });
    this.layer.append(this.canvas);
    this.canvas.hidden = true;
    // Terrain is OSD's first canvas; particle and interactive overlay layers
    // remain above refraction. POI footprints are excluded from the mask.
    const terrain = this.osd.drawer?.canvas;
    if (terrain?.parentElement === viewer.canvas) terrain.after(this.layer);
    else viewer.canvas.prepend(this.layer);
    for (const name of MOVEMENT) viewer.addHandler(name, this.moved);
    for (const name of CONTENT) viewer.addHandler(name, this.terrainReady);
    viewer.addHandler('tile-loaded', this.invalidateTile);
    viewer.addHandler('tile-invalidated', this.invalidateTile);
    viewer.addHandler('update-viewport', this.onDraw);
    viewer.addHandler('animation-finish', this.finishMovement);
    if (this.generated) viewer.addHandler('material-preview-change', this.materialChanged);
    viewer.world.addHandler('add-item', this.worldChanged);
    viewer.world.addHandler('remove-item', this.worldChanged);
    viewer.world.addHandler('item-index-change', this.invalidateAppearance);
    this.watchImages();
    viewer.addHandler('destroy', this.destroy);
    document.addEventListener('visibilitychange', this.invalidate);
    this.media?.addEventListener('change', this.invalidate);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.invalidate();
  }
  setEnabled(enabled: boolean) { this.enabled = enabled; this.invalidate(); }
  private suspended() {
    // A static preview can settle independently of motion preferences.
    return document.hidden || this.contextLost ||
      ((!this.enabled || this.media?.matches) && !(this.generated && settleMaterials));
  }
  private camera() { return liquidCamera(this.viewer); }
  materialsReady() {
    if (!this.generated || !settleMaterials) return true;
    const { matrix, width, height } = this.camera();
    const view = materialViewBounds(matrix, width, height);
    return this.provider.snapshotReady?.(view) ?? (!view || !!this.provider.readyFor?.(view));
  }
  private pause = () => {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0; this.lastFrame = 0; this.canvas.hidden = true; this.presented = undefined; this.state = 'paused';
  };
  private finishJump() {
    this.resumeJump?.();
    this.resumeJump = undefined;
  }
  private materialChanged = () => {
    this.finishJump();
    // The terrain will present the new cells on its next draw. Retire the
    // old photograph now, without aborting the worker assembling its mask.
    this.pause();
    if (this.materialsOnly) this.state = 'zoomed-out';
    this.knownMask = this.ready = undefined;
    this.captureRequested = false;
    clearTimeout(this.captureTimer); this.captureTimer = undefined;
  };
  private invalidate = () => {
    if (this.destroyed) return;
    this.pause(); this.cameraKey = ''; this.knownMask = undefined;
    this.resetPending(); this.cameraChanged();
  };
  private resetPending() {
    this.finishJump();
    this.ready = undefined; this.captureRequested = false;
    this.preparing = undefined; this.preparingBounds = this.pendingCoverage = undefined;
    clearTimeout(this.timer); clearTimeout(this.captureTimer);
    this.timer = this.captureTimer = undefined;
    this.controller.abort(); this.controller = new AbortController();
    this.releasePreview?.(); this.releasePreview = undefined;
  }
  private covers(bounds: MaskBounds) {
    const mask = this.knownMask, area = mask?.coverage;
    // A wide capture can include a smaller live simulation. It can only
    // serve that exact view. Zooming into an outer corner needs new cells.
    return area && liquidBoundsContain(area, bounds) && (mask.complete || liquidBoundsContain(bounds, area));
  }
  private cancelNavigation(current: MaskBounds) {
    this.resetPending();
    if (this.knownMask && this.covers(current)) this.acceptMask(this.knownMask, this.controller.signal);
  }
  private moved = () => {
    this.cameraChanged();
    // OSD can announce a new target before its first spring tick.
    if (this.trackDestination && this.zoomActive) this.navigate();
  };
  // A search flight spends its last leg zooming into a known location.
  // Solve that camera once as the leg starts, even before the zoom is
  // close enough for refraction. A cancelled flight drops this hint.
  private landing(width: number, height: number) {
    const viewport = this.osd.viewport, target = flightLanding(viewport);
    if (!target || viewport.getRotation?.(true) || viewport.getFlip?.()) return;
    const scale = width * target.zoom;
    return liquidViewBounds({ a: scale, d: scale, b: 0, c: 0,
      e: width / 2 - scale * target.x, f: height / 2 - scale * target.y }, width, height, false);
  }
  private navigate() {
    if (this.navigationQueued) return;
    this.navigationQueued = true;
    // A pan and zoom often arrive together. Read their final destination once.
    queueMicrotask(() => {
      this.navigationQueued = false;
      if (this.destroyed || this.suspended()) return;
      const { matrix, width, height } = this.camera();
      const landing = this.landing(width, height);
      if (!this.zoomActive && !landing) return;
      const current = materialViewBounds(matrix, width, height) ?? landing;
      if (!current) return;
      const destination = liquidCamera(this.viewer, false);
      const target = landing ?? (this.materialsOnly ? materialViewBounds(destination.matrix, width, height)
        : liquidViewBounds(destination.matrix, width, height, true));
      const previous = this.previousView;
      this.previousView = current;
      // OSD springs can keep reporting motion for almost a second after
      // the last visible change. Resume the wet crop on a stable target.
      const near = destination.matrix;
      const scale = Math.max(1, Math.hypot(matrix.a, matrix.b));
      const close = this.lastTarget === destination.key &&
        Math.abs(matrix.e - near.e) + Math.abs(matrix.f - near.f) < .1 &&
        Math.abs(matrix.a - near.a) + Math.abs(matrix.b - near.b) < scale * .00001;
      let prior = destination.key === this.cameraKey ? previous : undefined;
      // The mouse updates the spring's destination before the camera gets
      // there. Lead successive inputs, not the spring's settling frames.
      if (this.lastTarget && this.lastTarget !== destination.key) {
        const now = performance.now();
        if (now - this.lastInput < 120) prior = this.destinationView;
        this.lastInput = now;
      }
      this.lastTarget = destination.key;
      if (close && !this.atDestination && this.captureRequested) this.osd.forceRedraw();
      this.atDestination = close;
      this.destinationView = target ?? undefined;
      if (!target) {
        if (this.preparing) this.cancelNavigation(current);
        return;
      }
      const { view, needed } = liquidDragWindow(landing ? undefined : prior, target, supportsDragWindow);
      const covered = (area: MaskBounds) => this.covers(area) || (this.provider.readyFor?.(area) &&
        (this.materialsOnly || (!this.knownMask && this.state === 'no-visible-liquids') || !this.enabled || this.media?.matches));
      // A material upload precedes the matching refraction crop. Keep those
      // cells on screen while a speculative read runs beyond this viewport.
      const hasMaterials = (area: MaskBounds) => this.covers(area) || this.provider.readyFor?.(area);
      const idle = !landing && (close || destination.key === this.cameraKey) && !this.osd.isAnimating?.();
      if (this.preparing) {
        const pending = this.pendingCoverage;
        // A finished material pass can still be cropping the previous
        // refraction image. During a sustained drag, give the next read
        // priority once that image will no longer cover the lead.
        const advance = needed !== target && pending && !liquidBoundsContain(pending, needed) &&
          this.preparingBounds && this.provider.readyFor?.(this.preparingBounds);
        if (!advance && pending && (liquidBoundsContain(pending, target) ||
            liquidBoundsContain(pending, this.provider.navigationWindow!(target).focus))) {
          if (this.releasePreview) {
            if (landing || !hasMaterials(current)) {
              this.releasePreview();
              this.releasePreview = undefined;
            } else if (idle && hasMaterials(target)) {
              this.cancelNavigation(current);
              // An interrupted crop can be rebuilt from the retained solution.
              if (!covered(target)) void this.prepare(target);
            }
          }
          return;
        }
        this.cancelNavigation(current);
      }
      if (covered(needed)) return;
      // An immediate pan can finish in the same task as its only input.
      // Rebuild a missing crop now instead of awaiting a second movement.
      if (idle && !covered(target) && hasMaterials(target)) {
        void this.prepare(target);
        return;
      }
      const plan = this.provider.navigationWindow!(view);
      if (!landing && previous && !plan.saved && !this.osd.isAnimating?.() &&
          !liquidBoundsOverlap(previous, current) && !this.provider.readyFor?.(current))
        this.resumeJump = holdTerrainForJump(this.osd);
      this.pendingCoverage = plan.coverage;
      // Let the worker run ahead, but keep the active image and its wet mask
      // together until the camera actually crosses into the next strip.
      const activate = !landing && hasMaterials(current) && !this.provider.readyFor?.(view)
        ? new Promise<void>(resolve => { this.releasePreview = resolve; }) : undefined;
      void this.prepare(view, activate);
    });
  }
  private cameraChanged = () => {
    if (this.destroyed) return;
    if (this.suspended()) {
      this.pause(); this.resetPending(); this.state = 'disabled'; return;
    }
    const camera = this.camera(), { matrix, width, height, key } = camera;
    const animated = liquidViewBounds(matrix, width, height, this.zoomActive && !this.materialsOnly);
    const bounds = animated ?? (this.trackDestination ? materialViewBounds(matrix, width, height) : null);
    const materialsOnly = !!bounds && !animated;
    if (this.materialsOnly !== materialsOnly) {
      // Keep the existing cells until the new window is ready. Cancel
      // any capture that would paste the old terrain over those cells.
      this.pause(); this.resetPending();
      this.knownMask = this.previousView = this.destinationView = undefined;
      this.materialsOnly = materialsOnly;
      this.cameraKey = '';
      if (materialsOnly) this.state = 'zoomed-out';
    }
    if (!bounds) {
      if (this.trackDestination && this.landing(width, height)) {
        if (this.zoomActive || this.presented) this.pause();
        this.zoomActive = false; this.cameraKey = key;
        this.navigate();
        return;
      }
      this.pause(); this.resetPending(); this.cameraKey = ''; this.state = 'zoomed-out';
      // Stop refraction, but keep the last finite material window in world
      // coordinates until another solve or a seed change replaces it.
      // Clearing it here made settled pools jump back to their spawn shape.
      if (this.zoomActive && this.generated) this.knownMask = undefined;
      this.previousView = this.destinationView = undefined;
      this.atDestination = false; this.lastTarget = ''; this.lastInput = -Infinity;
      this.zoomActive = false;
      return;
    }
    this.zoomActive = true;
    if (key === this.cameraKey) return;
    this.finishJump();
    if (this.presented) this.lastMovement = performance.now();
    // A scaled crop contains pixels from the previous terrain sampling
    // grid. Use the live settled layer while the zoom is moving.
    if (this.generated && this.presented &&
        (Math.abs(matrix.a - this.presented.camera.a) + Math.abs(matrix.b - this.presented.camera.b) +
         Math.abs(matrix.c - this.presented.camera.c) + Math.abs(matrix.d - this.presented.camera.d) > 1e-5 * Math.max(1, Math.hypot(matrix.a, matrix.b)))) this.pause();
    else this.reproject(camera);
    this.cameraKey = key;
    // The generated view can continue work across camera ticks whenever
    // its planned region still covers the destination.
    const pendingRegion = this.preparingBounds ?? this.ready?.mask.coverage ?? this.ready?.mask;
    if (this.trackDestination) this.navigate();
    else if ((this.generated && this.preparing) || (pendingRegion && !liquidBoundsOverlap(pendingRegion, bounds))) this.resetPending();
    if (this.generated) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.knownMask && this.covers(bounds)) {
      this.reusedMasks++;
      if (!this.enabled || this.media?.matches) return;
      this.ready = { key, camera: matrix, mask: this.knownMask, signal: this.controller.signal };
      this.requestExposedPixels(camera);
      if (!this.osd.isAnimating?.() && this.presented?.key !== key) this.scheduleCapture();
      return;
    }
    this.requestExposedPixels(camera);
    if (this.trackDestination) return;
    if (!this.presented) this.state = 'waiting';
    this.schedulePreparation(bounds);
  };
  private finishMovement = () => {
    if (this.destroyed || this.suspended()) return;
    this.cameraChanged();
    if (!this.zoomActive) return;
    clearTimeout(this.timer); this.timer = undefined;
    const camera = this.camera();
    if (this.ready && this.presented?.key !== camera.key) this.requestCapture();
    if (this.trackDestination) {
      if (this.captureRequested) this.osd.forceRedraw();
      this.navigate();
      return;
    }
    const bounds = liquidViewBounds(camera.matrix, camera.width, camera.height, this.zoomActive);
    if (!bounds) return;
    if (!this.covers(bounds) || this.provider.stats().generatedPending) {
      // Cached windows can switch immediately. Give new readbacks time
      // to coalesce overlapping wheel and pinch gestures.
      const previous = this.knownMask?.coverage;
      if (this.generated && (!previous || liquidBoundsOverlap(previous, bounds)) &&
          fitsLiveWindow(bounds) && !this.provider.canRestore?.(bounds))
        this.schedulePreparation(bounds, true);
      else void this.prepare();
    } else if (this.captureRequested) this.osd.forceRedraw();
  };
  private schedulePreparation(bounds?: MaskBounds, finished = false) {
    if (this.timer !== undefined || this.preparing === this.controller.signal) return;
    const needsReadback = this.generated && !(bounds && this.provider.readyFor?.(bounds));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.generated || !this.osd.isAnimating?.()) void this.prepare();
    }, !needsReadback ? REFRESH_DELAY : finished ? FINISHED_SETTLE_DELAY : LIVE_SETTLE_DELAY);
  }
  private requestExposedPixels(camera: ReturnType<LiquidOverlay['camera']>) {
    if (!this.ready || this.ready.signal.aborted) return;
    if (this.generated && !this.presented && !this.atDestination && this.osd.isAnimating?.()) return;
    const wanted = visibleLiquidBounds(camera.matrix, this.ready.mask, camera.width, camera.height);
    if (!wanted) return;
    if (!this.presented || this.canvas.hidden) { this.requestCapture(); return; }
    if (!liquidCropContains(camera.matrix, this.presented.camera, this.presented.crop, wanted)) this.scheduleCapture();
  }
  private acceptMask(mask: ViewLiquidMask, signal: AbortSignal) {
    if (signal.aborted || this.destroyed) return;
    if (mask.coverage && (mask.complete || this.trackDestination)) this.knownMask = mask;
    if (!this.enabled || this.media?.matches) { this.pause(); this.state = 'disabled'; this.phase = 'ready'; return; }
    const { key, matrix, width, height } = this.camera();
    const view = liquidViewBounds(matrix, width, height, this.zoomActive);
    if (!view || !liquidBoundsOverlap(mask, view)) return;
    this.ready = { key, camera: matrix, mask, signal };
    this.requestCapture();
  }
  private reproject(camera = this.camera()) {
    if (!this.presented) return;
    const projection = liquidReprojection(camera.matrix, this.presented.camera, this.presented.crop, camera.width, camera.height);
    this.canvas.hidden = !projection?.visible;
    if (projection) {
      const m = projection.matrix;
      this.canvas.style.transform = `matrix(${m.a},${m.b},${m.c},${m.d},${m.e},${m.f})`;
    }
    if (this.canvas.hidden) { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; this.lastFrame = 0; }
    else this.wake();
  }
  private onContextLost = () => { this.contextLost = true; this.invalidate(); };
  private onContextRestored = () => { this.contextLost = false; this.invalidate(); };
  private invalidateAppearance = () => {
    // Layer removal, clipping and opacity alter the meaning of the old image.
    // Unlike arriving higher-resolution tiles, they cannot reuse that image.
    this.invalidate();
  };
  private async prepare(request?: MaskBounds, activate?: Promise<void>) {
    if (this.destroyed || this.suspended()) return;
    const { key, matrix, width, height } = this.camera();
    const bounds = request ?? (this.materialsOnly ? materialViewBounds(matrix, width, height)
      : liquidViewBounds(matrix, width, height, this.zoomActive));
    if (!bounds) return;
    const signal = this.controller.signal;
    if (this.preparing === signal) return;
    if (this.knownMask && this.covers(bounds)) {
      this.reusedMasks++; this.acceptMask(this.knownMask, signal); return;
    }
    if (!activate) this.knownMask = undefined;
    this.preparing = signal; this.preparingBounds = bounds; this.phase = 'preparing-mask';
    if (!this.presented) this.state = 'preparing';
    try {
      const onlyMaterials = this.materialsOnly || !this.enabled || !!this.media?.matches;
      let mask = await this.provider.prepare(bounds, signal, partial => this.acceptMask(partial, signal),
        onlyMaterials ? 'materials' : 'animation', activate);
      if (signal.aborted || this.destroyed) return;
      // The final view may share the native solve but need a larger static
      // mask. Compose it from the retained cells, even after the last tick.
      const target = this.destinationView;
      if (request && target && !onlyMaterials && !liquidBoundsContain(mask?.coverage ?? request, target) &&
          this.provider.readyFor?.(target)) mask = await this.provider.prepare(target, signal);
      if (signal.aborted || this.destroyed) return;
      if (this.generated && settleMaterials && this.materialsReady())
        this.osd.raiseEvent?.('material-mask-ready', {});
      if (!mask) {
        if (request || key === this.camera().key) {
          this.pause(); this.knownMask = undefined; this.resetPending(); this.state = this.materialsOnly ? 'zoomed-out' : 'no-visible-liquids';
        }
        return;
      }
      this.acceptMask(mask, signal);
    } catch (error) { if (!signal.aborted && !this.destroyed) this.fail(error); }
    finally {
      if (this.preparing === signal) {
        this.finishJump();
        this.releasePreview = undefined;
        this.preparing = undefined; this.preparingBounds = this.pendingCoverage = undefined;
        if (!request && !signal.aborted && !this.destroyed && key !== this.camera().key) {
          const now = this.camera(), view = liquidViewBounds(now.matrix, now.width, now.height, this.zoomActive);
          if (view && !this.covers(view)) this.schedulePreparation();
        }
      }
    }
  }
  private terrainReady = () => {
    // Wait for actual terrain availability. Tile arrivals and redraws must
    // never turn a dry or unavailable viewport into a polling loop.
    if (!this.destroyed && this.provider.stats().generatedPending && this.timer === undefined && !this.preparing) {
      this.knownMask = undefined; this.schedulePreparation();
    }
    this.invalidateColor();
  };
  private invalidateColor = () => {
    if (this.destroyed || !this.ready || this.ready.signal.aborted) return;
    this.contentRevision++;
    // Coalesce from the first update, not the last. A stream of tile arrivals
    // must not postpone capture indefinitely or hide the completed animation.
    this.scheduleCapture();
  };
  private scheduleCapture() {
    if (this.captureTimer !== undefined || this.captureRequested) return;
    const refresh = () => {
      // While the camera drags over already visible water the existing
      // animated crop follows it. Only recapture exposed edges mid-drag.
      const now = performance.now();
      if (this.presented && this.ready && !this.canvas.hidden && now - this.lastMovement < 85) {
        const { matrix, width, height } = this.camera();
        const wet = now >= this.nextExposure && visibleWetBounds(matrix, this.ready.mask, width, height);
        const wanted = wet && visibleLiquidBounds(matrix, wet, width, height);
        if (!wanted || liquidCropContains(matrix, this.presented.camera, this.presented.crop, wanted)) {
          this.captureTimer = setTimeout(refresh, 85);
          return;
        }
        this.nextExposure = now + 400;
      }
      this.captureTimer = undefined;
      this.requestCapture();
    };
    this.captureTimer = setTimeout(refresh, CONTENT_REFRESH_DELAY);
  }
  private invalidateTile = (event?: any) => {
    this.invalidateColor();
    // Do not return an event's own processing promise to OSD's event barrier.
    if (event?.promise) void Promise.resolve(event.promise).then(this.invalidateColor, () => {});
  };
  private watchImages() {
    const world = this.viewer.world;
    const present = new Set(Array.from({ length: world.getItemCount?.() ?? 0 }, (_, index) => world.getItemAt(index)));
    for (const item of this.watchedImages) if (!present.has(item)) {
      for (const name of IMAGE_CHANGES) item.removeHandler?.(name, this.invalidateAppearance);
      this.watchedImages.delete(item);
    }
    for (const item of present) if (item?.addHandler && !this.watchedImages.has(item)) {
      for (const name of IMAGE_CHANGES) item.addHandler(name, this.invalidateAppearance);
      this.watchedImages.add(item);
    }
  }
  private worldChanged = () => { this.watchImages(); this.invalidate(); };
  private requestCapture() {
    if (this.destroyed || !this.ready || this.ready.signal.aborted) return;
    clearTimeout(this.captureTimer); this.captureTimer = undefined;
    const pending = this.capturing;
    if (this.captureRequested || (pending && pending.key === this.ready.key && pending.mask === this.ready.mask &&
        pending.signal === this.ready.signal && pending.revision === this.contentRevision)) return;
    this.captureRequested = true;
    // Capture inside update-viewport, while a WebGL drawer's backing buffer is
    // still valid. Only one extra map redraw is requested after masks are ready.
    this.osd.forceRedraw();
  }
  private onDraw = () => {
    if (this.destroyed) return;
    this.cameraChanged();
    if (!this.ready) return;
    // Some OSD drawers redraw even when their pixels did not change. Actual
    // image/frame events above invalidate content, not the act of drawing.
    if (!this.captureRequested) return;
    // finishMovement requests a single replacement at the final zoom.
    if (this.capturing || (this.generated && !this.presented && !this.atDestination && this.osd.isAnimating?.())) return;
    const { key, matrix } = this.camera();
    this.captureRequested = false;
    // An overlapping pan may be awaiting a different solve. Keep the
    // existing crop until the new mask covers this camera.
    if (this.generated && this.ready.key !== key) return;
    if (portalLinking(this.osd) && (this.generated || this.presented?.key === key)) {
      this.scheduleCapture();
      return;
    }
    void this.capture({ ...this.ready, key, camera: matrix });
  };
  private async capture(frame: ReadyFrame) {
    const started = performance.now();
    const revision = this.contentRevision;
    const stale = () => this.destroyed || frame.signal.aborted || this.ready?.mask !== frame.mask ||
      (this.generated && (this.cameraKey !== frame.key || this.contentRevision !== revision));
    const source = this.osd.drawer?.canvas;
    if (!source?.width || !source?.height) return;
    const { width, height } = this.camera(), ratio = source.width / width, ratioY = source.height / height;
    const wet = visibleWetBounds(frame.camera, frame.mask, width, height);
    if (!wet) { this.pause(); this.state = 'no-visible-liquids'; return; }
    const crop = liquidScreenCrop(frame.camera, wet, width, height, ratio, ratioY);
    if (!crop) { this.state = 'pixel-budget'; return; }
    this.capturing = { ...frame, revision };
    this.phase = 'capturing-image';
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await this.bitmap(source, crop.x, crop.y, crop.width, crop.height, crop.renderWidth, crop.renderHeight);
      if (stale()) return;
      if (!this.renderer) {
        let factory = this.rendererFactory;
        if (!factory) {
          const module = await loadLiquidModule(() => import('./renderer.mjs'), () => !this.destroyed, () => {
            // A delayed import must not pin an old crop while the user pans.
            bitmap?.close(); bitmap = undefined;
          });
          if (this.destroyed) return;
          factory = this.rendererFactory = canvas => new module.LiquidRenderer(canvas);
          if (!bitmap) { this.captureRequested = !!this.ready; return; }
        }
        if (stale()) return;
        this.renderer = factory(this.canvas);
      }
      const mask = frame.mask;
      const reduced = crop.width !== crop.renderWidth || crop.height !== crop.renderHeight;
      const input = { color: bitmap, width: crop.renderWidth, height: crop.renderHeight, reduced,
        mask: mask.pixels, maskWidth: mask.width, maskHeight: mask.height, maskX: mask.x, maskY: mask.y,
        screenToWorld: crop.screenToWorld };
      const hadFrame = !!this.presented;
      // Submit a first frame immediately, before a nearby portal can
      // start linking. Only stage replacements of a visible crop.
      const ticket = this.generated && hadFrame ? Symbol() : undefined;
      const firstFrame = () => ({ ticket, timeSeconds: this.elapsed, strength: hadFrame ? Math.min(1, (performance.now() - this.fadeStart) / 140) : 0 });
      this.uploadPending = true;
      this.phase = 'uploading-image';
      let uploaded = this.renderer.setSource(input, firstFrame());
      const waitingSince = performance.now();
      while (uploaded === null) {
        frame.signal.throwIfAborted();
        // One retained snapshot, no repeated map redraw/capture, while the GPU
        // finishes its preceding frame. Navigation aborts this wait immediately.
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(frame.signal.reason); };
          const timer = setTimeout(() => { frame.signal.removeEventListener('abort', abort); resolve(); }, ticket ? 16 : FRAME_INTERVAL);
          frame.signal.addEventListener('abort', abort, { once: true });
        });
        if (stale()) return;
        if (performance.now() - waitingSince > 5000) throw new Error('Liquid GPU did not become ready');
        uploaded = this.renderer.setSource(input, firstFrame());
      }
      if (!uploaded) { this.pause(); this.state = 'paused'; return; }
      Object.assign(this.canvas.style, { left: `${crop.x / ratio}px`, top: `${crop.y / ratioY}px`,
        width: `${crop.width / ratio}px`, height: `${crop.height / ratioY}px`, imageRendering: reduced ? 'pixelated' : 'auto' });
      this.presented = { key: frame.key, camera: frame.camera, crop: { x: crop.x / ratio, y: crop.y / ratioY, width: crop.width / ratio, height: crop.height / ratioY } };
      this.captures++; this.error = null; this.state = 'running';
      this.phase = 'ready'; this.lastCaptureMs = performance.now() - started;
      if (!hadFrame) {
        this.fadeStart = performance.now();
        this.canvas.style.opacity = '0';
      }
      this.lastFrame = performance.now(); this.frames++;
      this.reproject();
      if (revision !== this.contentRevision && this.captureTimer === undefined) this.invalidateColor();
    } catch (error) { if (!frame.signal.aborted && !this.destroyed) this.fail(error); }
    finally {
      bitmap?.close(); this.capturing = undefined; this.uploadPending = false;
      if (this.captureRequested && !this.destroyed) this.osd.forceRedraw();
    }
  }
  private wake() {
    if (this.raf || this.destroyed || !this.presented || this.canvas.hidden || document.hidden || !this.enabled || this.contextLost) return;
    this.raf = requestAnimationFrame(this.draw);
  }
  private draw = (now: number) => {
    this.raf = 0;
    if (this.destroyed || !this.presented || this.canvas.hidden || document.hidden || !this.enabled || this.contextLost) return;
    if (this.uploadPending) { this.wake(); return; }
    if (this.lastFrame && now - this.lastFrame < FRAME_INTERVAL - 0.5) { this.wake(); return; }
    if (this.lastFrame) this.elapsed += Math.min(100, now - this.lastFrame) / 1000;
    this.lastFrame = now;
    try {
      const rendered = this.renderer?.render(this.elapsed, Math.min(1, (now - this.fadeStart) / 140));
      if (rendered === false || rendered === undefined) {
        this.pause(); this.state = 'paused'; return;
      }
      if (rendered) {
        this.canvas.hidden = false; this.frames++;
        if (this.canvas.style.opacity !== '1')
          this.canvas.style.opacity = String(Math.max(0, Math.min(1, (now - this.fadeStart) / 140)));
      }
      this.wake();
    } catch (error) { this.fail(error); }
  };
  private fail(error: unknown) {
    this.pause(); this.state = 'error'; this.error = error instanceof Error ? error.message : String(error);
    console.warn('[Liquid wobble] Keeping the original map:', this.error);
  }
  stats() { return { status: this.state, error: this.error, frames: this.frames, captures: this.captures,
    targetFPS: 30, phase: this.phase, reusedMasks: this.reusedMasks, lastCaptureMs: this.lastCaptureMs,
    visible: !this.canvas.hidden, ...this.provider.stats(), renderer: this.renderer?.stats() ?? null }; }
  destroy = () => {
    if (this.destroyed) return;
    this.destroyed = true; this.pause(); this.resetPending();
    clearTimeout(this.timer); clearTimeout(this.captureTimer);
    for (const name of MOVEMENT) this.viewer.removeHandler(name, this.moved);
    for (const name of CONTENT) this.viewer.removeHandler(name, this.terrainReady);
    this.viewer.removeHandler('tile-loaded', this.invalidateTile);
    this.viewer.removeHandler('tile-invalidated', this.invalidateTile);
    this.viewer.removeHandler('update-viewport', this.onDraw);
    this.viewer.removeHandler('animation-finish', this.finishMovement);
    if (this.generated) this.viewer.removeHandler('material-preview-change', this.materialChanged);
    this.viewer.world.removeHandler('add-item', this.worldChanged);
    this.viewer.world.removeHandler('remove-item', this.worldChanged);
    this.viewer.world.removeHandler('item-index-change', this.invalidateAppearance);
    for (const item of this.watchedImages)
      for (const name of IMAGE_CHANGES) item.removeHandler?.(name, this.invalidateAppearance);
    this.watchedImages.clear();
    this.viewer.removeHandler('destroy', this.destroy);
    document.removeEventListener('visibilitychange', this.invalidate);
    this.media?.removeEventListener('change', this.invalidate);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.provider.destroy(); this.snapshot?.destroy(); this.renderer?.dispose(); this.layer.remove(); this.ready = undefined; this.presented = undefined; this.knownMask = undefined;
  };
}
