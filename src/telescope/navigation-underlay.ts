import { rasterState } from './transition-backdrop';
import { NearestTiles } from './nearest-tiles';
import { desktopInput } from './desktop-input';
import { FilteredTiles } from './filtered-tiles';
import { fitSurface, oneToOnePixels, placeSurface } from './navigation-surface';
import { filtersReducedImages } from './navigation-sprite-shaders';
import { isLightMode } from '../light-mode';
import { flyingToPOI } from '../poi-flight';
declare const OpenSeadragon: any;
type Target = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Rect = { x: number; y: number; width: number; height: number };
type Raster = (this: any, items: any[]) => void;

const filtering = new WeakMap<object, boolean>();
function allowTileCache() {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number };
  return typeof WebGL2RenderingContext !== 'undefined' && !isLightMode() && !!nav &&
    (!nav.maxTouchPoints || desktopInput(nav)) && nav.hardwareConcurrency >= 4 && (nav.deviceMemory ?? 4) >= 4;
}
function filteredCanvas(viewer: object) {
  let reduced = filtering.get(viewer);
  if (reduced === undefined) {
    reduced = filtersReducedImages();
    filtering.set(viewer, reduced);
  }
  return reduced;
}

/** Dense, zoomed-out views can move whole canvases between the CPU and GPU
 * when a GPU sky and software biome patterns share a target. Keep OSD's tile
 * order and sky sketch, but let the browser composite their native surfaces
 * separately during navigation. Stationary and mixed views use CanvasDrawer. */
export class NavigationUnderlay {
  private slow = 0;
  private resting?: unknown[];
  private forget = () => { this.resting = undefined; };
  private map?: any;
  private stack?: HTMLDivElement;
  private sky?: HTMLCanvasElement;
  private bounds?: Rect;
  private tiles?: NearestTiles;
  private accelerated?: FilteredTiles;
  private softwareOnly = false;
  private transition = false;
  private idle?: number;
  private filtered?: boolean;
  private cameraChanged = false;
  private change = () => { this.cameraChanged = true; };
  private unsupported = false;
  private priorVisibility?: string;
  private strip?: { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; drawer: any;
    previous?: Rect; visibility: string };
  private combine = false;
  private reset = () => { this.slow = 0; this.below.viewer.forceRedraw(); };

  private releaseSky() {
    if (!this.sky) return;
    this.sky.removeEventListener('contextrestored', this.reset);
    this.sky.remove();
    this.sky.style.cssText = '';
    this.sky = undefined;
  }

  // OpenSeadragon raises animation-start before drawing the first changed
  // camera, but isAnimating() still describes the preceding frame until
  // that draw finishes. Consume the signal once and keep the rest gate.
  private starting = false;
  private start = () => { this.starting = true; };

  constructor(private below: any, private background: HTMLCanvasElement) {
    background.addEventListener('contextrestored', this.forget);
    below.viewer.addHandler?.('animation-start', this.start);
    below.viewer.addHandler?.('viewport-change', this.change);
  }

  /** Generation temporarily leaves only OSD's own canvas and the sky.
   * Keep the underlay out of startup until the terrain code has loaded. */
  static forTransition(drawer: any) {
    const { canvas, viewer } = drawer;
    if (!canvas.parentElement || canvas.width * canvas.height < 1500000 || !filteredCanvas(viewer)) return;
    const pass = new NavigationUnderlay(drawer, canvas);
    pass.filtered = true;
    pass.transition = true;
    return pass;
  }

  destroy() {
    this.background.removeEventListener('contextrestored', this.forget);
    this.below.viewer.removeHandler?.('animation-start', this.start);
    this.below.viewer.removeHandler?.('viewport-change', this.change);
    this.clear();
  }

  private prepare(width: number, height: number) {
    if (this.map) return this.map;
    if (this.unsupported) return;
    try {
      if (!this.below.sketchCanvas) return;
      if (typeof OffscreenCanvas === 'undefined' || typeof CSS === 'undefined' ||
        !CSS.supports('mix-blend-mode', 'plus-lighter')) {
        this.unsupported = true;
        return;
      }
      // Keep the native tile samples and let CSS add the sky. Reading
      // that sketch back into the software pass can stall each frame.
      if (!this.filtered) this.tiles = new NearestTiles(width, height);
      if (this.filtered && !this.softwareOnly && width * height > 4 * 1024 * 1024 &&
          this.below.context && allowTileCache()) {
        try { this.accelerated = FilteredTiles.acquire(this.below.viewer, width, height, this.transition); }
        catch { this.softwareOnly = true; }
      }
      const canvas = this.accelerated?.canvas ?? document.createElement('canvas');
      const context = this.accelerated ? this.below.context :
        canvas.getContext('2d', this.filtered ? { willReadFrequently: true } : undefined);
      if (!context) { this.unsupported = true; return; }
      // On nearest-sampling backends, avoid two transparent uploads at 4K.
      this.combine = !this.filtered && width * height > 4 * 1024 * 1024;
      const stack = this.stack = document.createElement('div');
      stack.className = 'map-tile-layers';
      stack.setAttribute('aria-hidden', 'true');
      stack.style.cssText = 'position:absolute;inset:0;overflow:hidden;isolation:isolate;pointer-events:none';
      if (this.combine) stack.style.isolation = 'auto';
      canvas.style.cssText = this.background.style.cssText;
      canvas.addEventListener('contextrestored', this.reset);
      if (this.accelerated) canvas.addEventListener('webglcontextlost', this.reset);
      stack.append(canvas);
      const map = this.map = Object.assign(Object.create(this.below), { _renderingTarget: canvas, context });
      const tiles = this.accelerated;
      if (tiles) {
        map._prepareNewFrame = () => tiles.begin();
        map._drawTile = (tile: any, item: any, sketch: boolean, ...rest: any[]) => {
          // Only the seeded detail is a single, additive, opaque black
          // layer. Other OSD sketches keep their original raster path.
          const sky = sketch && !this.transition && item.source?.__seededSkyDetail && oneToOnePixels() &&
            map.sketchContext?.imageSmoothingEnabled === false && item.compositeOperation === 'lighter' &&
            tiles.canFitSky(item.lastDrawn?.length);
          if (sketch && !sky) return this.below._drawTile.call(map, tile, item, sketch, ...rest);
          if (!tile.loaded || tile.opacity !== 1 || tile.hasTransparency || tile.flipped || rest[0] || rest[1])
            throw Error('Unexpected tile transform');
          const rendered = map.getDataToDraw(tile);
          if (!rendered) return;
          const image = rendered.canvas, ratio = OpenSeadragon.pixelDensityRatio || 1;
          const target = sky ? map.sketchContext : context;
          target.save();
          try { map._raiseTileDrawingEvent(item, target, tile, rendered); }
          finally { target.restore(); }
          tiles.add(image, tile.position.x * ratio, tile.position.y * ratio, tile.size.x * ratio, tile.size.y * ratio,
            Math.min(image.width, tile.sourceBounds?.width ?? Infinity), Math.min(image.height, tile.sourceBounds?.height ?? Infinity), sky);
        };
      }
      if (!this.filtered) map._drawTile = (tile: any, item: any, sketch: boolean, ...rest: any[]) => {
        if (sketch || !tile.loaded || tile.opacity !== 1 || tile.hasTransparency || tile.flipped || rest[0] || rest[1])
          return this.below._drawTile.call(map, tile, item, sketch, ...rest);
        const rendered = map.getDataToDraw(tile);
        if (!rendered) return;
        const density = OpenSeadragon.pixelDensityRatio || 1;
        context.save();
        try {
          map._raiseTileDrawingEvent(item, context, tile, rendered);
          this.tiles!.paint(context, rendered.canvas, tile.position.x * density, tile.position.y * density,
            tile.size.x * density, tile.size.y * density);
        } finally { context.restore(); }
      };
      map.blendSketch = (options: any) => {
        if (tiles?.completeSky?.(options.bounds)) return;
        if (this.combine || options.compositeOperation !== 'lighter' || !options.bounds)
          return this.below.blendSketch.call(map, options);
        const image: HTMLCanvasElement = map.sketchCanvas;
        if (this.sky !== image) {
          this.releaseSky();
          this.sky = image;
          image.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;mix-blend-mode:plus-lighter';
          image.addEventListener('contextrestored', this.reset);
          stack.append(image);
        }
        // OSD only clears the current projected bounds in its reusable sketch.
        const b = this.bounds = options.bounds;
        const r = OpenSeadragon.pixelDensityRatio || 1;
        const clip = [b.y, image.width - b.x - b.width, image.height - b.y - b.height, b.x];
        image.style.clipPath = 'inset(' + clip.map(value => Math.max(0, value / r) + 'px').join(' ') + ')';
      };
      return map;
    } catch { this.unsupported = true; }
  }

  get visible() { return !!this.stack?.parentElement; }
  get combined() { return this.priorVisibility !== undefined; }

  private cancelWarmup() {
    if (this.idle === undefined) return;
    cancelIdleCallback(this.idle);
    this.idle = undefined;
  }

  private warmup(items: any[], width: number, height: number) {
    if (this.idle !== undefined || this.map || this.transition || this.softwareOnly || !allowTileCache() ||
        typeof requestIdleCallback !== 'function' || typeof cancelIdleCallback !== 'function') return;
    const step = (deadline: IdleDeadline) => {
      this.idle = undefined;
      if (document.hidden || this.cameraChanged || this.below.viewer.isAnimating?.() ||
          width !== this.background.width || height !== this.background.height) return;
      if (!this.accelerated) {
        if (deadline.timeRemaining() < 4) { this.idle = requestIdleCallback(step); return; }
        this.prepare(width, height);
        if (!this.accelerated) return;
      }
      const tiles = this.accelerated;
      const end = performance.now() + 3;
      while (queue.length && deadline.timeRemaining() > 1 && performance.now() < end) {
        const tile = queue.pop();
        if (!tile.loaded || tile.processing) continue;
        const image = this.below.getDataToDraw(tile)?.canvas;
        if (image) {
          try { tiles.upload(image); }
          catch { return; }
        }
      }
      if (queue.length) this.idle = requestIdleCallback(step);
    };
    const queue = items.flatMap(item => item.lastDrawn?.map(({ tile }: any) => tile) ?? []);
    this.idle = requestIdleCallback(step);
  }

  private hideStrip = () => {
    const strip = this.strip;
    if (!strip?.previous) return;
    this.background.style.visibility = strip.visibility;
    strip.previous = undefined;
    strip.canvas.remove();
  };

  /** With published captures the only artwork between sky and terrain
   * can be a thin row of Mines entrances. Keep CanvasDrawer's exact pixels,
   * transforms and snapshot surface. Present only that row at 1:1. */
  private sceneStrip(items: any[]) {
    const item = items[0], source = item?.source, vp = this.below.viewport;
    if (items.length !== 1 || !source?.__pixelScenes || source.__worldEdgeDetail || source.navigationBatch
      || item.opacity !== 1 || item.getRotation?.(true) || item.getFlip?.() || item.getClip?.()
      || !item.imageToViewportCoordinates || !vp.pixelFromPoint || !this.below._clear
      || !this.below.context?.getTransform?.().isIdentity || !oneToOnePixels()) return;
    const point = (x: number, y: number) => vp.pixelFromPoint(item.imageToViewportCoordinates(x, y, true), true);
    const a = point(0, 0), b = point(source.width, source.height);
    const { width, height } = this.background;
    const area = fitSurface(width, height, a.x, a.y, b.x, b.y, 4);
    // Limit the extra display buffer to 2 MiB and skip dense backgrounds.
    if (!area || area.width * area.height > 512 * 1024) return;
    return area;
  }

  private drawScenes(items: any[], original: Raster) {
    const area = this.accelerated && !this.transition && this.sceneStrip(items);
    if (!area) {
      this.hideStrip();
      return original.call(this.below, items);
    }
    if (!this.strip) {
      const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
      if (!context) return original.call(this.below, items);
      canvas.setAttribute('aria-hidden', 'true');
      canvas.addEventListener('contextlost', this.hideStrip);
      this.background.addEventListener('contextlost', this.hideStrip);
      const drawer = Object.create(this.below);
      // The first draw clears everything. Later draws need only erase the
      // previous source footprint. OSD still owns size changes and sketches.
      drawer._clear = (sketch?: boolean, bounds?: Rect) =>
        this.below._clear(sketch, bounds ?? (sketch ? undefined : this.strip?.previous));
      this.strip = { canvas, context, drawer, visibility: '' };
    }
    const { canvas, context, drawer } = this.strip;
    original.call(drawer, items);
    if (context.isContextLost?.() || this.below.context.isContextLost?.()) return this.hideStrip();
    const { x, y, width, height } = area;
    try {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.imageSmoothingEnabled = false;
      context.globalCompositeOperation = 'copy';
      context.drawImage(this.background, x, y, width, height, 0, 0, width, height);
    } catch { return this.hideStrip(); }
    if (!this.strip.previous) {
      this.strip.visibility = this.background.style.visibility;
      canvas.style.cssText = this.background.style.cssText;
      canvas.style.position = 'absolute'; canvas.style.left = canvas.style.top = '0px';
      this.background.before(canvas);
      this.background.style.visibility = 'hidden';
    }
    placeSurface(canvas, area);
    this.strip.previous = area;
  }

  private hide() {
    this.hideStrip();
    if (this.priorVisibility !== undefined) {
      this.background.style.visibility = this.priorVisibility;
      this.priorVisibility = undefined;
    }
    this.stack?.remove();
  }

  private supports(item: any, scale: number) {
    if (item.opacity !== 1 || item.getRotation?.(true) || item.getFlip?.() || item.getClip?.() ||
      item.wrapHorizontal || item.wrapVertical || item.debugMode || item.blendTime) return false;
    if (item.source.__seededSkyDetail && item.compositeOperation !== 'lighter') return false;
    if (!item.source.__seededSkyDetail && item.compositeOperation && item.compositeOperation !== 'source-over') return false;
    if (typeof item.getDrawArea !== 'function' || typeof item.getFullyLoaded !== 'function') return false;
    // The filtered path uses OSD's native tile painter, which already
    // handles missing tiles, mixed levels and all sampling ratios.
    if (this.filtered) return !item.source.__seededSkyDetail || !!item.getDrawArea() || flyingToPOI(this.below.viewport);
    if (!item.getDrawArea()) return true;
    if (!item.getFullyLoaded() || !item.lastDrawn?.length) return false;
    if (item.source.__seededSkyDetail) return true;
    const level = item.lastDrawn[0].tile.level;
    const pitch = item.source.getLevelScale(level) / scale;
    if (!Number.isFinite(pitch) || pitch <= 0 || pitch > 2 || item.source.tileOverlap > 2 ||
      item.source.getTileWidth(level) !== 512 || item.source.getTileHeight(level) !== 512) return false;
    // A nearly rational step can put whole runs of pixel centres on ties.
    // The normal painter handles those and any mixed-resolution transition.
    for (let n = 1; n <= 32; ++n) if (Math.abs(pitch * n - Math.round(pitch * n)) < 1 / 4096) return false;
    return item.lastDrawn.every(({ tile }: any) => tile.loaded && tile.level === level &&
      !tile.flipped && tile.opacity === 1 && !tile.hasTransparency);
  }

  private paintBase(items: any[], original: Raster, remember: boolean) {
    const t = performance.now();
    original.call(this.below, items);
    const elapsed = performance.now() - t;
    if (remember && elapsed >= 4) this.resting = rasterState(this.below, items, false, true)?.state;
    return elapsed;
  }

  draw(items: any[], original: Raster) {
    const prior = this.resting;
    this.resting = undefined;
    const vp = this.below.viewport, starting = this.starting, changed = this.cameraChanged;
    this.cameraChanged = false;
    this.starting = false;
    // A new canvas still has its default dimensions. CanvasDrawer owns
    // sizing and sampling. Use its target size for eligibility and check
    // the actual size after drawing before retaining any state.
    if (!this.below._calculateCanvasSize) return original.call(this.below, items);
    const { x: width, y: height } = this.below._calculateCanvasSize();
    const pixels = width * height, scale = vp.getZoom(true) * width;
    // One extra screen canvas, bounded to 32 MiB of RGBA. The optional
    // desktop tile cache has its own limit. The sky sketch belongs to OSD.
    const eligible = !this.unsupported && !document.hidden && pixels >= 1500000 && pixels <= 8 * 1024 * 1024
      && Math.max(width, height) <= 8192 && scale < .5 && !vp.getFlip() && !vp.getRotation(true);
    const screen = this.accelerated ?? this.map?.canvas;
    if (screen && (!eligible || width !== screen.width || height !== screen.height)) this.clear();
    if (!eligible) return original.call(this.below, items);
    const lower = !this.transition && !this.visible && this.below.canvas === this.background;
    // CanvasDrawer must size the real background before we can split the
    // view. Keep measuring this paint so it can warm the first pan even if
    // subsequent stationary frames reuse it.
    const resizing = width !== this.background.width || height !== this.background.height;
    if (resizing) this.clear();
    // Only the known neutral sky, opaque captures and additive sky in
    // that order can share the sky sketch. Keep custom layers on OSD.
    const large = pixels > 4 * 1024 * 1024;
    if (this.filtered === undefined && (large || changed || this.slow >= 2)) this.filtered = filteredCanvas(this.below.viewer);
    // An incoming sky can coexist with its predecessor until its tiles
    // arrive. CanvasDrawer ignores these zero-opacity layers as well.
    const layers = this.filtered ? items.filter(item => item.opacity !== 0) : items;
    const split = layers.findIndex(i => i.source?.__seededSkyDetail) + 1;
    const ready = split >= 3 && layers[0].source?.__seededSkyOverview &&
      layers.slice(1, split - 1).every(i => i.source?.__staticBackground) &&
      layers.slice(0, split).every(i => this.supports(i, scale)) &&
      layers.slice(split).every(i => (this.filtered && i.source?.waitingForTerrain?.()) ||
        ((i.source?.__biomeBg || i.source?.__pixelScenes) && typeof i.source.__drawViewport === 'function'));
    // Immediate pan and touch updates can reach their target within one
    // tick. OSD emits viewport-change before drawing, including those ticks.
    const moving = this.filtered ? changed : (starting || this.below.viewer.isAnimating?.()) &&
      (vp.getZoom(true) !== vp.getZoom(false) || vp.getCenter(true).x !== vp.getCenter(false).x
        || vp.getCenter(true).y !== vp.getCenter(false).y);
    if (moving) this.cancelWarmup();
    if (!resizing && ready && moving && (this.slow >= 2 || (this.filtered && large))) {
      const map = this.prepare(width, height);
      if (map && !map.context.isContextLost?.() && !map.sketchContext?.isContextLost?.()) {
        if (!this.visible) {
          this.background.before(this.stack!);
          if (this.combine) {
            this.priorVisibility = this.background.style.visibility;
            this.background.style.visibility = 'hidden';
          }
        }
        this.tiles?.reset();
        this.bounds = undefined;
        try {
          original.call(map, layers.slice(0, split));
          this.accelerated?.finish(oneToOnePixels());
        } catch (error) {
          if (!this.accelerated) throw error;
          this.softwareOnly = true;
          this.clear();
          return original.call(this.below, items);
        }
        if (this.sky) this.sky.style.display = this.bounds ? 'block' : 'none';
        this.drawScenes(layers.slice(split), original);
        // Keep the original biome raster and submit both layers on the
        // same animation tick. A transferred canvas can trail the camera.
        if (this.combine) map.context.drawImage(this.background, 0, 0);
        return;
      }
    }
    // The lower canvas survives terrain attachment and marker redraws.
    // Reuse only its own complete, stationary frame. Motion, split passes
    // and sources with a pending draw always go through CanvasDrawer.
    const resting = lower && !moving && (!resizing || !changed);
    if (!resizing && resting && prior) {
      const state = rasterState(this.below, items, true, true)?.state;
      if (state && state.length === prior.length && state.every((v, i) => v === prior[i])) {
        this.resting = prior;
        return;
      }
    }
    if (this.visible) this.hide();
    const elapsed = this.paintBase(items, original, resting);
    // Wait for repeated expensive paints. Below 11 ms the ordinary path
    // left room for the foreground. On very large surfaces the extra
    // browser composition only paid off above about 5 ms per megapixel.
    if (ready) {
      const slow = elapsed > (this.filtered ? 11 : Math.max(11, pixels / 210000));
      this.slow = Math.max(0, Math.min(3, this.slow + (slow ? 1 : -1)));
      if (slow && this.filtered && large && !moving && !this.map &&
          width === this.background.width && height === this.background.height)
        this.warmup(layers.slice(0, split - 1), width, height);
    }
  }

  snapshot(ctx: Target) {
    if (!this.visible) return;
    if (this.accelerated) this.accelerated.snapshot(ctx);
    else ctx.drawImage(this.map.canvas, 0, 0);
    if (this.sky && this.bounds) {
      const { x, y, width, height } = this.bounds;
      ctx.save();
      try {
        ctx.globalCompositeOperation = 'lighter';
        ctx.drawImage(this.sky, x, y, width, height, x, y, width, height);
      } finally { ctx.restore(); }
    }
  }

  clear() {
    this.resting = undefined;
    this.starting = this.cameraChanged = false;
    this.cancelWarmup();
    this.hide();
    if (this.strip) {
      this.background.removeEventListener('contextlost', this.hideStrip);
      this.strip.canvas.removeEventListener('contextlost', this.hideStrip);
      this.strip.canvas.width = this.strip.canvas.height = 0;
      this.strip = undefined;
    }
    if (this.map) {
      this.map.canvas.removeEventListener('contextrestored', this.reset);
      if (this.accelerated) {
        this.map.canvas.removeEventListener('webglcontextlost', this.reset);
        if (this.softwareOnly) this.accelerated.destroy();
        else this.accelerated.retire(this.below.viewer);
      } else this.map.canvas.width = this.map.canvas.height = 0;
    }
    this.accelerated = undefined;
    this.releaseSky();
    this.stack = undefined;
    this.bounds = undefined;
    this.map = undefined;
    this.tiles = undefined;
    this.combine = false;
    this.slow = 0;
  }
}
