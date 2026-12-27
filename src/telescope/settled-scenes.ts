import type { SpriteRenderer } from './sprite-batch';

type Surface = { canvas: OffscreenCanvas; context: OffscreenCanvasRenderingContext2D };
type Transfer = { spare?: Surface; painter?: Surface; sprites?: SpriteRenderer };
const switching = new WeakMap<object, Transfer>();

/** Share cleared drawing surfaces and the linked navigation program only
 * with the next seed on this drawer. A cancelled switch drops every spare. */
export function beginSceneTransfer(drawer: object) {
  const slot: Transfer = {};
  switching.set(drawer, slot);
  return () => {
    if (switching.get(drawer) === slot) switching.delete(drawer);
    if (slot.spare) slot.spare.canvas.width = slot.spare.canvas.height = 0;
    slot.spare = undefined;
    if (slot.painter) slot.painter.canvas.width = slot.painter.canvas.height = 0;
    slot.painter = undefined;
    slot.sprites?.destroy();
    slot.sprites = undefined;
  };
}

export function retireSprites(drawer: object, sprites: SpriteRenderer) {
  const slot = switching.get(drawer);
  if (!slot || slot.sprites || !sprites.resetForTransfer()) return false;
  slot.sprites = sprites;
  return true;
}

export function takeSprites(drawer: object) {
  const slot = switching.get(drawer);
  if (!slot) return;
  const sprites = slot.sprites;
  slot.sprites = undefined;
  return sprites;
}

/** The foreground painter has its own transforms, clips and blends.
 * Require a full context reset before offering that second allocation. */
export function retirePainter(drawer: object, context: OffscreenCanvasRenderingContext2D) {
  const slot = switching.get(drawer), canvas = context.canvas;
  if (!slot || slot.painter || !context.reset || context.isContextLost?.() ||
      canvas.width * canvas.height > 8 * 1024 * 1024) return false;
  try {
    context.reset();
    slot.painter = { canvas, context };
    return true;
  } catch { return false; }
}

export function takePainter(drawer: object, width: number, height: number) {
  const slot = switching.get(drawer);
  if (!slot?.painter) return;
  const { canvas, context } = slot.painter;
  slot.painter = undefined;
  if (canvas.width === width && canvas.height === height && !context.isContextLost?.()) return { canvas, context };
  canvas.width = canvas.height = 0;
}

type Frame = {
  drawer?: object;
  lost: () => void;
  canvas: OffscreenCanvas;
  matrix: DOMMatrix;
  ready: boolean;
  clipped: boolean;
  revision: number;
  context: OffscreenCanvasRenderingContext2D;
};

/** A single exact scene surface can be prepared while the marker thread
 * paints the resting camera. Yield between batches of native drawImage
 * calls so a second gesture needn't wait behind the entire scene list. */
export function settledScenes(redraw: () => void, revision = () => 0) {
  let frame: Frame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  let captured = false;
  let firstLayer: CanvasRenderingContext2D | undefined;
  let firstDrawer: object | undefined;
  function matches(ctx: CanvasRenderingContext2D) {
    if (!frame || ctx.canvas.width !== frame.canvas.width || ctx.canvas.height !== frame.canvas.height ||
        ctx.globalAlpha !== 1) return false;
    const m = ctx.getTransform(), a = frame.matrix;
    return m.a === a.a && m.b === a.b && m.c === a.c && m.d === a.d && m.e === a.e && m.f === a.f;
  }
  function clear(retire = false) {
    clearTimeout(timer);
    if (!frame) return;
    const { canvas, context, lost, ready, drawer } = frame;
    frame = undefined;
    canvas.removeEventListener?.('contextlost', lost);
    const slot = retire && ready && drawer && switching.get(drawer);
    if (slot && !slot.spare && !context.isContextLost?.()) {
      // Only clipped captures qualify. These contexts never carry a clip,
      // transform or other painter state from the asynchronous scene pass.
      try {
        context.clearRect(0, 0, canvas.width, canvas.height);
        slot.spare = { canvas, context };
        return;
      } catch { /* discard the unusable surface */ }
    }
    canvas.width = canvas.height = 0;
  }
  function fail() { failed = true; clear(); redraw(); }
  function create(ctx: CanvasRenderingContext2D, clipped: boolean) {
    const drawer = clipped ? firstDrawer : undefined;
    const slot = drawer && switching.get(drawer);
    let spare = slot?.spare;
    if (slot) slot.spare = undefined;
    if (spare && (spare.canvas.width !== ctx.canvas.width || spare.canvas.height !== ctx.canvas.height ||
        spare.context.isContextLost?.())) {
      spare.canvas.width = spare.canvas.height = 0;
      spare = undefined;
    }
    const canvas = spare?.canvas ?? new OffscreenCanvas(ctx.canvas.width, ctx.canvas.height);
    const context = spare?.context ?? canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No scene surface');
    const lost = () => { if (owner === frame) fail(); };
    const owner: Frame = frame = { canvas, context, drawer, lost, matrix: ctx.getTransform(), ready: false, clipped, revision: revision() };
    context.imageSmoothingEnabled = false;
    canvas.addEventListener('contextlost', lost, { once: true });
    return owner;
  }
  return {
    // Only the first scene on the freshly cleared software pass owns all
    // its pixels. Markers and live terrain edges must stay outside the copy.
    onClearSurface(ctx: CanvasRenderingContext2D, draw: () => void, drawer?: object) {
      const previous = firstLayer, priorDrawer = firstDrawer;
      firstLayer = ctx;
      firstDrawer = drawer;
      try { draw(); } finally { firstLayer = previous; firstDrawer = priorDrawer; }
    },
    canCapture(ctx: CanvasRenderingContext2D) {
      return firstLayer === ctx && !failed && ctx.globalAlpha === 1 && !ctx.isContextLost?.();
    },
    capture(ctx: CanvasRenderingContext2D, refresh = false) {
      // Several tile and marker updates can repeat the initial exact
      // camera. Snapshot it once per border revision, within the same single
      // frame budget used by the asynchronous painter after navigation.
      if ((!refresh && (captured || frame)) || firstLayer !== ctx || failed || ctx.isContextLost?.() ||
          ctx.canvas.width * ctx.canvas.height > 8 * 1024 * 1024) return;
      captured = true;
      try {
        const owner = frame ?? create(ctx, true);
        if (refresh) owner.context.clearRect(0, 0, owner.canvas.width, owner.canvas.height);
        owner.context.drawImage(ctx.canvas, 0, 0);
        owner.revision = revision();
        owner.ready = true;
      } catch { fail(); }
    },
    refresh(ctx: CanvasRenderingContext2D, regions: [number, number, number, number][]) {
      // Copy integer device rectangles after rasterization. Applying an
      // extra clip to the sprites can change subpixel coverage in Firefox.
      ctx.save();
      try {
        ctx.resetTransform();
        const owner = frame;
        if (!owner?.clipped || owner.context.isContextLost?.()) throw new Error('Lost scene surface');
        for (const rect of regions) {
          owner.context.clearRect(...rect);
          owner.context.drawImage(ctx.canvas, ...rect, ...rect);
        }
        owner.revision = revision();
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.drawImage(owner.canvas, 0, 0);
        return true;
      } catch {
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        fail();
        return false;
      } finally { ctx.restore(); }
    },
    prepare(ctx: CanvasRenderingContext2D, start: boolean, paint: (target: CanvasRenderingContext2D) => () => boolean) {
      if (matches(ctx)) return !frame!.ready;
      clear();
      if (!start || failed || typeof OffscreenCanvas === 'undefined' || ctx.globalAlpha !== 1) return false;
      try {
        const owner = create(ctx, false), target = owner.context;
        target.setTransform(owner.matrix);
        const next = paint(target as unknown as CanvasRenderingContext2D);
        function batch() {
          if (owner !== frame) return;
          try {
            if (target.isContextLost?.()) return fail();
            if (!next()) { timer = setTimeout(batch, 0); return; }
            owner.ready = true;
            redraw();
          } catch { fail(); }
        }
        timer = setTimeout(batch, 0);
        return true;
      } catch { fail(); return false; }
    },
    draw(ctx: CanvasRenderingContext2D, clipped = false) {
      if (!frame?.ready || frame.clipped !== clipped || (clipped && firstLayer !== ctx) || !matches(ctx)) return false;
      if (frame.context.isContextLost?.()) { fail(); return false; }
      const changed = frame.revision !== revision();
      if (changed) {
        if (clipped) return 'refresh' as const;
        clear();
        return false;
      }
      ctx.save();
      try {
        ctx.resetTransform();
        ctx.drawImage(frame.canvas, 0, 0);
        return true;
      } catch { fail(); return false; }
      finally { ctx.restore(); }
    },
    clear,
  };
}
