import { SpriteRenderer, type SpriteBatch } from './sprite-batch';
import { fitSurface, oneToOnePixels, placeSurface } from './navigation-surface';
import { retireSprites, takeSprites } from './settled-scenes';
import { flyingToPOI } from '../poi-flight';

// Batches are immutable across pans. Some outer markers extend beyond the
// image bounds, including quarter-turned sprites drawn around their centre.
const extents = new WeakMap<SpriteBatch, { left: number; top: number; right: number; bottom: number }>();
function spriteExtents(batch: SpriteBatch) {
  const cached = extents.get(batch);
  if (cached) return cached;
  const v = batch.vertices;
  let left = 0, top = 0, right = 0, bottom = 0;
  for (let i = 0; i < v.length; i += 8) {
    const x = v[i], y = v[i + 1], w = v[i + 2], h = v[i + 3];
    const pad = v[i + 6] < 0 ? Math.abs(w - h) / 2 : 0;
    left = Math.min(left, x - pad); top = Math.min(top, y - pad);
    right = Math.max(right, x + w + pad); bottom = Math.max(bottom, y + h + pad);
  }
  const bounds = { left, top, right, bottom };
  extents.set(batch, bounds);
  return bounds;
}

/** The overlay accepts upright, unflipped layers only. Include each source
 * rectangle for edge and border patches and allow a few device pixels for
 * sampler coverage and differences between float and CSS coordinates. */
function overlayProjection(items: any[], layers: Map<object, SpriteBatch>, vp: any, width: number, height: number) {
  if (width * height <= 4 * 1024 * 1024 || !oneToOnePixels() || !vp.pixelFromPoint) return;
  let left = width, top = height, right = 0, bottom = 0;
  for (const item of items) {
    const { source } = item, batch = layers.get(source);
    if (!batch || !item.imageToViewportCoordinates || !(source.width > 0 && source.height > 0)) return;
    const bounds = spriteExtents(batch);
    const point = (x: number, y: number) => vp.pixelFromPoint(item.imageToViewportCoordinates(x, y, true), true);
    const a = point(bounds.left, bounds.top);
    const b = point(Math.max(source.width, bounds.right), Math.max(source.height, bounds.bottom));
    if (!(b.x > a.x && b.y > a.y)) return;
    left = Math.min(left, a.x); top = Math.min(top, a.y);
    right = Math.max(right, b.x); bottom = Math.max(bottom, b.y);
  }
  return fitSurface(width, height, left, top, right, bottom, 4);
}

type Pass = {
  flight: boolean;
  renderer: SpriteRenderer;
  layers: Map<object, SpriteBatch>;
  scratch?: OffscreenCanvasRenderingContext2D;
  painted: boolean;
  direct: boolean;
  projected: number;
  failed: boolean;
};

const active = new WeakMap<CanvasRenderingContext2D, Pass>();
export function drawingNavigation(ctx: CanvasRenderingContext2D) { return active.has(ctx); }
// At a 1280×720 viewport this is about 0.096 device pixels per world
// pixel. Smaller views are faster with the indexed native sprite painter.
const BATCH_AREA = 96 * 1024 * 1024;

/** The current pass has ordered Canvas artwork below its sprite atlas.
 * Keep that surface visible and paint the border there as well. */
export function keepNavigationCanvas(ctx: CanvasRenderingContext2D) {
  const pass = active.get(ctx);
  if (pass) pass.direct = false;
}

/** Called inside the usual world-to-device transform. A scene with native
 * edge artwork above it must be copied into the ordered Canvas pass first.
 * Only the final contiguous sprites may stay on the compositor surface. */
export function drawNavigationSprites(ctx: CanvasRenderingContext2D, source: object, copy = false): boolean {
  const pass = active.get(ctx);
  const batch = pass?.layers.get(source);
  if (!pass || !batch || pass.failed) return false;
  if (copy && pass.flight) { pass.direct = false; return false; }
  if (ctx.globalAlpha !== 1 || !pass.renderer.draw(ctx, batch, copy ? 'copy' : pass.painted ? 'over' : 'first')) {
    pass.failed = true;
    return false;
  }
  if (copy) pass.direct = false;
  else { pass.painted = true; pass.projected++; }
  return true;
}

/** The mountain border belongs below the scenes. Reuse the patch texture
 * before the first sprite batch so an otherwise empty screen-sized Canvas
 * never has to be sent to the compositor just for this small strip. */
export function navigationBorderPainter(ctx: CanvasRenderingContext2D, source: object) {
  const pass = active.get(ctx);
  if (!pass?.direct || !pass.layers.has(source) || pass.failed) return;
  return (border: OffscreenCanvasRenderingContext2D | undefined, left: number, top: number) => {
    if (!border) { pass.direct = false; return; }
    if (pass.failed) return;
    try {
      const pixels = border.getImageData(0, 0, border.canvas.width, border.canvas.height);
      if (!pass.renderer.paintPatch(ctx, pixels, left, top, pass.painted ? 'over' : 'first')) pass.failed = true;
      else pass.painted = true;
    } catch { pass.failed = true; }
  };
}

/** Paint the few visible patches between the scene and marker batches.
 * Keep the stationary painter's device coordinates, including its exact
 * subpixel rounding. Only the affected pixels cross into WebGL. */
export function navigationEdgePainter(ctx: CanvasRenderingContext2D, source: object) {
  const pass = active.get(ctx), scratch = pass?.scratch;
  if (!pass?.layers.has(source) || !scratch || scratch.isContextLost?.()
    || scratch.canvas.width !== ctx.canvas.width || scratch.canvas.height !== ctx.canvas.height) return;
  const m = ctx.getTransform();
  return (image: CanvasImageSource, x: number, y: number, size: number) => {
    if (pass.failed) return;
    const left = Math.floor(x * m.a + m.e) - 1, top = Math.floor(y * m.d + m.f) - 1;
    const w = Math.ceil(size * m.a) + 2, h = Math.ceil(size * m.d) + 2;
    if (w > SpriteRenderer.patchSide || h > SpriteRenderer.patchSide) { pass.failed = true; return; }
    scratch.save();
    try {
      scratch.resetTransform();
      scratch.clearRect(left, top, w, h);
      scratch.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
      scratch.globalAlpha = ctx.globalAlpha;
      scratch.setTransform(m);
      scratch.drawImage(image, x, y, size, size);
      const pixels = scratch.getImageData(left, top, w, h);
      if (!pass.renderer.paintPatch(ctx, pixels, left, top)) pass.failed = true;
    } catch { pass.failed = true; }
    finally { scratch.restore(); }
  };
}

/** Keep one WebGL surface directly above the terrain drawer while navigating
 * wide views. OSD still calls both layers in paint order. At rest the regular
 * Canvas path always draws the exact camera, including subpixel sprites. */
export class NavigationSprites {
  private renderer?: SpriteRenderer;
  private layers = new Map<object, SpriteBatch>();
  private visible = false;
  private hidden?: { canvas: HTMLCanvasElement; visibility: string };
  private idle?: number;
  private navigating = false;
  private settle?: () => boolean;
  private initial = false;

  // OSD 6.1.1 sets isAnimating() after drawing the first frame and clears
  // it before the last one. Hold the same sprite pass across both edges.
  // A one-frame pause in a drag can end one animation and start another.
  private start = () => { this.navigating = true; };
  private finish = () => {
    this.navigating = false;
    // A genuinely settled view still gets its native Canvas pass. OSD
    // clears its redraw flag before dispatching animation-finish.
    if (this.visible && !this.settle?.()) this.viewer.forceRedraw();
  };

  constructor(private viewer: any) {
    viewer.addHandler?.('animation-start', this.start);
    viewer.addHandler?.('animation-finish', this.finish);
  }

  private show(visible: boolean, empty?: HTMLCanvasElement) {
    if (!visible) this.settle = undefined;
    if (this.hidden && this.hidden.canvas !== empty) {
      this.hidden.canvas.style.visibility = this.hidden.visibility;
      this.hidden = undefined;
    }
    if (empty && !this.hidden) {
      this.hidden = { canvas: empty, visibility: empty.style.visibility };
      empty.style.visibility = 'hidden';
    }
    if (visible !== this.visible) {
      this.visible = visible;
      this.renderer!.surface.style.visibility = visible ? 'visible' : 'hidden';
    }
  }

  snapshot(output: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) {
    if (!this.visible) return;
    const { surface, projected } = this.renderer!;
    output.drawImage(surface, projected?.x ?? 0, projected?.y ?? 0);
  }

  private cancelWarmup() {
    if (this.idle !== undefined) {
      cancelIdleCallback(this.idle);
      this.idle = undefined;
    }
  }

  private warmup(scene: SpriteBatch, markers: SpriteBatch) {
    if (typeof requestIdleCallback !== 'function' || typeof cancelIdleCallback !== 'function') return;
    let batch = scene;
    const step = (deadline: IdleDeadline) => {
      this.idle = undefined;
      // Uploading a compressed HTML image can block for several frames.
      // The worker shares its asynchronously decoded bitmap when available.
      if (batch === markers && (this.viewer.isAnimating?.()
        || (typeof HTMLImageElement !== 'undefined' && markers.atlas[0].image instanceof HTMLImageElement))) return;
      const budget = Math.min(3, deadline.timeRemaining() - 1);
      if (budget > 0) {
        const end = performance.now() + budget;
        const ready = this.renderer!.prepare(batch, () => performance.now() >= end);
        if (ready === false || (ready && batch === markers)) return;
        if (ready) batch = markers;
      }
      this.idle = requestIdleCallback(step);
    };
    this.idle = requestIdleCallback(step);
  }

  private clear() {
    this.cancelWarmup();
    for (const batch of this.layers.values()) this.renderer?.release(batch);
    this.layers.clear();
    this.show(false);
  }

  private bindLayers(scene: any, markers: any) {
    const a = scene.navigationBatch?.(), b = markers.navigationBatch?.();
    if (!a || !b) { this.clear(); return false; }
    if (this.layers.get(scene) !== a || this.layers.get(markers) !== b) {
      this.clear();
      this.layers.set(scene, a);
      this.layers.set(markers, b);
      this.initial = true;
      const viewer = this.viewer;
      this.renderer ??= takeSprites(viewer.drawer) ?? new SpriteRenderer(() => viewer.forceRedraw(), true);
      this.warmup(a, b);
    }
    return true;
  }

  draw(ctx: CanvasRenderingContext2D, items: any[], draw: () => void, exact = draw, scratch?: OffscreenCanvasRenderingContext2D,
    direct = false) {
    const vp = this.viewer.viewport;
    const [scene, markers] = items;
    const canvas = ctx.canvas;
    // A clipped, rotated, translucent or differently ordered layer needs
    // CanvasDrawer's full composition. Never allocate for a close camera.
    if (items.length !== 2 || !scene.source?.__pixelScenes || !markers._isMarkerLayer
      || items.some(item => item.opacity !== 1 || item.getClip?.() || item.getFlip?.() || item.getRotation?.(true))
      || vp.getFlip?.() || vp.getRotation?.(true) || !canvas.parentElement
      || canvas.width * canvas.height > 8 * 1024 * 1024) {
      this.clear();
      return draw();
    }
    const scale = vp.getZoom(true) * canvas.width;
    // The atlas has one transparent pixel between entries. Below half size
    // the sample at an antialiased edge can reach beyond that gutter.
    const native = scale <= .5 ? exact : draw;
    // Plain Canvas layers have no navigation batches. Keep their native
    // repaint independent of the spring camera and any pending idle work.
    if (!scene.source.navigationBatch || !markers.source?.navigationBatch || !vp.getCenter) {
      this.clear();
      return native();
    }
    const wide = canvas.width * canvas.height >= BATCH_AREA * scale * scale;
    if (scale > 0.15 && (!wide || scale > .28)) {
      // A single wheel burst can cross this boundary repeatedly. Keep the
      // current pair of GPU atlases until OSD settles or the layers change.
      // Close views still draw their original Canvas artwork on every frame.
      if (this.viewer.isAnimating?.() && this.layers.has(scene.source) && this.layers.has(markers.source)) {
        this.cancelWarmup();
        this.show(false);
      } else this.clear();
      return native();
    }
    const current = vp.getCenter(true), target = vp.getCenter(false);
    const atTarget = vp.getZoom(true) === vp.getZoom(false) && current.x === target.x && current.y === target.y;
    // An opening layer can signal an OSD animation at a stationary camera.
    // When its exact bitmap exists, even packing the navigation vertices
    // can wait. Claim the linked renderer before the seed handoff ends.
    const opening = !this.layers.size && atTarget && wide &&
      typeof requestIdleCallback === 'function' && typeof cancelIdleCallback === 'function';
    if (opening && markers.source.hasMarkerFrame?.(ctx, markers, vp)) {
      this.renderer ??= takeSprites(this.viewer.drawer);
      this.cancelWarmup();
      const a = scene.source, b = markers.source;
      const prepare = (deadline: IdleDeadline) => {
        if (deadline.timeRemaining() < 3) { this.idle = requestIdleCallback(prepare); return; }
        this.idle = undefined;
        this.bindLayers(a, b);
      };
      this.idle = requestIdleCallback(prepare);
      return native();
    }
    if (!this.bindLayers(scene.source, markers.source)) return native();
    if (!opening && this.initial && atTarget && wide && markers.source.hasMarkerFrame?.(ctx, markers, vp)) return native();
    this.initial = false;
    const settled = !this.navigating && !this.viewer.isAnimating?.() && atTarget;
    // A new resting camera may require tens of thousands of Canvas calls.
    // Ask for its worker image using the same transform as the final draw.
    // Reproject the current scene while waiting, including on intervening
    // tile redraws. Initial publication always uses the normal ready check.
    const prepare = wide && scratch && !scratch.isContextLost?.()
      && scratch.canvas.width === canvas.width && scratch.canvas.height === canvas.height
      ? () => {
        const painting = !!markers.source.prepareMarkerFrame?.(scratch, markers, vp);
        return !!scene.source.prepareSceneFrame?.(scratch, scene, vp, painting) || painting;
      } : undefined;
    if (!wide || (settled && !(this.visible && prepare?.()))) {
      this.show(false);
      return native();
    }
    const renderer = this.renderer!;
    renderer.projected = overlayProjection(items, this.layers, vp, canvas.width, canvas.height);
    const pass: Pass = { renderer, scratch, direct, projected: 0, layers: this.layers, painted: false, failed: false, flight: flyingToPOI(vp) };
    active.set(ctx, pass);
    try { draw(); } finally { active.delete(ctx); }
    if (pass.failed || !pass.painted) {
      this.show(false);
      // If the second batch failed, redraw the first one in its normal
      // place too. Never leave a partially composited frame on screen.
      if (pass.failed && (pass.painted || native !== draw)) native();
      return;
    }
    const surface = renderer.surface;
    if (canvas.nextElementSibling !== surface) {
      surface.setAttribute('aria-hidden', 'true');
      surface.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
      canvas.after(surface);
    }
    if (renderer.projected || surface.style.transform) placeSurface(surface, renderer.projected);
    // Hide the original surface only if both batches were projected.
    // A fallback draw or copied scene still needs its Canvas pixels.
    this.show(true, pass.direct && pass.projected === items.length ? canvas : undefined);
    this.settle = prepare;
  }

  reset() {
    this.clear();
    this.renderer?.surface.remove();
    if (this.renderer && !retireSprites(this.viewer.drawer, this.renderer)) this.renderer.destroy();
    this.renderer = undefined;
  }

  destroy() {
    this.viewer.removeHandler?.('animation-start', this.start);
    this.viewer.removeHandler?.('animation-finish', this.finish);
    this.reset();
  }
}
