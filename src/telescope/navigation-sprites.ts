import { SpriteRenderer, type SpriteBatch } from './sprite-batch';

type Pass = {
  renderer: SpriteRenderer;
  layers: Map<object, SpriteBatch>;
  painted: boolean;
  failed: boolean;
};

const active = new WeakMap<CanvasRenderingContext2D, Pass>();

/** Called inside the usual world-to-device transform. A scene with native
 * edge artwork above it must be copied into the ordered Canvas pass first.
 * Only the final contiguous sprites may stay on the compositor surface. */
export function drawNavigationSprites(ctx: CanvasRenderingContext2D, source: object, copy = false): boolean {
  const pass = active.get(ctx);
  const batch = pass?.layers.get(source);
  if (!pass || !batch || pass.failed) return false;
  if (ctx.globalAlpha !== 1 || !pass.renderer.draw(ctx, batch, copy ? 'copy' : pass.painted ? 'over' : 'first')) {
    pass.failed = true;
    return false;
  }
  if (!copy) pass.painted = true;
  return true;
}

/** Keep one WebGL surface directly above the terrain drawer while navigating
 * wide views. OSD still calls both layers in paint order. At rest the regular
 * Canvas path always draws the exact camera, including subpixel sprites. */
export class NavigationSprites {
  private renderer?: SpriteRenderer;
  private layers = new Map<object, SpriteBatch>();
  private visible = false;
  private idle?: number;

  constructor(private viewer: any) {}

  private show(visible: boolean) {
    if (visible !== this.visible) {
      this.visible = visible;
      this.renderer!.surface.style.visibility = visible ? 'visible' : 'hidden';
    }
  }

  snapshot(output: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) {
    if (this.visible) output.drawImage(this.renderer!.surface, 0, 0);
  }

  private cancelWarmup() {
    if (this.idle !== undefined) {
      cancelIdleCallback(this.idle);
      this.idle = undefined;
    }
  }

  private clear() {
    this.cancelWarmup();
    for (const batch of this.layers.values()) this.renderer?.release(batch);
    this.layers.clear();
    this.show(false);
  }

  draw(ctx: CanvasRenderingContext2D, items: any[], draw: () => void) {
    const vp = this.viewer.viewport;
    const [scene, markers] = items;
    const canvas = ctx.canvas;
    // A clipped, rotated, translucent or differently ordered layer needs
    // CanvasDrawer's full composition. Never allocate for a close camera.
    if (items.length !== 2 || !scene.source?.__pixelScenes || !markers._isMarkerLayer
      || !scene.source.navigationBatch || !markers.source.navigationBatch
      || items.some(item => item.opacity !== 1 || item.getClip?.() || item.getFlip?.() || item.getRotation?.(true))
      || vp.getFlip?.() || vp.getRotation?.(true) || !canvas.parentElement
      || canvas.width * canvas.height > 8 * 1024 * 1024) {
      this.clear();
      return draw();
    }
    if (vp.getZoom(true) * canvas.width > 0.15) {
      // A single wheel burst can cross this boundary repeatedly. Keep the
      // current pair of GPU atlases until OSD settles or the layers change.
      // Close views still draw their original Canvas artwork on every frame.
      if (this.viewer.isAnimating?.() && this.layers.has(scene.source) && this.layers.has(markers.source)) {
        this.cancelWarmup();
        this.show(false);
      } else this.clear();
      return draw();
    }
    const a = scene.source.navigationBatch(), b = markers.source.navigationBatch();
    if (!a || !b) { this.clear(); return draw(); }
    if (this.layers.get(scene.source) !== a || this.layers.get(markers.source) !== b) {
      this.clear();
      this.layers.set(scene.source, a);
      this.layers.set(markers.source, b);
      this.renderer ??= new SpriteRenderer(() => this.viewer.forceRedraw(), true);
      if (typeof requestIdleCallback === 'function' && typeof cancelIdleCallback === 'function') {
        this.idle = requestIdleCallback(() => {
          this.idle = undefined;
          for (const batch of this.layers.values()) this.renderer?.prepare(batch);
        });
      }
    }
    const current = vp.getCenter(true), target = vp.getCenter(false);
    if (!this.viewer.isAnimating?.() && vp.getZoom(true) === vp.getZoom(false)
      && current.x === target.x && current.y === target.y) {
      this.show(false);
      return draw();
    }
    const renderer = this.renderer!;
    const pass: Pass = { renderer, layers: this.layers, painted: false, failed: false };
    active.set(ctx, pass);
    try { draw(); } finally { active.delete(ctx); }
    if (pass.failed || !pass.painted) {
      this.show(false);
      // If the second batch failed, redraw the first one in its normal
      // place too. Never leave a partially composited frame on screen.
      if (pass.failed && pass.painted) draw();
      return;
    }
    const surface = renderer.surface;
    if (canvas.nextElementSibling !== surface) {
      surface.setAttribute('aria-hidden', 'true');
      surface.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
      canvas.after(surface);
    }
    this.show(true);
  }

  destroy() {
    this.clear();
    this.renderer?.surface.remove();
    this.renderer?.destroy();
    this.renderer = undefined;
  }
}
