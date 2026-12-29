import { prepareTransitionBase } from './transition-backdrop';
import { NavigationUnderlay } from './navigation-underlay';
import type { InstantTerrainViewportPlan, ViewportTerrainBounds } from './instant-terrain-viewport';
import { retirePainter, takePainter } from './settled-scenes';
import { NavigationSprites } from './navigation-sprites';

declare const OpenSeadragon: any;

type TerrainSurface = HTMLCanvasElement | HTMLImageElement;
type Frame = { plan: InstantTerrainViewportPlan; bounds: ViewportTerrainBounds } &
  ({ saved: true; canvas: TerrainSurface } | { saved?: false; canvas: HTMLCanvasElement });
type PrepareFrame = (viewport: any, attach: (canvas: TerrainSurface) => boolean) => Frame | undefined;
type SurfaceContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type DrawMapSurface = (context: SurfaceContext) => void;

export type MapSurfaces = {
  background: HTMLCanvasElement; terrain: HTMLCanvasElement; top: HTMLCanvasElement;
  transform: string; plan?: InstantTerrainViewportPlan;
};
type Display = {
  sources: Map<any, { prepare: PrepareFrame; staging?: () => boolean }>;
  snapshot?: DrawMapSurface; surfaces?: MapSurfaces; dispose: () => void;
  resume?: () => void;
};
const displays = new WeakMap<object, Display>();

/** Capture the same ordered surfaces as the browser, in the drawer's pixel coordinates. */
export function mapSurfaceSnapshot(drawer: object): DrawMapSurface | undefined {
  return displays.get(drawer)?.snapshot;
}

/** Map pixels only. Overlay controls, drawings, and weather have separate lifetimes. */
export function restingSurfaces(drawer: object) {
  const display = displays.get(drawer);
  return display?.resume ? undefined : display?.surfaces;
}

// A close teleport can reach an entirely new patch before gravity has
// finished. Retain the complete previous draw for that one transition.
// No opening, seed switch, continuous gesture or failed worker may block it.
export function holdTerrainForJump(osd: any) {
  const display = displays.get(osd.drawer);
  if (!display?.snapshot || display.sources.size !== 1 || display.resume) return;
  const resume = () => {
    clearTimeout(timer);
    if (display.resume !== resume) return;
    display.resume = undefined;
    osd.forceRedraw();
  };
  const timer = setTimeout(resume, 112);
  display.resume = resume;
  return resume;
}

function createDisplay(drawer: any, top: HTMLCanvasElement): Display | undefined {
  const background = document.createElement('canvas');
  const context = background.getContext('2d');
  if (!context) return;
  background.style.cssText = top.style.cssText;
  background.setAttribute('aria-hidden', 'true');
  // CanvasDrawer still handles tile opacity, blending, flip, rotation and the
  // sketch canvas. Give its lower pass a separate drawing target and scratch.
  const below = Object.assign(Object.create(drawer), { _renderingTarget: background, context, sketchCanvas: null, sketchContext: null });
  const original = drawer.drawRaster ?? drawer.draw;
  const sprites = !drawer.drawRaster && drawer.viewer ? new NavigationSprites(drawer.viewer) : undefined;
  const backdrop = sprites ? new NavigationUnderlay(below, background) : undefined;
  let terrain: TerrainSurface | undefined;
  let attempted = false;
  let spriteDrawer: any;
  const restoreSprites = () => drawer.viewer?.forceRedraw();
  // Switching from a baked Daily creates a second 2D canvas below live
  // terrain. OSD still owns all the tiles if the browser clears that canvas.
  let backgroundLost = false;
  const loseBackground = () => {
    backgroundLost = true;
    display.surfaces = undefined;
    display.snapshot = undefined;
  };
  const restoreBackground = () => {
    backgroundLost = false;
    context.imageSmoothingEnabled = drawer._imageSmoothingEnabled ?? false;
    drawer.viewer?.forceRedraw();
  };
  const hide = (dispose = false) => {
    if (dispose) backdrop?.destroy();
    else backdrop?.clear();
    if (dispose) sprites?.destroy();
    else sprites?.reset();
    if (spriteDrawer) {
      const target = spriteDrawer.canvas;
      target.removeEventListener('contextrestored', restoreSprites);
      if (!dispose || !retirePainter(drawer, spriteDrawer.context)) target.width = target.height = 0;
      spriteDrawer = undefined;
    }
    background.remove(); terrain?.remove(); terrain = undefined;
    display.snapshot = undefined;
    display.surfaces = undefined;
  };
  const display: Display = { sources: new Map(), dispose() {
    display.resume = undefined;
    background.removeEventListener('contextlost', loseBackground);
    background.removeEventListener('contextrestored', restoreBackground);
    if (drawer.terrainDraw === draw) drawer.terrainDraw = undefined;
    if (drawer.draw === draw) drawer.draw = original;
    hide(true); background.width = background.height = 1;
    displays.delete(drawer);
  } };
  function attach(canvas: TerrainSurface) {
    if (terrain === canvas) return false;
    terrain?.remove();
    terrain = canvas;
    terrain.setAttribute('aria-hidden', 'true');
    terrain.style.cssText = 'position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none';
    top.before(background, terrain);
    return true;
  }
  // Keep one hook per drawer, including while an old seed and its replacement
  // coexist. Reuse the same lower and upper canvases for the whole generation.
  function draw(this: any, items: any[]) {
    if (display.resume && terrain && display.sources.size === 1 && display.snapshot && !backgroundLost) {
      // Keep OSD tile selection and loading active in the new camera.
      for (const item of items) if (item.opacity) item.getTilesToDraw?.();
      return;
    }
    let index = items.length, frame: Frame | undefined, staging = false;
    while (index-- > 0) {
      const item = items[index];
      const entry = item.opacity > 0 && display.sources.get(item.source);
      if (!entry) continue;
      frame = entry.prepare(this.viewport, attach);
      if (frame) break;
      staging ||= !!entry.staging?.();
    }
    if (!frame) {
      if (terrain) { staging = false; hide(); }
      const result = original.call(this, items);
      if (staging && !attempted && !backgroundLost && !background.parentElement) {
        attempted = true;
        prepareTransitionBase(drawer, below, items);
      }
      return result;
    }
    const { plan, canvas, bounds } = frame;
    const vp = this.viewport;
    const point = (x: number, y: number) => {
      const pos = vp.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
      return { x: vp.getFlip() ? vp.getContainerSize().x - pos.x : pos.x, y: pos.y };
    };
    const a = point(plan.x, plan.y), b = point(plan.x + plan.width, plan.y), c = point(plan.x, plan.y + plan.height);
    const matrix: [number, number, number, number, number, number] = [(b.x - a.x) / plan.pixelWidth, (b.y - a.y) / plan.pixelWidth,
      (c.x - a.x) / plan.pixelHeight, (c.y - a.y) / plan.pixelHeight, a.x, a.y];
    const density = OpenSeadragon.pixelDensityRatio || 1, opacity = items[index].opacity;
    const smoothing = Math.hypot(matrix[0], matrix[1]) * density < 1;
    // CSS serialization rounds this matrix, enough to change pixel ties at
    // the far side of a wide view. Keep the original for the next opening.
    const transform = `matrix(${matrix.join(',')})`;
    canvas.style.transform = transform;
    // Never re-encode a restored layer as if it came from the live renderer.
    display.surfaces = backgroundLost || frame.saved ? undefined : { background, terrain: frame.canvas, top, transform, plan };
    canvas.style.imageRendering = smoothing ? 'auto' : 'pixelated';
    canvas.style.opacity = String(opacity);
    const left = Math.max(0, (bounds.x - plan.x) / plan.scale), upper = Math.max(0, (bounds.y - plan.y) / plan.scale);
    const right = Math.max(0, (plan.x + plan.width - bounds.x - bounds.width) / plan.scale);
    const bottom = Math.max(0, (plan.y + plan.height - bounds.y - bounds.height) / plan.scale);
    const clipped = !!(left || upper || right || bottom);
    canvas.style.clipPath = clipped ? `inset(${upper}px ${right}px ${bottom}px ${left}px)` : '';
    if (backdrop) backdrop.draw(items.slice(0, index), original);
    else original.call(below, items.slice(0, index));
    if (backdrop?.visible) display.surfaces = undefined;
    const above = items.slice(index + 1);
    const paint = () => original.call(this, above);
    const paintReduced = () => {
      // Accelerated Canvas may sample outside an atlas crop while reducing
      // sprites. Use the same software raster rules as the marker worker,
      // then present 1:1 on the original OSD surface for snapshots and input.
      if (typeof OffscreenCanvas === 'undefined') return paint();
      if (!spriteDrawer) {
        const reused = drawer._updateImageSmoothingEnabled && takePainter(drawer, top.width, top.height);
        const target = reused?.canvas ?? new OffscreenCanvas(1, 1);
        const context = reused?.context ?? target.getContext('2d', { willReadFrequently: true });
        if (!context) return paint();
        if (reused) drawer._updateImageSmoothingEnabled(context);
        target.addEventListener('contextrestored', restoreSprites);
        spriteDrawer = Object.assign(Object.create(drawer), {
          _renderingTarget: target, context, sketchCanvas: null, sketchContext: null,
        });
      }
      if (spriteDrawer.context.isContextLost?.()) return paint();
      const first = above[0]?.source;
      if (typeof first?.__paintSceneSurface === 'function') {
        first.__paintSceneSurface(spriteDrawer.context, () => original.call(spriteDrawer, above), drawer);
      } else original.call(spriteDrawer, above);
      this._prepareNewFrame();
      this.context.save();
      try { this.context.resetTransform(); this.context.drawImage(spriteDrawer.canvas, 0, 0); }
      finally { this.context.restore(); }
    };
    if (sprites) sprites.draw(this.context, above, paint, paintReduced, spriteDrawer?.context, backdrop?.combined);
    else paint();
    if (backgroundLost) return;
    display.snapshot = output => {
      backdrop?.snapshot(output);
      if (!backdrop?.combined) output.drawImage(background, 0, 0);
      output.save();
      output.scale(density, density); output.transform(...matrix);
      if (clipped) {
        output.beginPath(); output.rect(left, upper, plan.pixelWidth - left - right, plan.pixelHeight - upper - bottom); output.clip();
      }
      output.imageSmoothingEnabled = smoothing; output.globalAlpha *= opacity;
      output.drawImage(canvas, 0, 0);
      output.restore(); output.drawImage(top, 0, 0);
      sprites?.snapshot(output);
    };
  }
  background.addEventListener('contextlost', loseBackground);
  background.addEventListener('contextrestored', restoreBackground);
  if (drawer.drawRaster) drawer.terrainDraw = draw;
  else drawer.draw = draw;
  displays.set(drawer, display);
  return display;
}

/** Present the resident world through WebGL without a synchronous readback
 * into Canvas2D. OSD owns the camera and the order of all the map artwork. */
export function installTerrainDisplay(osd: any, source: any, prepare: PrepareFrame, staging?: () => boolean) {
  const drawer = osd.drawer, top = drawer.canvas as HTMLCanvasElement | undefined;
  if (!top?.parentElement) return;
  const display = displays.get(drawer) ?? createDisplay(drawer, top);
  if (!display) return;
  display.sources.set(source, { prepare, staging });
  return () => {
    display.sources.delete(source);
    if (!display.sources.size) display.dispose();
  };
}
