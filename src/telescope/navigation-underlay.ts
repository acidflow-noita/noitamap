import { NearestTiles } from './nearest-tiles';
import { filtersReducedImages } from './navigation-sprite-shaders';
declare const OpenSeadragon: any;
type Target = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Rect = { x: number; y: number; width: number; height: number };
type Raster = (this: any, items: any[]) => void;

const filtering = new WeakMap<object, boolean>();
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
  private map?: any;
  private stack?: HTMLDivElement;
  private sky?: HTMLCanvasElement;
  private bounds?: Rect;
  private tiles?: NearestTiles;
  private filtered?: boolean;
  private cameraChanged = false;
  private change = () => { this.cameraChanged = true; };
  private unsupported = false;
  private priorVisibility?: string;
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
    return pass;
  }

  destroy() {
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
      // Firefox may filter reductions even with smoothing disabled. Keep
      // its software tile sampler intact and let CSS add the GPU sky. A
      // drawImage from the sketch into this surface would read it back.
      if (!this.filtered) this.tiles = new NearestTiles(width, height);
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', this.filtered ? { willReadFrequently: true } : undefined);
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
      stack.append(canvas);
      const map = this.map = Object.assign(Object.create(this.below), { _renderingTarget: canvas, context });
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

  private hide() {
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
    if (this.filtered) return !item.source.__seededSkyDetail || !!item.getDrawArea();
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

  draw(items: any[], original: Raster) {
    const vp = this.below.viewport, starting = this.starting, changed = this.cameraChanged;
    this.cameraChanged = false;
    this.starting = false;
    const { width, height } = this.background;
    const pixels = width * height, scale = vp.getZoom(true) * width;
    // One extra screen canvas, bounded to 32 MiB of RGBA. The sketch
    // already belongs to OSD. Skip smaller surfaces and close-ups.
    const eligible = !this.unsupported && !document.hidden && pixels >= 1500000 && pixels <= 8 * 1024 * 1024
      && Math.max(width, height) <= 8192 && scale < .5 && !vp.getFlip() && !vp.getRotation(true);
    if (this.map && (!eligible || width !== this.map.canvas.width || height !== this.map.canvas.height)) this.clear();
    if (!eligible) return original.call(this.below, items);
    const expected = this.below._calculateCanvasSize();
    if (expected.x !== width || expected.y !== height) {
      this.clear();
      return original.call(this.below, items);
    }
    // Only the known neutral sky, opaque captures and additive sky in
    // that order can share the sky sketch. Keep custom layers on OSD.
    if (this.filtered === undefined && (changed || this.slow >= 2)) this.filtered = filteredCanvas(this.below.viewer);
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
    if (ready && moving && this.slow >= 2) {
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
        original.call(map, layers.slice(0, split));
        if (this.sky) this.sky.style.display = this.bounds ? 'block' : 'none';
        original.call(this.below, layers.slice(split));
        // Keep the original biome raster and submit both layers on the
        // same animation tick. A transferred canvas can trail the camera.
        if (this.combine) map.context.drawImage(this.background, 0, 0);
        return;
      }
    }
    if (this.visible) this.hide();
    const t = performance.now();
    original.call(this.below, items);
    // Wait for repeated expensive paints. Below 11 ms the ordinary path
    // left room for the foreground. On very large surfaces the extra
    // browser composition only paid off above about 5 ms per megapixel.
    if (ready) {
      const slow = performance.now() - t > (this.filtered ? 11 : Math.max(11, pixels / 210000));
      this.slow = Math.max(0, Math.min(3, this.slow + (slow ? 1 : -1)));
    }
  }

  snapshot(ctx: Target) {
    if (!this.visible) return;
    ctx.drawImage(this.map.canvas, 0, 0);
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
    this.starting = this.cameraChanged = false;
    this.hide();
    if (this.map) {
      this.map.canvas.removeEventListener('contextrestored', this.reset);
      this.map.canvas.width = this.map.canvas.height = 0;
    }
    this.releaseSky();
    this.stack = undefined;
    this.bounds = undefined;
    this.map = undefined;
    this.tiles = undefined;
    this.combine = false;
    this.slow = 0;
  }
}
